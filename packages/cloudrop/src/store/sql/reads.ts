// The store methods that are one statement on both dialects: they touch one table, so the only differences are the
// placeholders (the binder's) and the collation of keyset comparisons.

import type { CloudropStore, FileRecordStatus, StoreErasure } from "../../server/store.ts";
import { type Binder, binder } from "./bind.ts";
import { runStatement, type SqlDialect, type SqlExecutor, type SqlStatement } from "./executor.ts";
import { decodeCursor, encodeCursor, page, toRecord, toUsage, USAGE_READ } from "./records.ts";
import { staleMethod } from "./stale.ts";
import type { QuotedTables } from "./tables.ts";

/** What every statement builder needs: where to run, in which dialect, over which tables, in which state. */
export interface SqlContext {
  executor: Omit<SqlExecutor<unknown>, "transaction">;
  dialect: SqlDialect;
  tables: QuotedTables;
  /** Whether the files table has the columns 1.1 added; without them no statement names either. */
  upgraded: boolean;
  /** The columns a record is read from in this table: `recordColumns(upgraded)`. */
  record: string;
  /** Whether the store keeps the usage table (`usageTracking: "internal"`); without it no statement names it. */
  tracked: boolean;
}

/** Every method the SQL core has: the store's, with the optional ones. */
export type StoreMethods = Required<Omit<CloudropStore<never>, "transaction" | "usageTracking">>;

type SingleStatementMethods = Pick<
  StoreMethods,
  | "attach"
  | "get"
  | "getMany"
  | "release"
  | "cleaned"
  | "retryUntil"
  | "usage"
  | "stale"
  | "list"
  | "listAll"
  | "owners"
  | "erasing"
>;

/** What `list` and `listAll` read: `owner` null is every owner, `statuses` null every status. */
type Listing = Omit<Parameters<StoreMethods["list"]>[0], "owner" | "statuses"> & {
  owner: string | null;
  statuses: readonly FileRecordStatus[] | null;
};

/** The methods each dialect writes on its own: those that write both tables or must decide in one step. */
export type GuardedWrites = Omit<StoreMethods, keyof SingleStatementMethods | keyof StoreErasure>;

/** Postgres: the name with its ASCII letters in lower case and nothing else changed. */
const FOLD_NAME = "translate(name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')";

const foldAscii = (text: string): string => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/** Reads file `id`'s row as it is now. */
export function selectRecord({ dialect, tables, record }: SqlContext, id: string): SqlStatement {
  const b = binder(dialect);
  return b.statement(`SELECT ${record} FROM ${tables.files} WHERE id = ${b.text(id)}`);
}

/** One condition of a statement, or none when its value is null. */
const given = <T>(value: T | null, sql: (value: T) => string): string => (value === null ? "" : sql(value));

export function singleStatementMethods(context: SqlContext): SingleStatementMethods {
  const { executor, dialect, tables, record } = context;
  const { files, usage } = tables;
  // Byte order on Postgres, whatever the database's collation, so ids and owners page in the same order everywhere;
  // SQLite's default collation already compares bytes.
  const byteOrder = (expression: string) => (dialect === "postgres" ? `${expression} COLLATE "C"` : expression);
  const run = (statement: SqlStatement) => runStatement(executor, statement);
  // A substring search, not LIKE, so `%` and `_` in the name mean themselves. Both sides fold ASCII letters alone,
  // which neither dialect's `lower` promises: Postgres's folds other letters by the database's locale, and SQLite's
  // does once the ICU extension replaces it (M11-R69).
  const nameContains = (b: Binder, name: string) => {
    const folded = foldAscii(name);
    if (dialect === "postgres") return `strpos(${FOLD_NAME}, ${b.text(folded)}) > 0`;
    // SQLite has no `translate`. Only a letter the search has can match one in the name, so only those are folded
    // there, one `replace` each: `a` to `z` and nothing else reaches the statement's text.
    const letters = new Set(folded.match(/[a-z]/g));
    const foldedName = [...letters].reduce((sql, l) => `replace(${sql}, '${l.toUpperCase()}', '${l}')`, "name");
    return `instr(${foldedName}, ${b.text(folded)}) > 0`;
  };
  // `"image/"` is every type of that top-level type. Postgres has an operator for "starts with" whose share of the
  // rows the planner reads from its statistics; an equality on `substr` it prices as one row in 200, and then sorts
  // every file of the owner instead of reading a page (M11-R192). SQLite has no such operator: types are ASCII, so
  // lengths in characters are lengths in bytes.
  const typeMatches = (b: Binder, type: string) => {
    if (!type.endsWith("/")) return `type = ${b.text(type)}`;
    if (dialect === "postgres") return `type ^@ ${b.text(type)}`;
    return `substr(type, 1, ${b.integer(type.length)}) = ${b.text(type)}`;
  };

  // Every owner's rows are read along the `created_at` index, each row checked against the filters. SQLite has no
  // statistics to see that and would read every row of the status or the route and sort them: a `+` before the column
  // keeps it off their indexes (M11-L7). Postgres chooses by its statistics.
  const offItsIndex = (owner: string | null) => (owner === null && dialect === "sqlite" ? "+" : "");
  // One owner's rows are the opposite: the owner index finds them, and Postgres must never walk `created_at` past
  // every other owner's rows to fill the page, which it prices about the same and so chose in one ANALYZE and not in
  // the next (M11-R190). In exactly one status the rows are a range of the owner index already in the page's order: the
  // order then leads with the owner, which only that index has, and the owner is compared as a one-element array,
  // because the planner drops a column it knows to be one value from an order. In several statuses or none the order
  // is one no index has, and the owner's rows are sorted (M11-L6). The rows and their order are the same in each form.
  const inOwnerOrder = (owner: string | null, statuses: readonly FileRecordStatus[] | null) =>
    dialect === "postgres" && owner !== null && statuses?.length === 1;
  const listedBy = (owner: string | null, statuses: readonly FileRecordStatus[] | null, direction: string) => {
    if (owner === null || (dialect === "sqlite" && statuses?.length === 1)) return `created_at ${direction}`;
    if (dialect === "sqlite") return `+created_at ${direction}`;
    return inOwnerOrder(owner, statuses)
      ? `owner ${direction}, created_at ${direction}`
      : `created_at + interval '0' ${direction}`;
  };
  // The cursor's time reaches Postgres as a subquery in one owner's listing: an index still starts at it, but the
  // planner cannot count the rows before it, so a later page is planned as the first one was. Counting them, it read
  // the cursor's range of `created_at` whenever that looked smaller than the owner's rows (M11-R191).
  const cursorTime = (b: Binder, owner: string | null, time: Date) =>
    dialect === "postgres" && owner !== null ? `(SELECT ${b.time(time)})` : b.time(time);

  async function list({ owner, statuses, route, name, type, order, limit, cursor }: Listing) {
    // `IN ()` is not SQL: no status, no rows.
    if (statuses?.length === 0) return { records: [], cursor: null };
    const b = binder(dialect);
    const [direction, after] = order === "newest" ? ["DESC", "<"] : ["ASC", ">"];
    const off = offItsIndex(owner);
    // Bound in the order they appear: SQLite's `?` placeholders take their values by position.
    const where = [
      given(owner, (value) =>
        inOwnerOrder(owner, statuses) ? `owner = ANY (ARRAY[${b.text(value)}])` : `owner = ${b.text(value)}`,
      ),
      given(statuses, (all) => `${off}status IN (${all.map((status) => b.text(status)).join(", ")})`),
      given(route, (value) => `${off}route = ${b.text(value)}`),
      given(name, (value) => nameContains(b, value)),
      given(type, (value) => typeMatches(b, value)),
      given(cursor, (value) => {
        const start = decodeCursor(value);
        return `(created_at, ${byteOrder("id")}) ${after} (${cursorTime(b, owner, start.time)}, ${b.text(start.id)})`;
      }),
    ].filter(Boolean);
    const sql = `SELECT ${record} FROM ${files} ${where.length > 0 ? "WHERE" : ""} ${where.join(" AND ")}
      ORDER BY ${listedBy(owner, statuses, direction)}, ${byteOrder("id")} ${direction}
      LIMIT ${b.integer(limit + 1)}`;
    const records = (await run(b.statement(sql))).map(toRecord);
    const { kept, cursor: next } = page(records, limit, (last) => encodeCursor(last.createdAt, last.id));
    return { records: kept, cursor: next };
  }

  return {
    async attach(id, uploadId, now) {
      const b = binder(dialect);
      const sql = `UPDATE ${files} SET upload_id = ${b.text(uploadId)}, updated_at = ${b.time(now)}
        WHERE id = ${b.text(id)} AND status = 'pending' AND (upload_id IS NULL OR upload_id = ${b.text(uploadId)})
        RETURNING id`;
      return (await run(b.statement(sql))).length > 0;
    },

    async get(id) {
      const [row] = await run(selectRecord(context, id));
      return row ? toRecord(row) : null;
    },

    async getMany(ids) {
      if (ids.length === 0) return [];
      const b = binder(dialect);
      const sql = `SELECT ${record} FROM ${files} WHERE id IN (${b.ids(ids)})`;
      return (await run(b.statement(sql))).map(toRecord);
    },

    async release(id, claim, now) {
      const b = binder(dialect);
      const sql = `UPDATE ${files} SET status = 'pending', claim = NULL, claimed_at = NULL, updated_at = ${b.time(now)}
        WHERE id = ${b.text(id)} AND status = 'completing' AND claim = ${b.text(claim)} RETURNING id`;
      return (await run(b.statement(sql))).length > 0;
    },

    async cleaned(id, now) {
      const b = binder(dialect);
      const sql = `UPDATE ${files} SET cleaned_at = ${b.time(now)}, updated_at = ${b.time(now)}
        WHERE id = ${b.text(id)} AND cleaned_at IS NULL`;
      await run(b.statement(sql));
    },

    // Reached only on a table with 1.1's columns: the store refuses the call first on any other.
    async retryUntil(id, until, now) {
      const b = binder(dialect);
      const sql = `UPDATE ${files} SET confirm_retry_until = ${b.time(until)}, updated_at = ${b.time(now)}
        WHERE id = ${b.text(id)} AND status IN ('pending', 'completing') AND confirm_retry_until IS NULL RETURNING id`;
      return (await run(b.statement(sql))).length > 0;
    },

    async usage(owner) {
      const b = binder(dialect);
      const sql = `SELECT ${USAGE_READ} FROM ${usage} WHERE owner = ${b.text(owner)}`;
      return toUsage((await run(b.statement(sql)))[0]);
    },

    stale: staleMethod(context, byteOrder),

    list,
    listAll: ({ status, ...rest }) => list({ ...rest, statuses: status === null ? null : [status] }),

    owners: (cursor, limit) => ownerPage("TRUE", cursor, limit),
    // The condition of the partial index cloudrop_usage_erasing_idx, written the same, so the database can use it.
    erasing: ({ cursor, limit }) => ownerPage("erase_requested_at IS NOT NULL AND erased_at IS NULL", cursor, limit),
  };

  /** One keyset page of the owners of the usage rows that match `where`, in byte order. */
  async function ownerPage(where: string, cursor: string | null, limit: number) {
    const b = binder(dialect);
    const after = cursor === null ? "" : `AND ${byteOrder("owner")} > ${b.text(cursor)}`;
    const sql = `SELECT owner FROM ${usage} WHERE ${where} ${after}
      ORDER BY ${byteOrder("owner")} LIMIT ${b.integer(limit + 1)}`;
    const owners = (await run(b.statement(sql))).map((row) => String(row.owner));
    const { kept, cursor: next } = page(owners, limit, (last) => last);
    return { owners: kept, cursor: next };
  }
}
