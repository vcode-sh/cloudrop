// The Postgres statements of the methods that write both tables or must decide in one step. Each is one statement:
// data-modifying CTEs run with the statement, so the files change and its usage change commit together, and a guarded
// UPDATE that waited for a row lock re-reads the row before it applies (READ COMMITTED), which is what makes a claim
// exclusive. Two are more: reconcile is a batch, the usage row made to exist and locked first, so the recount takes a
// snapshot after it; revoke is a statement and then one for each row another transaction held (postgres-revoke.ts).
// A store that keeps no counters (`tracked` false) runs the same statements without their usage part.

import type { FileRecordStatus } from "../../server/store.ts";
import { type Binder, binder } from "./bind.ts";
import { runStatement } from "./executor.ts";
import { claimOutcome, RECOUNT, releaseFrom, transition } from "./outcomes.ts";
import { batchWrites } from "./postgres-batch.ts";
import { replacingComplete } from "./postgres-replace.ts";
import { reserving } from "./postgres-reserve.ts";
import { revoking } from "./postgres-revoke.ts";
import { type GuardedWrites, type SqlContext, selectRecord } from "./reads.ts";

export function postgresWrites(context: SqlContext): GuardedWrites {
  const { executor, tables, record, tracked } = context;
  const { files, usage } = tables;
  const completeReplacing = replacingComplete(context);

  /**
   * Files and usage of one guarded transition, then the row: changed, or unchanged as found. `from` is the status the
   * update requires.
   */
  async function transitionRow(update: string, set: string | null, id: string, from: FileRecordStatus, b: Binder) {
    const counted =
      set && tracked
        ? `, counted AS (UPDATE ${usage} SET ${set} FROM changed WHERE ${usage}.owner = changed.owner)`
        : "";
    const sql = `WITH changed AS (${update} RETURNING ${record})${counted}
      SELECT true AS changed, ${record} FROM changed
      UNION ALL
      SELECT false, ${record} FROM ${files} WHERE id = ${b.text(id)} AND NOT EXISTS (SELECT 1 FROM changed)`;
    const [row] = await runStatement(executor, b.statement(sql));
    const found = transition(row?.changed === true, row);
    // Unchanged, yet the row still shows the status the update wanted: the update waited for another transaction's
    // lock and found the row changed, while this statement's snapshot still holds it as it was. Read it as it is now.
    if (found.changed || found.record?.status !== from) return found;
    const [current] = await runStatement(executor, selectRecord(context, id));
    return transition(false, current);
  }

  const end: GuardedWrites["end"] = async (id, from, to, now, options) => {
    const b = binder("postgres");
    const at = b.time(now);
    const cleaned = options?.cleaned ? `, cleaned_at = ${at}` : "";
    const update = `UPDATE ${files} SET status = ${b.text(to)}, ended_at = ${at}, updated_at = ${at}${cleaned}
      WHERE id = ${b.text(id)} AND status = ${b.text(from)}`;
    const released = releaseFrom(from, "changed.size");
    return transitionRow(update, released && `${released}, updated_at = ${at}`, id, from, b);
  };

  return {
    reserve: reserving(context),
    ...batchWrites(context),

    async claim(id, claim, now, leaseMs) {
      const b = binder("postgres");
      const [key, at] = [b.text(id), b.time(now)];
      const sql = `WITH claimed AS (
          UPDATE ${files} SET status = 'completing', claim = ${b.text(claim)}, claimed_at = ${at}, updated_at = ${at}
          WHERE id = ${key} AND (status = 'pending'
            OR (status = 'completing' AND claimed_at < ${b.time(new Date(now.getTime() - leaseMs))}))
          RETURNING id
        )
        SELECT EXISTS (SELECT 1 FROM claimed) AS claimed, ${record} FROM ${files} WHERE id = ${key}`;
      const [row] = await runStatement(executor, b.statement(sql));
      return claimOutcome(row?.claimed === true, row);
    },

    async complete(id, claim, result, now, options) {
      if (options?.replace) return completeReplacing(id, claim, result, now);
      const b = binder("postgres");
      const at = b.time(now);
      const update = `UPDATE ${files} SET status = 'completed', result = ${b.text(result)}, completed_at = ${at},
        updated_at = ${at} WHERE id = ${b.text(id)} AND status = 'completing' AND claim = ${b.text(claim)}`;
      const set = `reserved_bytes = reserved_bytes - changed.size, active_bytes = active_bytes + changed.size,
        files = files + 1, updated_at = ${at}`;
      return { ...(await transitionRow(update, set, id, "completing", b)), replaced: [] };
    },

    end,
    revoke: revoking(context, end),

    async reconcile(owner) {
      /** A statement whose one parameter is the owner. */
      const forOwner = (sql: (who: string) => string) => {
        const b = binder("postgres");
        return b.statement(sql(b.text(owner)));
      };
      // One transaction. The usage row is made to exist first (a zero row marked -infinity, which nobody else sees
      // before the commit), then locked, so every reserve of this owner either committed before the recount or waits
      // behind it: in READ COMMITTED the recount takes its snapshot after the lock. An upsert recount would compute its
      // values before waiting for a reserve that inserted the row meanwhile, and drop that reserve's bytes. The marked
      // row is removed again when the recount left it at zeros: an owner counted as all zeros gets no row.
      const [, , changed] = await executor.batch([
        forOwner(
          (who) => `INSERT INTO ${usage} (owner, reserved_bytes, active_bytes, files, updated_at)
            VALUES (${who}, 0, 0, 0, '-infinity') ON CONFLICT (owner) DO NOTHING`,
        ),
        forOwner((who) => `SELECT 1 FROM ${usage} WHERE owner = ${who} FOR UPDATE`),
        forOwner(
          (who) => `UPDATE ${usage} SET reserved_bytes = counted.reserved, active_bytes = counted.active,
              files = counted.files, updated_at = now()
            FROM (SELECT ${RECOUNT.reserved} AS reserved, ${RECOUNT.active} AS active, ${RECOUNT.files} AS files
              FROM ${files} WHERE owner = ${who}) AS counted
            WHERE ${usage}.owner = ${who} AND (${usage}.reserved_bytes, ${usage}.active_bytes, ${usage}.files)
              IS DISTINCT FROM (counted.reserved, counted.active, counted.files)
            RETURNING ${usage}.owner`,
        ),
        forOwner((who) => `DELETE FROM ${usage} WHERE owner = ${who} AND updated_at = '-infinity'`),
      ]);
      return (changed?.length ?? 0) > 0;
    },
  };
}
