// The store's two tables: names validated and quoted once at construction, and a lazy check that every column the
// core reads exists, so a schema mistake fails with a message naming the table and the column instead of a driver error
// on the first upload. The two columns 1.1 adds are the exception: a table without them is served as 1.0 served it.

import { CloudropError, configError } from "../../errors.ts";
import { isMissingFromSchema, isPermissionDenied, type SqlDialect, type SqlExecutor } from "./executor.ts";
import { FILE_COLUMNS, UPGRADE_COLUMNS } from "./records.ts";

/** The table names a store is built with; columns are fixed. */
export interface StoreTables {
  files?: string;
  usage?: string;
  /**
   * Postgres only: the schema both tables live in, such as `"app"`. Without it the statements name the tables alone,
   * and the connection's search path finds them.
   */
  schema?: string;
}

/** The names with their defaults, validated. */
export interface TableNames {
  files: string;
  usage: string;
  schema?: string;
}

/** Both tables as SQL names: quoted, and qualified with the schema when there is one. */
export interface QuotedTables {
  files: string;
  usage: string;
}

type Reader = Pick<SqlExecutor<unknown>, "query" | "dialect">;

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const NO_SQLITE_SCHEMA = "SQLite has no schemas: remove schema from { tables }.";

/** The erase mark's columns (M12-O1), added in 1.0: a table without them gets the upgrade's exact SQL. */
const ERASE_COLUMNS = ["erase_requested_at", "erased_at"];
const USAGE_COLUMNS = ["owner", "reserved_bytes", "active_bytes", "files", "updated_at", ...ERASE_COLUMNS];

/** Fills in the default names and validates every name: they are the only text the core puts into SQL unbound. */
export function tableNames(tables: StoreTables = {}, dialect: SqlDialect): TableNames {
  const { schema } = tables;
  if (schema !== undefined && dialect === "sqlite") throw configError(NO_SQLITE_SCHEMA);
  const names = { files: tables.files ?? "cloudrop_files", usage: tables.usage ?? "cloudrop_usage" };
  const checked = schema === undefined ? names : { ...names, schema };
  for (const [option, name] of Object.entries(checked)) {
    if (typeof name !== "string" || !NAME.test(name)) {
      const what = option === "schema" ? "schema" : `${option} table`;
      throw configError(
        `The ${what} name ${JSON.stringify(name)} is not allowed. Use letters, digits and "_", not starting with a digit: { tables: { ${option}: "..." } }.`,
      );
    }
  }
  return checked;
}

/** The names as SQL: quoted, and prefixed with the quoted schema when there is one. */
export function quoteTables({ files, usage, schema }: TableNames): QuotedTables {
  const prefix = schema === undefined ? "" : `"${schema}".`;
  return { files: `${prefix}"${files}"`, usage: `${prefix}"${usage}"` };
}

/** Reads `columns` of `table` without reading a row: the database's error when it says they are not there, else null. */
type MissingRead = (table: string, columns: string) => Promise<unknown>;

/**
 * The first problem with one table: the table itself, or its first missing column in the order of spec §3. Only called
 * after the whole-table read failed, so the probes run on the error path alone.
 */
async function findMissing(missing: MissingRead, table: string, columns: readonly string[]): Promise<string | null> {
  if ((await missing(table, "1")) !== null) return `The table ${table} does not exist.`;
  for (const column of columns) {
    if ((await missing(table, column)) !== null) return `The table ${table} has no column "${column}".`;
  }
  return null;
}

/** SQLite adds one column per statement; Postgres takes them in one `ALTER TABLE`. */
function addColumns(dialect: SqlDialect, table: string, columns: readonly string[], typeOf: (col: string) => string) {
  const adds = columns.map((column) => `ADD COLUMN ${column} ${typeOf(column)}`);
  return dialect === "postgres"
    ? `ALTER TABLE ${table} ${adds.join(", ")};`
    : adds.map((add) => `ALTER TABLE ${table} ${add};`).join(" ");
}

/**
 * The SQL that adds the erase mark to a usage table of 0.6 or earlier, for this dialect and these names: the `columns`
 * it lacks, then the index, which cannot exist while either is missing. No `columns` (a migration added them while the
 * check read the table) leaves the index alone.
 */
function eraseMarkUpgrade(dialect: SqlDialect, names: TableNames, columns: readonly string[]): string {
  const usage = quoteTables(names).usage;
  const index = `CREATE INDEX "${names.usage}_erasing_idx" ON ${usage} (owner) WHERE erase_requested_at IS NOT NULL AND erased_at IS NULL;`;
  if (columns.length === 0) return index;
  const added = addColumns(dialect, usage, columns, () => (dialect === "postgres" ? "timestamptz(3)" : "INTEGER"));
  return `${added} ${index}`;
}

/** The types of 1.1's two columns: a time is `timestamptz(3)` on Postgres and integer milliseconds on SQLite. */
const UPGRADE_TYPES: Record<SqlDialect, Record<string, string>> = {
  postgres: { file_metadata: "text", confirm_retry_until: "timestamptz(3)" },
  sqlite: { file_metadata: "TEXT", confirm_retry_until: "INTEGER" },
};

/**
 * The SQL that adds 1.1's `columns` to a files table of 1.0, for this dialect and these names, and with
 * `confirm_retry_until` the index the sweep finds overdue files by, which cannot exist without the column.
 */
function filesUpgrade(dialect: SqlDialect, names: TableNames, columns: readonly string[]): string {
  const files = quoteTables(names).files;
  const added = addColumns(dialect, files, columns, (column) => UPGRADE_TYPES[dialect][column] ?? "TEXT");
  if (!columns.includes("confirm_retry_until")) return added;
  return `${added} CREATE INDEX "${names.files}_status_confirm_retry_until_idx" ON ${files} (status, confirm_retry_until) WHERE confirm_retry_until IS NOT NULL;`;
}

/** What a call that needs 1.1's columns is refused with on a files table that lacks `absent`: the upgrade's SQL. */
export function upgradeNeeded(dialect: SqlDialect, names: TableNames, absent: readonly string[]): CloudropError {
  return new CloudropError(
    "INVALID_CONFIG",
    `The table ${quoteTables(names).files} has no column "${absent[0]}". cloudrop 1.1 keeps a file's own metadata (fileMetadata) and the retry deadline of a failed completion (confirmationRetryWindowMs) in two new columns of that table. Run, in a migration: ${filesUpgrade(dialect, names, absent)}`,
  );
}

/** What to do about the first missing piece: the upgrade's SQL for the erase mark, else the tables from the docs. */
async function remedy(dialect: SqlDialect, names: TableNames, missing: MissingRead, table: string, found: string) {
  const eraseMark =
    table === quoteTables(names).usage && ERASE_COLUMNS.some((column) => found.endsWith(`"${column}".`));
  if (!eraseMark) return "Create the store's tables as the cloudrop docs show, or pass their names in { tables }.";
  const absent: string[] = [];
  for (const column of ERASE_COLUMNS) if ((await missing(table, column)) !== null) absent.push(column);
  const upgrade = eraseMarkUpgrade(dialect, names, absent);
  return `cloudrop 1.0 keeps an owner's erase mark in that table. Run, in a migration: ${upgrade}`;
}

/**
 * Reads every column of the store's tables without reading a row; `tracked` false leaves the usage table out, for a
 * store that keeps no counters. Only the database's own word blames the schema or the role (M11-R62): when it says a
 * table or a column is not there, throws `INVALID_CONFIG` naming the table (qualified, when it has a schema) and its
 * first missing column; when it says the role may not read a table, `INVALID_CONFIG` naming the grants the store needs.
 * Any other failure (the database is down, a statement was cancelled) is thrown as it is.
 *
 * Answers which of 1.1's two columns the files table lacks: none after the upgrade. A table without them is not a
 * mistake, so nothing is thrown for them here; the store refuses only the calls that need them (`upgradeNeeded`).
 */
export async function checkSchema(executor: Reader, names: TableNames, tracked: boolean): Promise<string[]> {
  const { files, usage } = quoteTables(names);
  const usageGrant = tracked ? ` GRANT SELECT, INSERT, UPDATE, DELETE ON ${usage} TO <role>;` : "";
  const missing: MissingRead = async (table, columns) => {
    try {
      await executor.query(`SELECT ${columns} FROM ${table} WHERE 1 = 0`, []);
      return null;
    } catch (error) {
      if (isMissingFromSchema(error)) return error;
      if (!isPermissionDenied(error)) throw error;
      throw new CloudropError(
        "INVALID_CONFIG",
        `The database role may not read the table ${table} (permission denied). Grant it what the store needs: GRANT SELECT, INSERT, UPDATE ON ${files} TO <role>;${usageGrant} and, for tables outside the public schema, GRANT USAGE ON SCHEMA <schema> TO <role>;`,
        { cause: error },
      );
    }
  };
  /** Throws for the table's first missing piece. */
  const required = async (table: string, columns: readonly string[]): Promise<void> => {
    const cause = await missing(table, columns.join(", "));
    if (cause === null) return;
    const found = await findMissing(missing, table, columns);
    // Nothing is missing any more: the schema was fixed between the two reads, and the next call passes.
    if (found === null) throw cause;
    const fix = await remedy(executor.dialect, names, missing, table, found);
    throw new CloudropError("INVALID_CONFIG", `${found} ${fix}`, { cause });
  };
  const absent: string[] = [];
  // One read for a table that has every column; the 1.0 columns and each new one only when that read failed.
  if ((await missing(files, [...FILE_COLUMNS, ...UPGRADE_COLUMNS].join(", "))) !== null) {
    await required(files, FILE_COLUMNS);
    for (const column of UPGRADE_COLUMNS) if ((await missing(files, column)) !== null) absent.push(column);
  }
  if (tracked) await required(usage, USAGE_COLUMNS);
  return absent;
}
