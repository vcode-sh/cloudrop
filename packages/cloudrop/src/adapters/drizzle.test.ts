// drizzleStore's Drizzle-specific driver checks and statement translation. It names only what drizzle-orm 0.45 and 1.0
// both export, so scripts/check-drizzle-versions.sh compiles it against 0.45 too. What the store does on a real
// database is proven by the store contract in drizzle.db.integration.test.ts.

import Database from "better-sqlite3";
import { drizzle as betterSqlite } from "drizzle-orm/better-sqlite3";
import { drizzle as nodePostgres } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle as pgProxy } from "drizzle-orm/pg-proxy";
import pg from "pg";
import { afterAll, describe, expect, onTestFinished, test } from "vitest";
import { schemaStatements } from "../testing/db/schema.ts";
import { drizzleSql } from "./drizzle/statement.ts";
import { drizzleStore } from "./drizzle.ts";

const sqliteConnection = new Database(":memory:");
afterAll(() => sqliteConnection.close());
const sqliteDb = betterSqlite({ client: sqliteConnection });
const NOW = new Date("2026-11-17T10:20:30.123Z");

const invalidConfig = (message: string) => expect.objectContaining({ code: "INVALID_CONFIG", message });

describe("drizzleStore", () => {
  test("refuses a single node-postgres Client, whose one connection every request would share", () => {
    // Drizzle runs BEGIN on a Client's only connection, so another request's reserve would join (and roll back with)
    // an onComplete transaction.
    const client = new pg.Client();
    expect(() => drizzleStore(nodePostgres({ client }), { dialect: "postgres", transaction: true })).toThrow(
      invalidConfig(
        "drizzleStore needs a pg Pool, not a single pg Client: a transaction on the one shared connection would take every other request's statements with it. Pass drizzle({ client: new Pool({ connectionString }) }), or use postgres.js.",
      ),
    );
  });

  test("names the shape when a driver's execute() answers neither rows nor { rows }", async () => {
    // pg-proxy hands back whatever the callback calls rows; this one answers the shape of Drizzle's AWS Data API driver.
    const store = drizzleStore(
      pgProxy(async () => ({ rows: { records: [], numberOfRecordsUpdated: 0 } as never })),
      { dialect: "postgres" },
    );
    await expect(store.get("f-1")).rejects.toThrow(
      invalidConfig(
        "This Drizzle driver's execute() answered { records, numberOfRecordsUpdated }, not rows or { rows }. Use drizzleStore with node-postgres or postgres.js, or build an executor for cloudrop/adapters/sql.",
      ),
    );
  });

  test("tells a write from a read by its RETURNING clause, not by a table named returning", async () => {
    // better-sqlite3 refuses `all` for a statement that answers no rows, such as the usage upsert of a reserve.
    const connection = new Database(":memory:");
    onTestFinished(() => {
      connection.close();
    });
    const tables = { files: "uploads", usage: "returning" };
    for (const statement of schemaStatements("sqlite", tables)) connection.exec(statement);
    const store = drizzleStore(betterSqlite({ client: connection }), { dialect: "sqlite", tables });
    const file = {
      id: "f-1",
      route: "files",
      key: "a.txt",
      name: "a.txt",
      type: "text/plain",
      size: 5,
      metadata: null,
    };
    expect(
      await store.reserve({ owner: "u-1", limit: 100, expiresAt: NOW, requestKey: null, files: [file] }, NOW),
    ).toEqual(["reserved"]);
    expect(await store.usage("u-1")).toEqual({ reservedBytes: 5, activeBytes: 0, files: 0, erasure: null });
  });
});

describe("drizzleSql", () => {
  test("on Postgres, keeps each cast and takes the value $n names, even out of order", () => {
    const query = drizzleSql("postgres", {
      sql: "UPDATE t SET a = $2::bigint WHERE id = $1::text AND b = $3::timestamptz",
      params: ["f-1", 7, "2026-11-17T10:00:00.000Z"],
    });
    expect(new PgDialect().sqlToQuery(query)).toMatchObject({
      sql: "UPDATE t SET a = $1::bigint WHERE id = $2::text AND b = $3::timestamptz",
      params: [7, "f-1", "2026-11-17T10:00:00.000Z"],
    });
  });

  test("on SQLite, gives each ? the next value, null included", () => {
    const query = drizzleSql("sqlite", { sql: "SELECT ? AS a, ? AS b, ? AS c", params: ["f-1", null, 9] });
    expect(sqliteDb.all(query)).toEqual([{ a: "f-1", b: null, c: 9 }]);
  });
});
