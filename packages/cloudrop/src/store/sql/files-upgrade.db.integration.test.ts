// Upgrading to 1.1 (M14-D1, M14-D2): a files table without `file_metadata` and `confirm_retry_until` keeps serving
// what 1.0 served, and the two calls that need a column fail with INVALID_CONFIG that prints the upgrade's SQL for the
// dialect and the table's own name. The oracle is the database: that SQL, run as printed, makes the same store serve
// those calls, with no restart.

import { describe, expect, test } from "vitest";
import { pgExecutor, sqliteExecutor, sqlStore } from "../../adapters/sql.ts";
import type { CloudropStore, NewFile } from "../../server/store.ts";
import { useAppSchema, usePostgresDatabase } from "../../testing/db/postgres.ts";
import type { TestDatabase } from "../../testing/db/schema.ts";
import { useSqliteDatabase } from "../../testing/db/sqlite.ts";

const NOW = new Date("2026-12-09T10:20:30.123Z");
const LATER = new Date("2026-12-09T11:20:30.123Z");
const SWEEP = { kind: "expire", claimedBefore: NOW, limit: 10, cursor: null } as const;

const file = (id: string, fileMetadata?: string): NewFile => ({
  id,
  route: "photos",
  key: `photos/${id}.jpg`,
  name: `${id}.jpg`,
  type: "image/jpeg",
  size: 10,
  metadata: null,
  ...(fileMetadata === undefined ? {} : { fileMetadata }),
});

const reserve = (store: CloudropStore<unknown>, files: NewFile[]) =>
  store.reserve({ owner: "u-1", limit: null, expiresAt: LATER, requestKey: null, files }, NOW);

/** The printed SQL, one statement at a time. */
const statements = (sql: string): string[] =>
  sql
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");

/**
 * On tables as 1.0 made them: an upload without metadata of its own runs to completion, through the batch methods too,
 * and its record holds null for both new fields. The two calls that need a column are refused with `sql`; once that is
 * run, the same store serves them.
 */
async function upgradesWith(db: TestDatabase, store: CloudropStore<unknown>, sql: string) {
  expect(await reserve(store, [file("f-1"), file("f-2")])).toEqual(["reserved", "reserved"]);
  expect(await store.claimBatch?.(["f-1"], "claim-a", NOW, 60_000)).toEqual([{ kind: "claimed" }]);
  expect(await store.completeBatch?.([{ id: "f-1", result: null }], "claim-a", NOW)).toMatchObject([
    { changed: true, record: { status: "completed", fileMetadata: null, confirmRetryUntil: null } },
  ]);
  expect((await store.stale({ ...SWEEP, before: new Date(LATER.getTime() + 1) })).records).toMatchObject([
    { id: "f-2", fileMetadata: null, confirmRetryUntil: null },
  ]);
  const refused = { code: "INVALID_CONFIG", message: expect.stringContaining(`Run, in a migration: ${sql}`) };
  await expect(reserve(store, [file("f-3", '{"width":800}')])).rejects.toMatchObject(refused);
  await expect(store.retryUntil?.("f-2", NOW, NOW)).rejects.toMatchObject(refused);
  expect(await store.get("f-3")).toBeNull();

  for (const statement of statements(sql)) await db.query(statement);
  expect(await reserve(store, [file("f-3", '{"width":800}')])).toEqual(["reserved"]);
  expect((await store.get("f-3"))?.fileMetadata).toBe('{"width":800}');
  expect(await store.retryUntil?.("f-2", NOW, NOW)).toBe(true);
  // Overdue a millisecond after its deadline, while its token lives for another hour.
  expect((await store.stale({ ...SWEEP, before: new Date(NOW.getTime() + 1) })).records).toMatchObject([
    { id: "f-2", confirmRetryUntil: NOW },
  ]);
}

const INDEX = "cloudrop_files_status_confirm_retry_until_idx";

describe("Postgres, a files table from 1.0, in a schema", () => {
  const db = usePostgresDatabase();
  const schema = useAppSchema(db);

  test("uploads that need no new column keep working, and the printed upgrade makes the store serve the rest", async () => {
    await db.reset();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.createTables({ schema });
    const files = `"${schema}"."cloudrop_files"`;
    // Dropping the column drops the index on it.
    await db.query(`ALTER TABLE ${files} DROP COLUMN file_metadata, DROP COLUMN confirm_retry_until`);
    await upgradesWith(
      db,
      sqlStore(pgExecutor(db.pool), { tables: { schema } }),
      `ALTER TABLE ${files} ADD COLUMN file_metadata text, ADD COLUMN confirm_retry_until timestamptz(3); CREATE INDEX "${INDEX}" ON ${files} (status, confirm_retry_until) WHERE confirm_retry_until IS NOT NULL;`,
    );
    const indexes = await db.query("SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = $2", [
      schema,
      INDEX,
    ]);
    expect(indexes).toEqual([
      {
        indexdef: `CREATE INDEX ${INDEX} ON ${schema}.cloudrop_files USING btree (status, confirm_retry_until) WHERE (confirm_retry_until IS NOT NULL)`,
      },
    ]);
  });
});

describe("SQLite, a files table from 1.0 with its own name", () => {
  const db = useSqliteDatabase();

  test("uploads that need no new column keep working, and the printed upgrade makes the store serve the rest", async () => {
    await db.createTables({ files: "uploads" });
    await db.query('DROP INDEX "uploads_status_confirm_retry_until_idx"');
    await db.query("ALTER TABLE uploads DROP COLUMN confirm_retry_until");
    await db.query("ALTER TABLE uploads DROP COLUMN file_metadata");
    await upgradesWith(
      db,
      sqlStore(sqliteExecutor(db.database), { tables: { files: "uploads" } }),
      'ALTER TABLE "uploads" ADD COLUMN file_metadata TEXT; ALTER TABLE "uploads" ADD COLUMN confirm_retry_until INTEGER; CREATE INDEX "uploads_status_confirm_retry_until_idx" ON "uploads" (status, confirm_retry_until) WHERE confirm_retry_until IS NOT NULL;',
    );
    const indexes = await db.query(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'uploads' AND name LIKE '%retry%'",
    );
    expect(indexes).toEqual([{ name: "uploads_status_confirm_retry_until_idx" }]);
  });

  // A migration that stopped half way: only the missing column is added, so the printed SQL runs without an error.
  test("a table with one of the two columns gets only the other", async () => {
    await db.createTables();
    await db.query(`DROP INDEX "${INDEX}"`);
    await db.query("ALTER TABLE cloudrop_files DROP COLUMN confirm_retry_until");
    const store = sqlStore(sqliteExecutor(db.database));
    await reserve(store, [file("f-1")]);
    await expect(store.retryUntil?.("f-1", NOW, NOW)).rejects.toMatchObject({
      code: "INVALID_CONFIG",
      message: expect.stringContaining(
        `Run, in a migration: ALTER TABLE "cloudrop_files" ADD COLUMN confirm_retry_until INTEGER; CREATE INDEX "${INDEX}" ON "cloudrop_files" (status, confirm_retry_until) WHERE confirm_retry_until IS NOT NULL;`,
      ),
    });
  });
});
