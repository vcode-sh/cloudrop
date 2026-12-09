// reserve on Postgres: one statement that supersedes an earlier attempt, locks the owner's usage row, decides each file
// against the quota and the erase mark in order, inserts the files that fit and counts them. A store that keeps no
// counters inserts every file and names the usage table nowhere.

import type { NewFile } from "../../server/store.ts";
import { binder } from "./bind.ts";
import { isUniqueViolation, runStatement } from "./executor.ts";
import type { GuardedWrites, SqlContext } from "./reads.ts";
import { insertColumns } from "./records.ts";

const INPUT_COLUMNS =
  "ord integer, id text, route text, key text, name text, type text, size bigint, metadata text, file_metadata text";

/** The accepted files as one JSON parameter, numbered from 1 in the order the quota checks them. */
const inputJson = (files: readonly NewFile[]): string =>
  JSON.stringify(
    files.map(({ id, route, key, name, type, size, metadata, fileMetadata }, index) => ({
      ord: index + 1,
      id,
      route,
      key,
      name,
      type,
      size,
      metadata,
      file_metadata: fileMetadata ?? null,
    })),
  );

/**
 * The condition of the update that supersedes an attempt's pending rows: the rows that match `where`, each locked in
 * byte order of id before any is changed. Two statements that lock the same rows in different orders, one along an
 * index and one out of a hash join, deadlock (40P01); in one order the second waits at the first row they share
 * (M11-R61). It waits for a row another statement holds, such as the attempt's own attach, and so supersedes it too.
 */
const pendingInOrder = (files: string, where: string): string =>
  `status = 'pending' AND id IN (
    SELECT id FROM ${files} WHERE ${where} AND status = 'pending' ORDER BY id COLLATE "C" FOR UPDATE)`;

/**
 * A retry of a request whose answer was lost ends that attempt's pending rows in the reserve's statement: the CTE that
 * does it, and the bytes it frees. Every CTE reads one snapshot, so the counters read beside it still hold those bytes
 * and the freed sum is taken off them. `key` and `who` are bound placeholders (`who` may be `NULL`). No key: no CTE,
 * nothing freed. An owner whose mark the snapshot shows supersedes nothing (M12-O2). One marked after the snapshot
 * may still have an attempt superseded by the reserve the mark then refuses: its bytes are released with it, and the
 * erasure would have ended that attempt anyway. `marked` is the condition that reads the mark, or none for a store
 * without the usage table.
 */
function superseding(files: string, key: string | null, who: string, at: string, marked: string) {
  if (key === null) return { cte: "", freed: "0" };
  const cte = `, superseded AS (
    UPDATE ${files} SET status = 'aborted', ended_at = ${at}, updated_at = ${at}
    WHERE ${pendingInOrder(
      files,
      `request_key = ${key} AND owner IS NOT DISTINCT FROM ${who} AND route IN (SELECT route FROM input)${marked}`,
    )}
    RETURNING size
  )`;
  return { cte, freed: "(SELECT coalesce(sum(size), 0) FROM superseded)" };
}

export function reserving({ executor, tables, upgraded, tracked }: SqlContext): GuardedWrites["reserve"] {
  const { files, usage } = tables;
  const columns = insertColumns(upgraded);
  return async ({ owner, limit, expiresAt, requestKey, files: accepted }, now) => {
    if (accepted.length === 0) return [];
    const b = binder("postgres");
    const [input, expires, at, key] = [b.json(inputJson(accepted)), b.time(expiresAt), b.time(now), b.text(requestKey)];
    const who = owner === null ? "NULL" : b.text(owner);
    const marked = tracked
      ? ` AND NOT EXISTS (SELECT 1 FROM ${usage} WHERE owner = ${who} AND erase_requested_at IS NOT NULL)`
      : "";
    const { cte, freed } = superseding(files, requestKey === null ? null : key, who, at, marked);
    const head = `input AS (SELECT * FROM json_to_recordset(${input}) AS input(${INPUT_COLUMNS}))${cte}`;
    const values = `input.id, input.route, input.key, ${who}, 'pending', input.name, input.type, input.size,
      input.metadata, ${expires}, ${at}, ${at}, ${key}${upgraded ? ", input.file_metadata" : ""}`;
    // Nothing to count or to decide: no owner, or a store that keeps no counters and so no quota and no erase mark.
    if (owner === null || !tracked) {
      await runStatement(
        executor,
        b.statement(`WITH ${head} INSERT INTO ${files} (${columns}) SELECT ${values} FROM input`),
      );
      return accepted.map(() => "reserved" as const);
    }
    // An owner the locked row marks for erasure gets no file, whatever the limit (M12-O2).
    const open = "NOT coalesce((SELECT erased FROM locked), false)";
    const fits = limit === null ? open : `${open} AND decided.used + input.size <= ${b.bigint(limit)}`;
    // The usage row is locked before any decision, so concurrent reserves of one owner queue and each sees the
    // counters and the erase mark the previous one committed: a FOR UPDATE that waited reads the row as it is now.
    // `decided` walks the files in order, adding each that fits.
    // Lock order: file rows, then the usage row, as in every other writer (end, complete, revoke). The freed sum sits
    // in `locked`'s projection, which the scan computes before FOR UPDATE locks the row, so `superseded` waits for a
    // row another transaction holds before this statement takes the usage row; the other order deadlocks (40P01).
    // With no usage row the owner has no reserved bytes to free.
    const sql = `WITH RECURSIVE ${head},
      locked AS (
        SELECT reserved_bytes + active_bytes - ${freed} AS used, erase_requested_at IS NOT NULL AS erased
        FROM ${usage} WHERE owner = ${who} FOR UPDATE
      ),
      decided (ord, used, reserved) AS (
        SELECT 0, coalesce((SELECT used FROM locked), 0), false
        UNION ALL
        SELECT input.ord, decided.used + CASE WHEN ${fits} THEN input.size ELSE 0 END, ${fits}
        FROM decided JOIN input ON input.ord = decided.ord + 1
      ),
      inserted AS (
        INSERT INTO ${files} (${columns})
        SELECT ${values} FROM input JOIN decided ON decided.ord = input.ord WHERE decided.reserved
        RETURNING size
      ),
      total AS (SELECT coalesce(sum(size), 0) AS bytes, count(*) AS reserved, ${freed} AS freed FROM inserted),
      counted AS (
        UPDATE ${usage} SET reserved_bytes = reserved_bytes + total.bytes - total.freed, updated_at = ${at}
        FROM total WHERE owner = ${who} AND (total.reserved > 0 OR total.freed > 0)
      ),
      created AS (
        INSERT INTO ${usage} (owner, reserved_bytes, active_bytes, files, updated_at)
        SELECT ${who}, total.bytes, 0, 0, ${at} FROM total
        WHERE total.reserved > 0 AND NOT EXISTS (SELECT 1 FROM locked)
      )
      SELECT reserved, coalesce((SELECT erased FROM locked), false) AS erased FROM decided WHERE ord > 0 ORDER BY ord`;
    const statement = b.statement(sql);
    const rows = await runStatement(executor, statement).catch((error: unknown) => {
      // Another call created this owner's usage row after our snapshot: a first reserve, or an erase mark. Our
      // decisions assumed no row, counters or mark, so the insert fails on the unique owner instead of adding to the
      // row (an upsert would reserve past a mark it never read). The failed statement rolled back whole; run again,
      // it takes a new snapshot and its FOR UPDATE locks that row. A duplicate file id fails again and is thrown.
      if (!isUniqueViolation(error)) throw error;
      return runStatement(executor, statement);
    });
    return rows.map((row) => (row.erased === true ? "erased" : row.reserved === true ? "reserved" : "over-quota"));
  };
}
