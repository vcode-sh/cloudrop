// Postgres under real lock contention: transaction mode's lock timeout on postgres.js, a reconcile or a guarded
// transition that waits for another transaction, and what an app may do through `tx`. Each row holds a lock on purpose
// and lets go of it however the row ends, so a failure cannot leave a lock for the next one.

import pg from "pg";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { untilOneWaits, usePostgresDatabase } from "../testing/db/postgres.ts";
import { rawTables } from "../testing/db/raw-tables.ts";
import {
  type PgQueryable,
  type PostgresJsSql,
  pgExecutor,
  postgresJsExecutor,
  sqlStore,
  type TransactionalSqlExecutor,
} from "./sql.ts";

const NOW = new Date("2026-11-17T10:20:30.123Z");
const LEASE = 60_000;
const PID = "SELECT pg_backend_pid() AS pid";
const file = (id: string, size: number) => ({
  id,
  route: "files",
  key: `users/${id}.bin`,
  name: `${id}.bin`,
  type: "application/octet-stream",
  size,
  metadata: null,
});

/** A promise the test resolves when it is ready, to keep a transaction open until then. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

const backendPid = async (tx: PgQueryable) => (await tx.query(PID)).rows[0]?.pid;

describe("Postgres under lock contention", () => {
  const db = usePostgresDatabase();
  let sql: PostgresJsSql & { end(): Promise<void> };
  beforeAll(() => {
    sql = postgres(db.url, { max: 10 });
  });
  afterAll(() => sql?.end());

  /** A store over fresh tables, with its transaction. */
  async function transactionalStore<TTx>(executor: () => TransactionalSqlExecutor<TTx>) {
    await db.reset();
    await db.createTables();
    const store = sqlStore(executor(), { transaction: true });
    return { store, transaction: store.transaction.bind(store) };
  }

  /** Waits until a statement is blocked by the backend `holder`, so the test knows its race is set up. */
  const untilBlockedBy = (holder: unknown) =>
    untilOneWaits(
      db,
      "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))",
      [holder],
      `Nothing ever waited for backend ${holder}.`,
    );

  test("postgres.js: a claim waiting on another transaction's row lock is busy after the 2 s lock timeout", async () => {
    // Takes 2 s by design: the lock timeout is what turns the wait into an answer. The waiting transaction then ends
    // normally, so postgres.js must also cope with committing a transaction the timeout aborted.
    const { store, transaction } = await transactionalStore(() => postgresJsExecutor(sql));
    await store.reserve({ owner: "u-1", limit: null, expiresAt: NOW, requestKey: null, files: [file("f-1", 1)] }, NOW);
    const held = gate();
    const claimed = gate();
    const holder = transaction(async (_tx, inner) => {
      expect(await inner.claim("f-1", "claim-a", NOW, LEASE)).toEqual({ kind: "claimed" });
      claimed.open();
      await held.opened;
    });
    // The second transaction starts only once the first holds the claim, so it cannot claim first.
    await claimed.opened;
    const started = Date.now();
    const waiting = await transaction((_tx, inner) => inner.claim("f-1", "claim-b", NOW, LEASE)).finally(held.open);
    await holder;
    expect(waiting).toEqual({ kind: "busy" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
    expect((await rawTables(db).files())[0]).toMatchObject({ status: "completing", claim: "claim-a" });
  });

  test("node-postgres: a refusal that waited for a transaction's completion answers the completed row", async () => {
    const { store, transaction } = await transactionalStore(() => pgExecutor(db.pool));
    await store.reserve({ owner: "u-1", limit: null, expiresAt: NOW, requestKey: null, files: [file("f-1", 10)] }, NOW);
    const held = gate();
    let holder: unknown;
    const completed = gate();
    const completing = transaction(async (tx, inner) => {
      holder = await backendPid(tx);
      await inner.claim("f-1", "claim-a", NOW, LEASE);
      await inner.complete("f-1", "claim-a", '{"id":1}', NOW);
      completed.open();
      await held.opened;
    });
    await completed.opened;
    // The refusal's guarded UPDATE waits for the transaction's row lock, then finds the row no longer pending.
    const refusing = store.end("f-1", "pending", "rejected", NOW);
    try {
      await untilBlockedBy(holder);
    } finally {
      held.open();
      await completing;
    }
    const refused = await refusing;
    expect(refused).toEqual({ changed: false, record: await store.get("f-1") });
    expect(refused.record).toMatchObject({ status: "completed", result: '{"id":1}', completedAt: NOW });
  });

  test("after the claim, the app's statements through tx run at the lock timeout its session set", async () => {
    await db.reset();
    await db.createTables();
    // One connection, whose session sets its own lock timeout as an app's pool hook would.
    const pool = new pg.Pool({ connectionString: db.url, max: 1 });
    try {
      await pool.query("SET lock_timeout = '7s'");
      const store = sqlStore(pgExecutor(pool), { transaction: true });
      await store.reserve(
        { owner: "u-1", limit: null, expiresAt: NOW, requestKey: null, files: [file("f-1", 10)] },
        NOW,
      );
      const seen = await store.transaction(async (tx, inner) => {
        const during = await inner.claim("f-1", "claim-a", NOW, LEASE);
        return { during, after: (await tx.query("SHOW lock_timeout")).rows };
      });
      expect(seen).toEqual({ during: { kind: "claimed" }, after: [{ lock_timeout: "7s" }] });
    } finally {
      await pool.end();
    }
  });

  test("node-postgres: a connection that dies while onComplete runs fails the completion and never escapes", async () => {
    await db.reset();
    await db.createTables();
    const pool = new pg.Pool({ connectionString: db.url, max: 1 });
    // The app handles its idle connections' errors, as node-postgres asks; a client the executor checked out is its own.
    pool.on("error", () => {});
    const escaped: unknown[] = [];
    const recordEscape = (error: unknown) => escaped.push(error);
    process.on("uncaughtException", recordEscape);
    try {
      const store = sqlStore(pgExecutor(pool), { transaction: true });
      await store.reserve(
        { owner: "u-1", limit: null, expiresAt: NOW, requestKey: null, files: [file("f-1", 10)] },
        NOW,
      );
      const completing = store.transaction(async (tx, inner) => {
        await inner.claim("f-1", "claim-a", NOW, LEASE);
        const client = tx as pg.PoolClient;
        // A client whose 'error' event was thrown may never report its end: wait at most a second for it.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const closed = new Promise((resolve) => {
          client.once("end", resolve);
          timer = setTimeout(resolve, 1000);
        });
        // The connection dies between two statements, while the client waits for onComplete.
        await db.query("SELECT pg_terminate_backend($1)", [(await client.query(PID)).rows[0]?.pid]);
        await closed.finally(() => clearTimeout(timer));
        return inner.complete("f-1", "claim-a", null, NOW);
      });
      await expect(completing).rejects.toThrow("not queryable");
      expect(escaped).toEqual([]);
      // The claim rolled back with the connection, and the pool's next connection serves the retry.
      expect(await store.get("f-1")).toMatchObject({ status: "pending", claimedAt: null });
    } finally {
      process.off("uncaughtException", recordEscape);
      await pool.end();
    }
  });

  test("reconcile waits for a reserve that is still open, then counts it", async () => {
    const { store, transaction } = await transactionalStore(() => pgExecutor(db.pool));
    await store.reserve({ owner: "u-1", limit: null, expiresAt: NOW, requestKey: null, files: [file("f-0", 10)] }, NOW);
    const drifted = { reservedBytes: 999, activeBytes: 0, files: 0, eraseRequestedAt: null, erasedAt: null };
    await rawTables(db).putUsage({ owner: "u-1", ...drifted, updatedAt: NOW });
    const held = gate();
    const reserved = gate();
    let holder: unknown;
    const reserving = transaction(async (tx, inner) => {
      holder = await backendPid(tx);
      await inner.reserve(
        { owner: "u-1", limit: null, expiresAt: NOW, requestKey: null, files: [file("f-1", 5)] },
        NOW,
      );
      reserved.open();
      await held.opened;
    });
    await reserved.opened;
    const reconciling = store.reconcile("u-1");
    // Commit the reserve only once reconcile is blocked on the usage row, so a recount from a snapshot taken before
    // the commit would overwrite the reserve's 5 bytes.
    try {
      await untilBlockedBy(holder);
    } finally {
      held.open();
      await reserving;
    }
    expect(await reconciling).toBe(true);
    expect(await store.usage("u-1")).toEqual({ reservedBytes: 15, activeBytes: 0, files: 0, erasure: null });
  });
});
