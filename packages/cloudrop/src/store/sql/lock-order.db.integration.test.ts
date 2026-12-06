// Postgres row locks under transaction mode: a revoke beside a completion in a transaction waits only for the held row
// and ends it when the completion rolls back (M11-R240), and a completion deadlocked with an app's transaction retries.

import { describe, expect, test } from "vitest";
import { pgExecutor, sqlStore } from "../../adapters/sql.ts";
import { type PostgresTestDatabase, untilOneWaits, usePostgresDatabase } from "../../testing/db/postgres.ts";

const NOW = new Date("2026-11-21T10:20:30.123Z");

const files = (prefix: string, rows: number) =>
  Array.from({ length: rows }, (_, index) => ({
    id: `${prefix}-${index}`,
    route: "files",
    key: `users/u-1/${prefix}-${index}.bin`,
    name: `${index}.bin`,
    type: "application/octet-stream",
    size: 1,
    metadata: null,
  }));

const BLOCKED_BY = "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))";

/**
 * Runs `call` into a deadlock with an app's own transaction, which takes the usage row first, the order no statement
 * of the store uses, and then asks for file f-0, which `call` holds by then. `call` has waited longer, so its deadlock
 * check runs first and Postgres ends it (40P01), which lets the app go on. Answers what `call` answers in the end.
 */
async function deadlockedWithApp<T>(db: PostgresTestDatabase, call: () => Promise<T>): Promise<T> {
  const app = await db.pool.connect();
  try {
    await app.query("BEGIN");
    const { rows } = await app.query("SELECT pg_backend_pid() AS pid FROM cloudrop_usage FOR UPDATE");
    const calling = call();
    await untilOneWaits(db, BLOCKED_BY, [rows[0]?.pid], "The call never waited for the app's transaction.");
    await app.query("UPDATE cloudrop_files SET name = 'renamed' WHERE id = 'f-0'");
    await app.query("COMMIT");
    return await calling;
  } finally {
    await app.query("ROLLBACK").catch(() => undefined);
    app.release();
  }
}

describe("Postgres lock order", () => {
  const db = usePostgresDatabase();

  test("a revoke waits for a completion in a transaction, and ends its row when the completion rolls back", async () => {
    await db.reset();
    await db.createTables();
    const store = sqlStore(pgExecutor(db.pool), { transaction: true });
    await store.reserve({ owner: "u-1", limit: null, expiresAt: NOW, requestKey: null, files: files("f", 2) }, NOW);
    let failOnComplete = () => {};
    const claimed = new Promise<unknown>((resolve) => {
      void store
        .transaction(async (tx, inner) => {
          await inner.claim("f-0", "claim-a", NOW, 60_000);
          resolve((await tx.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid);
          await new Promise((_, reject) => {
            failOnComplete = () => reject(new Error("onComplete failed"));
          });
        })
        .catch(() => undefined);
    });
    // Once the completion holds f-0: a revoke sent before could end both rows first and wait for nothing.
    const pid = await claimed;
    const revoking = store.revoke("u-1", NOW);
    try {
      await untilOneWaits(db, BLOCKED_BY, [pid], "The revoke never waited for the completion.");
      // The file nobody held is ended already; the sign-out waits only for the one being completed.
      expect((await store.get("f-1"))?.status).toBe("aborted");
    } finally {
      failOnComplete();
    }
    expect(await revoking).toBe(2);
    expect((await store.get("f-0"))?.status).toBe("aborted");
    expect(await store.usage("u-1")).toEqual({ reservedBytes: 0, activeBytes: 0, files: 0, erasure: null });
  });

  // Takes 1 s by design: Postgres looks for a deadlock once a statement has waited for its deadlock_timeout.
  test("node-postgres: a completion in a transaction, from its claim, runs again after a deadlock with an app's transaction", async () => {
    await db.reset();
    await db.createTables();
    const store = sqlStore(pgExecutor(db.pool), { transaction: true });
    await store.reserve({ owner: "u-1", limit: null, expiresAt: NOW, requestKey: null, files: files("f", 2) }, NOW);
    let runs = 0;
    const completing = () =>
      store.transaction(async (_tx, inner) => {
        runs += 1;
        // Holds the file row from here, then waits for the usage row to count the completion.
        await inner.claim("f-0", "claim-a", NOW, 60_000);
        return (await inner.complete("f-0", "claim-a", null, NOW)).changed;
      });
    expect(await deadlockedWithApp(db, completing)).toBe(true);
    expect(runs).toBe(2);
    expect(await store.usage("u-1")).toEqual({ reservedBytes: 1, activeBytes: 1, files: 1, erasure: null });
  });
});
