// Turns driver rows into the store's types. Drivers disagree on numbers and times (spec review I9): node-postgres and
// postgres.js return int8 and numeric sums as decimal text, Prisma returns BigInt and Decimal, node:sqlite and D1
// return numbers; Postgres times arrive as Dates, SQLite times are the integer milliseconds the core wrote.

import type { FileRecord, FileRecordStatus, MappedRecord, OwnerUsage } from "../../server/store.ts";
import type { SqlRow } from "./executor.ts";

/** The files table's columns as 1.0 has them, in the order of spec §3. */
export const FILE_COLUMNS: readonly string[] = [
  "id",
  "route",
  "key",
  "owner",
  "status",
  "name",
  "type",
  "size",
  "upload_id",
  "metadata",
  "result",
  "claim",
  "claimed_at",
  "expires_at",
  "created_at",
  "updated_at",
  "completed_at",
  "ended_at",
  "cleaned_at",
  "request_key",
];

/** The two columns 1.1 adds to the files table. A table without them serves every call that does not need them. */
export const UPGRADE_COLUMNS: readonly string[] = ["file_metadata", "confirm_retry_until"];

/** The columns a reserve writes, in the order its statements list the values; `file_metadata` last, where it exists. */
export const insertColumns = (upgraded: boolean): string =>
  `id, route, key, owner, status, name, type, size, metadata, expires_at, created_at, updated_at, request_key${
    upgraded ? ", file_metadata" : ""
  }`;

const RECORD_COLUMNS = FILE_COLUMNS.filter(
  (column) => column !== "claim" && column !== "updated_at" && column !== "request_key",
);

/**
 * The files columns a `FileRecord` is read from: every column except `claim`, `updated_at` and `request_key`. A table
 * without 1.1's columns is read without them, and its records hold null for both.
 */
export const recordColumns = (upgraded: boolean): string =>
  (upgraded ? [...RECORD_COLUMNS, ...UPGRADE_COLUMNS] : RECORD_COLUMNS).join(", ");

/** Record columns qualified with `alias`, for a statement that joins the files table to itself or to its input. */
export const qualifiedColumns = (record: string, alias: string): string =>
  record
    .split(", ")
    .map((column) => `${alias}.${column}`)
    .join(", ");

function describe(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : `${typeof value} ${String(value)}`;
}

/**
 * A whole number within 2^53 from a number, a decimal string, a bigint or a decimal-like object (Prisma's Decimal
 * prints as its digits). Throws on fractions and larger values rather than round: a byte count must stay exact.
 */
export function toSafeInteger(value: unknown, column: string): number {
  const digits = typeof value === "bigint" || (typeof value === "object" && value !== null) ? String(value) : value;
  const number = typeof digits === "string" && /^-?\d+$/.test(digits) ? Number(digits) : digits;
  if (typeof number === "number" && Number.isSafeInteger(number)) return number;
  throw new Error(`The database returned ${describe(value)} for ${column}; expected a whole number up to 2^53.`);
}

/** A time from a Date, an ISO string or milliseconds since the epoch. */
export function toDate(value: unknown, column: string): Date {
  const ms =
    value instanceof Date
      ? value.getTime()
      : typeof value === "string" && !/^-?\d+$/.test(value)
        ? Date.parse(value)
        : toSafeInteger(value, column);
  if (Number.isNaN(ms)) throw new Error(`The database returned ${describe(value)} for ${column}; expected a time.`);
  return new Date(ms);
}

const text = (row: SqlRow, column: string): string => {
  const value = row[column];
  if (typeof value === "string") return value;
  throw new Error(`The database returned ${describe(value)} for ${column}; expected text.`);
};
const optionalText = (row: SqlRow, column: string): string | null => (row[column] == null ? null : text(row, column));
const optionalDate = (row: SqlRow, column: string): Date | null =>
  row[column] == null ? null : toDate(row[column], column);

/**
 * A files row as its record. Only the store writes the status and the times, and each status's times follow from its
 * writes, so the row is cast to the union by status (M12-T1); the store contract's `expectWellFormed` proves the cast.
 */
export function toRecord(row: SqlRow): FileRecord {
  const record: MappedRecord = {
    id: text(row, "id"),
    route: text(row, "route"),
    key: text(row, "key"),
    name: text(row, "name"),
    type: text(row, "type"),
    size: toSafeInteger(row.size, "size"),
    metadata: optionalText(row, "metadata"),
    fileMetadata: optionalText(row, "file_metadata"),
    owner: optionalText(row, "owner"),
    // Only the store writes this column, always one of the FileRecordStatus values.
    status: text(row, "status") as FileRecordStatus,
    uploadId: optionalText(row, "upload_id"),
    result: optionalText(row, "result"),
    expiresAt: toDate(row.expires_at, "expires_at"),
    createdAt: toDate(row.created_at, "created_at"),
    claimedAt: optionalDate(row, "claimed_at"),
    completedAt: optionalDate(row, "completed_at"),
    endedAt: optionalDate(row, "ended_at"),
    cleanedAt: optionalDate(row, "cleaned_at"),
    confirmRetryUntil: optionalDate(row, "confirm_retry_until"),
  };
  return record as FileRecord;
}

/** The usage columns `toUsage` reads. */
export const USAGE_READ = "reserved_bytes, active_bytes, files, erase_requested_at, erased_at";

/** An erase mark from its two columns: null when `erase_requested_at` is (M12-O1). */
export function toErasure(row: SqlRow | undefined): OwnerUsage["erasure"] {
  if (row?.erase_requested_at == null) return null;
  return {
    requestedAt: toDate(row.erase_requested_at, "erase_requested_at"),
    erasedAt: optionalDate(row, "erased_at"),
  };
}

export function toUsage(row: SqlRow | undefined): OwnerUsage {
  if (!row) return { reservedBytes: 0, activeBytes: 0, files: 0, erasure: null };
  return {
    reservedBytes: toSafeInteger(row.reserved_bytes, "reserved_bytes"),
    activeBytes: toSafeInteger(row.active_bytes, "active_bytes"),
    files: toSafeInteger(row.files, "files"),
    erasure: toErasure(row),
  };
}

/** A `stale` or `list` cursor: the last row's time in milliseconds and its id, so the next page starts strictly after both. */
export function encodeCursor(time: Date, id: string): string {
  return `${time.getTime()}:${id}`;
}

export function decodeCursor(cursor: string): { time: Date; id: string } {
  const match = /^(\d+):(.*)$/s.exec(cursor);
  if (!match?.[1] || match[2] === undefined) {
    throw new Error("This cursor was not made by the store. Start again with cursor null.");
  }
  return { time: new Date(Number(match[1])), id: match[2] };
}

/** A keyset page: `limit + 1` rows were asked for, so a row beyond the page means another page follows. */
export function page<T>(rows: T[], limit: number, cursorOf: (last: T) => string): { kept: T[]; cursor: string | null } {
  const kept = rows.slice(0, limit);
  const last = kept.at(-1);
  return { kept, cursor: rows.length > limit && last !== undefined ? cursorOf(last) : null };
}
