// claimBatch and completeBatch on SQLite (M14-F8): the files of one `/complete-batch` in one atomic batch each, the
// ids as one JSON parameter. SQLite has one writer at a time, so nothing waits for a row and no order of locks matters;
// the last statement of each batch reads every row of the call as the writes before it left it.

import { binder } from "./bind.ts";
import type { SqlRow, SqlStatement } from "./executor.ts";
import { claimOutcome, transition } from "./outcomes.ts";
import type { GuardedWrites, SqlContext } from "./reads.ts";

const idsOf = (rows: readonly SqlRow[] = []): Set<unknown> => new Set(rows.map((row) => row.id));
const byId = (rows: readonly SqlRow[] = []): Map<unknown, SqlRow> => new Map(rows.map((row) => [row.id, row]));

export function batchWrites({
  executor,
  tables,
  record,
  tracked,
}: SqlContext): Pick<GuardedWrites, "claimBatch" | "completeBatch"> {
  const { files, usage } = tables;
  const read = (ids: readonly string[]): SqlStatement => {
    const b = binder("sqlite");
    return b.statement(`SELECT ${record} FROM ${files} WHERE id IN (${b.ids(ids)})`);
  };

  return {
    async claimBatch(ids, claim, now, leaseMs) {
      if (ids.length === 0) return [];
      const b = binder("sqlite");
      // `+status` keeps SQLite off the secondary status indexes so it looks up the batch's ids by primary key (M11-L7).
      const update = b.statement(`UPDATE ${files}
        SET status = 'completing', claim = ${b.text(claim)}, claimed_at = ${b.time(now)}, updated_at = ${b.time(now)}
        WHERE id IN (${b.ids(ids)}) AND (+status = 'pending'
          OR (+status = 'completing' AND claimed_at < ${b.time(new Date(now.getTime() - leaseMs))}))
        RETURNING id`);
      const [claimed, found] = await executor.batch([update, read(ids)]);
      const [taken, rows] = [idsOf(claimed), byId(found)];
      return ids.map((id) => claimOutcome(taken.has(id), rows.get(id)));
    },

    async completeBatch(items, claim, now) {
      if (items.length === 0) return [];
      const ids = items.map((item) => item.id);
      // The usage first, counted from the rows while they are still completing with this claim: the files statement
      // after it tests the same condition, so both apply to the same rows. One write per owner, by that owner's sum.
      const counted = (): SqlStatement => {
        const counter = binder("sqlite");
        return counter.statement(`UPDATE ${usage} SET reserved_bytes = reserved_bytes - moved.bytes,
            active_bytes = active_bytes + moved.bytes, files = files + moved.completed,
            updated_at = ${counter.time(now)}
          FROM (SELECT owner, sum(size) AS bytes, count(*) AS completed FROM ${files}
            WHERE id IN (${counter.ids(ids)}) AND +status = 'completing' AND claim = ${counter.text(claim)}
              AND owner IS NOT NULL GROUP BY owner) AS moved
          WHERE ${usage}.owner = moved.owner`);
      };
      const b = binder("sqlite");
      // Each item is an object of the JSON array, so a row takes the result of its own id.
      const update =
        b.statement(`UPDATE ${files} SET status = 'completed', result = json_extract(item.value, '$.result'),
          completed_at = ${b.time(now)}, updated_at = ${b.time(now)}
        FROM json_each(${b.text(JSON.stringify(items.map(({ id, result }) => ({ id, result }))))}) AS item
        WHERE ${files}.id = json_extract(item.value, '$.id') AND +${files}.status = 'completing'
          AND ${files}.claim = ${b.text(claim)}
        RETURNING id`);
      const results = await executor.batch([...(tracked ? [counted()] : []), update, read(ids)]);
      const [updated, found] = results.slice(-2);
      const [changed, rows] = [idsOf(updated), byId(found)];
      return items.map(({ id }) => transition(changed.has(id), rows.get(id)));
    },
  };
}
