// stale: one keyset page of the sweep's work, read as one range of one index per kind of row, on both dialects.

import type { FileRecord } from "../../server/store.ts";
import { binder } from "./bind.ts";
import { runStatement } from "./executor.ts";
import type { SqlContext, StoreMethods } from "./reads.ts";
import { decodeCursor, encodeCursor, page, toRecord } from "./records.ts";

/** Five, which is also the most `SELECT`s D1 takes in one `UNION ALL`: `stale` reads one range for each. */
const CLEANUP_STATUSES = ["aborted", "rejected", "failed", "expired", "deleted"];

/** `byteOrder` wraps an expression so it compares by bytes on this dialect, as every keyset page does. */
export function staleMethod(
  { executor, dialect, tables, record, upgraded }: SqlContext,
  byteOrder: (expression: string) => string,
): StoreMethods["stale"] {
  const { files } = tables;
  return async ({ kind, before, claimedBefore, limit, cursor }) => {
    const b = binder(dialect);
    const time = kind === "expire" ? "expires_at" : "ended_at";
    const start = cursor === null ? null : decodeCursor(cursor);
    // One status at a time: its rows are a range of one index, already in the page's order, so each range stops
    // after a page of rows and the page is the first rows of them all. Asked as one condition over the statuses, the
    // database reads every matching row and sorts them, for every page (M11-R66). `lead` names an index column
    // before the time that is the same in every row of the range, which is how Postgres sees the index's order.
    const ordered = (lead = "") => `ORDER BY ${lead}${time}, ${byteOrder("id")} LIMIT ${b.integer(limit + 1)}`;
    const range = (work: string, lead?: string) =>
      `SELECT * FROM (SELECT ${record} FROM ${files} WHERE ${work} ${
        start ? `AND (${time}, ${byteOrder("id")}) > (${b.time(start.time)}, ${b.text(start.id)})` : ""
      } ${ordered(lead)}) AS part`;
    const due = () => `${time} < ${b.time(before)}`;
    // Bound in the order written: SQLite's `?` placeholders take their values by position.
    const expiring = () => [
      range(`status = 'pending' AND ${due()}`),
      range(`status = 'completing' AND claimed_at < ${b.time(claimedBefore)} AND ${due()}`),
      // A pending file whose retry deadline has passed while its token still lives (M14-F8): the few rows of the
      // partial index on that deadline, in the page's order by `expires_at` like the two ranges above. A row past its
      // token's deadline is in the first range already.
      ...(upgraded ? [range(`status = 'pending' AND confirm_retry_until < ${b.time(before)} AND NOT ${due()}`)] : []),
    ];
    const ranges =
      kind === "expire"
        ? expiring()
        : CLEANUP_STATUSES.map((status) =>
            range(`status = '${status}' AND cleaned_at IS NULL AND ${due()}`, "cleaned_at, "),
          );
    const sql = `SELECT ${record} FROM (${ranges.join(" UNION ALL ")}) AS work ${ordered()}`;
    const records = (await runStatement(executor, b.statement(sql))).map(toRecord);
    const timeOf = (found: FileRecord) => (kind === "expire" ? found.expiresAt : (found.endedAt ?? new Date(0)));
    const { kept, cursor: next } = page(records, limit, (last) => encodeCursor(timeOf(last), last.id));
    return { records: kept, cursor: next };
  };
}
