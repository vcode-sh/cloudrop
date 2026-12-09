// The SQLite statements of the methods that write both tables or must decide in one step. SQLite has no writing CTEs,
// so each method is one atomic batch (D1's `batch()`, `BEGIN IMMEDIATE … COMMIT` on node:sqlite) whose statements each
// check their own condition and never read the previous one's row count, which D1 does not report reliably. Where a
// usage change depends on a files change, the usage statement runs first, guarded on the files row's state before the
// change: both statements then test the same unchanged condition, so they apply together or not at all, and a replay
// with the same claim cannot count twice. A store that keeps no counters (`tracked` false) leaves the usage statements
// out of every batch.

import type { NewFile } from "../../server/store.ts";
import { type Binder, binder } from "./bind.ts";
import { runStatement, type SqlStatement } from "./executor.ts";
import { claimOutcome, RECOUNT, releaseFrom, transition } from "./outcomes.ts";
import { type GuardedWrites, type SqlContext, selectRecord } from "./reads.ts";
import { insertColumns, toRecord } from "./records.ts";
import { batchWrites } from "./sqlite-batch.ts";

/** The database's clock in integer milliseconds, as reconcile is given no time. Valid on every SQLite version. */
const NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";

export function sqliteWrites(context: SqlContext): GuardedWrites {
  const { executor, tables, record, upgraded, tracked } = context;
  const { files, usage } = tables;

  /** True unless the owner's usage row carries an erase mark (M12-O2); always true without an owner or the table. */
  const notErased = (b: Binder, owner: string | null) =>
    owner === null || !tracked
      ? "1"
      : `NOT EXISTS (SELECT 1 FROM ${usage} WHERE owner = ${b.text(owner)} AND erase_requested_at IS NOT NULL)`;

  /** `[usage change?, files update returning its id, select]`: a transition's statements. */
  const completion = (counted: SqlStatement | null, update: SqlStatement, id: string): SqlStatement[] => [
    ...(counted ? [counted] : []),
    { sql: `${update.sql} RETURNING id`, params: update.params },
    selectRecord(context, id),
  ];

  /** Runs a transition's statements and reads the transition from the last two. */
  async function transitionBatch(counted: SqlStatement | null, update: SqlStatement, id: string) {
    const [updated, found] = (await executor.batch(completion(counted, update, id))).slice(-2);
    return transition((updated?.length ?? 0) > 0, found?.[0]);
  }

  /**
   * complete's `replace`: the owner's other completed files on the route end as deleted, their usage first while they
   * are still completed. Both statements require the new file to be completing with this claim, as the completion's
   * own statements after them do, so the batch applies whole or not at all. A file without an owner matches nothing.
   * The files statement is the last one.
   */
  function replacedStatements(id: string, claim: string, now: Date): SqlStatement[] {
    // The other completed files of f's owner on f's route.
    const others = (what: string) => `(SELECT ${what} FROM ${files} AS o
      WHERE o.owner = f.owner AND o.route = f.route AND o.status = 'completed' AND o.id <> f.id)`;
    const counter = binder("sqlite");
    const count = counter.statement(`UPDATE ${usage}
      SET active_bytes = active_bytes - ${others("sum(o.size)")}, files = files - ${others("count(*)")},
        updated_at = ${counter.time(now)}
      FROM ${files} AS f WHERE f.id = ${counter.text(id)} AND f.status = 'completing' AND f.claim = ${counter.text(claim)}
        AND ${usage}.owner = f.owner AND EXISTS ${others("1")}`);
    const b = binder("sqlite");
    const completing = (column: string) =>
      `(SELECT ${column} FROM ${files} WHERE id = ${b.text(id)} AND status = 'completing' AND claim = ${b.text(claim)})`;
    const end = b.statement(`UPDATE ${files} SET status = 'deleted', ended_at = ${b.time(now)},
        updated_at = ${b.time(now)}
      WHERE status = 'completed' AND id <> ${b.text(id)} AND owner = ${completing("owner")}
        AND route = ${completing("route")}
      RETURNING ${record}`);
    return tracked ? [count, end] : [end];
  }

  /** The usage `UPDATE` (or none, for `set` null) for the owner of file `id` while it is in `from`; f is that row. */
  function usageFor(set: string | null, id: string, from: string, now: Date, guard?: (b: Binder) => string) {
    if (set === null || !tracked) return null;
    const b = binder("sqlite");
    return b.statement(`UPDATE ${usage} SET ${set}, updated_at = ${b.time(now)} FROM ${files} AS f
      WHERE f.id = ${b.text(id)} AND f.status = ${b.text(from)} ${guard?.(b) ?? ""} AND ${usage}.owner = f.owner`);
  }

  /**
   * A retry of a request whose answer was lost: the statements that end that attempt's pending rows and release their
   * bytes, the usage first while the rows are still pending, so the quota checks after them count without those bytes.
   */
  function supersede(key: string, owner: string | null, accepted: readonly NewFile[], now: Date): SqlStatement[] {
    const routes = [...new Set(accepted.map((file) => file.route))];
    const superseded = (b: Binder) =>
      // `IS` is SQLite's null-safe equality: a null owner matches only null.
      `request_key = ${b.text(key)} AND owner IS ${b.text(owner)}
        AND route IN (${routes.map((route) => b.text(route)).join(", ")}) AND status = 'pending'
        AND ${notErased(b, owner)}`;
    const b = binder("sqlite");
    const end = b.statement(`UPDATE ${files} SET status = 'aborted', ended_at = ${b.time(now)},
      updated_at = ${b.time(now)} WHERE ${superseded(b)}`);
    if (owner === null || !tracked) return [end];
    const counter = binder("sqlite");
    const rows = (c: Binder) => `FROM ${files} WHERE ${superseded(c)}`;
    const count = counter.statement(`UPDATE ${usage}
      SET reserved_bytes = reserved_bytes - (SELECT sum(size) ${rows(counter)}), updated_at = ${counter.time(now)}
      WHERE owner = ${counter.text(owner)} AND EXISTS (SELECT 1 ${rows(counter)})`);
    return [count, end];
  }

  return {
    ...batchWrites(context),

    async reserve({ owner, limit, expiresAt, requestKey, files: accepted }, now) {
      if (accepted.length === 0) return [];
      const superseded = requestKey === null ? [] : supersede(requestKey, owner, accepted, now);
      // No owner, or a store that keeps no counters: insert every file in one statement through json_each instead of
      // one INSERT per file (stays well within D1's batch and parameter bounds).
      if (owner === null || !tracked) {
        const b = binder("sqlite");
        const items = accepted.map(({ id, route, key, name, type, size, metadata, fileMetadata }) => ({
          id,
          route,
          key,
          name,
          type,
          size,
          metadata,
          fileMetadata: fileMetadata ?? null,
        }));
        const insert = b.statement(`INSERT INTO ${files} (${insertColumns(upgraded)})
          SELECT json_extract(item.value, '$.id'), json_extract(item.value, '$.route'),
            json_extract(item.value, '$.key'), ${b.text(owner)}, 'pending',
            json_extract(item.value, '$.name'), json_extract(item.value, '$.type'),
            json_extract(item.value, '$.size'), json_extract(item.value, '$.metadata'),
            ${b.time(expiresAt)}, ${b.time(now)}, ${b.time(now)}, ${b.text(requestKey)}
            ${upgraded ? ", json_extract(item.value, '$.fileMetadata')" : ""}
          FROM json_each(${b.text(JSON.stringify(items))}) AS item`);
        await executor.batch([...superseded, insert]);
        return accepted.map(() => "reserved");
      }
      // The quota check reads the usage row as the earlier files of this batch left it; the same check guards the usage
      // write, which runs before anything else changes that row, so the two always agree. Every statement also reads
      // the erase mark, which nothing in the batch writes: one batch is one writer, so all of them see the same mark.
      const fits = (b: Binder, file: NewFile) =>
        limit === null
          ? notErased(b, owner)
          : `${notErased(b, owner)} AND coalesce((SELECT reserved_bytes + active_bytes FROM ${usage}
              WHERE owner = ${b.text(owner)}), 0) + ${b.bigint(file.size)} <= ${b.bigint(limit)}`;
      const statements = accepted.flatMap((file) => {
        const row = binder("sqlite");
        const insert = row.statement(`INSERT INTO ${files} (${insertColumns(upgraded)})
          SELECT ${row.text(file.id)}, ${row.text(file.route)}, ${row.text(file.key)}, ${row.text(owner)}, 'pending',
            ${row.text(file.name)}, ${row.text(file.type)}, ${row.bigint(file.size)}, ${row.text(file.metadata)},
            ${row.time(expiresAt)}, ${row.time(now)}, ${row.time(now)}, ${row.text(requestKey)}
            ${upgraded ? `, ${row.text(file.fileMetadata ?? null)}` : ""}
          WHERE ${fits(row, file)} RETURNING id`);
        const counter = binder("sqlite");
        // SQLite needs the WHERE before an upsert's ON CONFLICT, so the bare `1` stays when there is no limit.
        const count = counter.statement(`INSERT INTO ${usage} (owner, reserved_bytes, active_bytes, files, updated_at)
          SELECT ${counter.text(owner)}, ${counter.bigint(file.size)}, 0, 0, ${counter.time(now)}
          WHERE ${fits(counter, file)}
          ON CONFLICT (owner) DO UPDATE SET reserved_bytes = reserved_bytes + excluded.reserved_bytes,
            updated_at = excluded.updated_at`);
        return [insert, count];
      });
      const m = binder("sqlite");
      // First in the batch, so its answer tells a file refused by the mark from one over the quota.
      const marked = m.statement(`SELECT 1 AS erased WHERE NOT ${notErased(m, owner)}`);
      const [erased = [], ...results] = await executor.batch([marked, ...superseded, ...statements]);
      if (erased.length > 0) return accepted.map(() => "erased");
      const inserted = results.slice(superseded.length);
      return accepted.map((_, index) => ((inserted[index * 2]?.length ?? 0) > 0 ? "reserved" : "over-quota"));
    },

    async claim(id, claim, now, leaseMs) {
      const b = binder("sqlite");
      const update = b.statement(`UPDATE ${files}
        SET status = 'completing', claim = ${b.text(claim)}, claimed_at = ${b.time(now)}, updated_at = ${b.time(now)}
        WHERE id = ${b.text(id)} AND (status = 'pending'
          OR (status = 'completing' AND claimed_at < ${b.time(new Date(now.getTime() - leaseMs))}))
        RETURNING id`);
      const [claimed, found] = await executor.batch([update, selectRecord(context, id)]);
      return claimOutcome((claimed?.length ?? 0) > 0, found?.[0]);
    },

    async complete(id, claim, result, now, options) {
      const replacing = options?.replace ? replacedStatements(id, claim, now) : [];
      const counted = usageFor(
        "reserved_bytes = reserved_bytes - f.size, active_bytes = active_bytes + f.size, files = files + 1",
        id,
        "completing",
        now,
        (b) => `AND f.claim = ${b.text(claim)}`,
      );
      const b = binder("sqlite");
      const update = b.statement(`UPDATE ${files} SET status = 'completed', result = ${b.text(result)},
        completed_at = ${b.time(now)}, updated_at = ${b.time(now)}
        WHERE id = ${b.text(id)} AND status = 'completing' AND claim = ${b.text(claim)}`);
      if (replacing.length === 0) return { ...(await transitionBatch(counted, update, id)), replaced: [] };
      const results = await executor.batch([...replacing, ...completion(counted, update, id)]);
      const replaced = results[replacing.length - 1] ?? [];
      const [updated, found] = results.slice(-2);
      const done = transition((updated?.length ?? 0) > 0, found?.[0]);
      return { ...done, replaced: done.changed ? replaced.map(toRecord) : [] };
    },

    async end(id, from, to, now, options) {
      const counted = usageFor(releaseFrom(from, "f.size"), id, from, now);
      const b = binder("sqlite");
      // Bound inline: `?` placeholders take their values in the order the template evaluates them.
      const update = b.statement(`UPDATE ${files}
        SET status = ${b.text(to)}${options?.cleaned ? `, cleaned_at = ${b.time(now)}` : ""}, ended_at = ${b.time(now)},
        updated_at = ${b.time(now)} WHERE id = ${b.text(id)} AND status = ${b.text(from)}`);
      return transitionBatch(counted, update, id);
    },

    async revoke(owner, now) {
      const pending = (b: Binder) => `FROM ${files} WHERE owner = ${b.text(owner)} AND status = 'pending'`;
      const counted = (): SqlStatement => {
        const counter = binder("sqlite");
        return counter.statement(`UPDATE ${usage}
          SET reserved_bytes = reserved_bytes - (SELECT sum(size) ${pending(counter)}), updated_at = ${counter.time(now)}
          WHERE owner = ${counter.text(owner)} AND EXISTS (SELECT 1 ${pending(counter)})`);
      };
      const b = binder("sqlite");
      const revoke = b.statement(`UPDATE ${files} SET status = 'aborted', ended_at = ${b.time(now)},
        updated_at = ${b.time(now)} WHERE owner = ${b.text(owner)} AND status = 'pending' RETURNING id`);
      const revoked = (await executor.batch(tracked ? [counted(), revoke] : [revoke])).at(-1);
      return revoked?.length ?? 0;
    },

    async reconcile(owner) {
      // One statement, and SQLite runs one writer at a time, so nothing can change the rows between count and write.
      // An owner without a row whose rows count nothing gets none: a missing row already counts as zeros.
      const b = binder("sqlite");
      const sql = `INSERT INTO ${usage} (owner, reserved_bytes, active_bytes, files, updated_at)
        SELECT ${b.text(owner)}, ${RECOUNT.reserved}, ${RECOUNT.active}, ${RECOUNT.files}, ${NOW_MS}
        FROM ${files} WHERE owner = ${b.text(owner)}
        HAVING ${RECOUNT.reserved} + ${RECOUNT.active} + ${RECOUNT.files} > 0
          OR EXISTS (SELECT 1 FROM ${usage} WHERE owner = ${b.text(owner)})
        ON CONFLICT (owner) DO UPDATE SET reserved_bytes = excluded.reserved_bytes,
          active_bytes = excluded.active_bytes, files = excluded.files, updated_at = excluded.updated_at
        WHERE reserved_bytes <> excluded.reserved_bytes OR active_bytes <> excluded.active_bytes
          OR files <> excluded.files
        RETURNING owner`;
      return (await runStatement(executor, b.statement(sql))).length > 0;
    },
  };
}
