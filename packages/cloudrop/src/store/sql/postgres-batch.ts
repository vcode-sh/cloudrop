// claimBatch and completeBatch on Postgres (M14-F8): the files of one `/complete-batch` in one statement each. The ids
// travel as one JSON parameter with their position, so the answers come back in the order given.

import { binder } from "./bind.ts";
import { runStatement, type SqlRow } from "./executor.ts";
import { claimOutcome, transition } from "./outcomes.ts";
import type { GuardedWrites, SqlContext } from "./reads.ts";
import { qualifiedColumns } from "./records.ts";

/** The rows of a statement that answers one row per input, keyed by the input's position. */
const byPosition = (rows: readonly SqlRow[]): Map<number, SqlRow> => new Map(rows.map((row) => [Number(row.ord), row]));

export function batchWrites(context: SqlContext): Pick<GuardedWrites, "claimBatch" | "completeBatch"> {
  const { executor, tables, record, tracked } = context;
  const { files, usage } = tables;
  const ofFile = qualifiedColumns(record, "f");
  const ofChanged = qualifiedColumns(record, "c");
  // The call's rows that match `where`, each locked (`locking`) in byte order of id before any is changed (M11-R61).
  const inOrder = (where: string, locking: string) =>
    `SELECT id FROM ${files} WHERE id IN (SELECT id FROM input) AND ${where} ORDER BY id COLLATE "C" ${locking}`;

  return {
    async claimBatch(ids, claim, now, leaseMs) {
      if (ids.length === 0) return [];
      const b = binder("postgres");
      const input = b.json(JSON.stringify(ids.map((id, ord) => ({ ord, id }))));
      const at = b.time(now);
      // SKIP LOCKED: a row another transaction holds is passed over, not waited for, and is then judged from this
      // statement's snapshot, where a pending or completing row is `busy`. Waiting would hold every other file of the
      // batch behind one whose completion is still running in its transaction, and a batch cannot give up one row
      // after a lock timeout as a single claim does: the timeout fails the statement, and with it every row (M14-D4).
      // A statement that never waits for a row cannot deadlock on one either.
      // Put the claimable condition inside the locking subquery so completed, ended and live-completing rows are never
      // locked FOR UPDATE while onCompleteBatch runs.
      const claimable = `(status = 'pending'
        OR (status = 'completing' AND claimed_at < ${b.time(new Date(now.getTime() - leaseMs))}))`;
      const sql = `WITH input AS (SELECT * FROM json_to_recordset(${input}) AS input(ord integer, id text)),
        claimed AS (
          UPDATE ${files} SET status = 'completing', claim = ${b.text(claim)}, claimed_at = ${at}, updated_at = ${at}
          WHERE id IN (${inOrder(claimable, "FOR UPDATE SKIP LOCKED")})
          RETURNING id
        )
        SELECT input.ord, input.id IN (SELECT id FROM claimed) AS claimed, ${ofFile}
        FROM input LEFT JOIN ${files} AS f ON f.id = input.id`;
      const rows = byPosition(await runStatement(executor, b.statement(sql)));
      // An id without a row joins nothing: every file column of its answer is null.
      return ids.map((_, ord) => {
        const row = rows.get(ord);
        return claimOutcome(row?.claimed === true, row?.id == null ? undefined : row);
      });
    },

    async completeBatch(items, claim, now) {
      if (items.length === 0) return [];
      const b = binder("postgres");
      const input = b.json(JSON.stringify(items.map(({ id, result }, ord) => ({ ord, id, result }))));
      const [at, held] = [b.time(now), b.text(claim)];
      const ours = `status = 'completing' AND claim = ${held}`;
      // One usage write per owner, by the sum of that owner's rows that changed. Lock order: file rows in byte order
      // of id, then usage rows, as in every other writer. Two batches that each complete files of the same two owners
      // may take those owners' usage rows in different orders; Postgres ends one (40P01) and the store runs it again.
      const counted = tracked
        ? `, counted AS (
          UPDATE ${usage} SET reserved_bytes = reserved_bytes - moved.bytes,
            active_bytes = active_bytes + moved.bytes, files = files + moved.completed, updated_at = ${at}
          FROM (SELECT owner, sum(size) AS bytes, count(*) AS completed FROM changed
            WHERE owner IS NOT NULL GROUP BY owner) AS moved
          WHERE ${usage}.owner = moved.owner
        )`
        : "";
      const sql = `WITH input AS (
          SELECT * FROM json_to_recordset(${input}) AS input(ord integer, id text, result text)
        ),
        changed AS (
          UPDATE ${files} AS f SET status = 'completed', result = input.result, completed_at = ${at},
            updated_at = ${at}
          FROM input WHERE f.id = input.id AND f.status = 'completing' AND f.claim = ${held}
            AND f.id IN (${inOrder(ours, "FOR UPDATE")})
          RETURNING ${ofFile}
        )${counted}
        SELECT input.ord, true AS changed, ${ofChanged}
        FROM input JOIN changed AS c ON c.id = input.id
        UNION ALL
        SELECT input.ord, false, ${ofFile} FROM input JOIN ${files} AS f ON f.id = input.id
        WHERE input.id NOT IN (SELECT id FROM changed)`;
      const rows = byPosition(await runStatement(executor, b.statement(sql)));
      const found = items.map((_, ord) => transition(rows.get(ord)?.changed === true, rows.get(ord)));
      // Unchanged, yet still completing: a row held by another claim, or one the update waited for and found changed
      // while this statement's snapshot still shows it as it was. Read those as they are now.
      const unsure = found.flatMap(({ changed, record: left }) =>
        !changed && left?.status === "completing" ? [left.id] : [],
      );
      if (unsure.length === 0) return found;
      const r = binder("postgres");
      const current = await runStatement(
        executor,
        r.statement(`SELECT ${record} FROM ${files} WHERE id IN (${r.ids(unsure)})`),
      );
      const reread = new Map(current.map((row) => [String(row.id), transition(false, row)]));
      return found.map((answer) =>
        !answer.changed && answer.record?.status === "completing"
          ? (reread.get(answer.record.id) ?? { changed: false, record: null })
          : answer,
      );
    },
  };
}
