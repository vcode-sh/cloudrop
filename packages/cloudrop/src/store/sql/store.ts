// The SQL core's entry: a CloudropStore over any SqlExecutor, for Postgres or SQLite. Every adapter
// (`cloudrop/adapters/sql`, Drizzle, Prisma) builds an executor and calls this; none writes SQL of its own.

import { configError } from "../../errors.ts";
import type { CloudropStore } from "../../server/store.ts";
import { defineStore } from "../define-store.ts";
import { erasureMethods } from "./erasure.ts";
import { isLockTimeout, onceMoreAfterConflict, type SqlExecutor } from "./executor.ts";
import { postgresWrites } from "./postgres.ts";
import { type SqlContext, type StoreMethods, singleStatementMethods } from "./reads.ts";
import { recordColumns } from "./records.ts";
import { sqliteWrites } from "./sqlite.ts";
import { checkSchema, quoteTables, type StoreTables, tableNames, upgradeNeeded } from "./tables.ts";
import { untrackedMethods } from "./untracked.ts";

export interface SqlStoreOptions {
  /**
   * The two tables' names, defaults `cloudrop_files` and `cloudrop_usage`, and on Postgres their schema; letters,
   * digits and `_`.
   */
  tables?: StoreTables;
  /**
   * Postgres only, with an executor that has `transaction()`. On: each completion's claim, `onComplete` and record
   * share one transaction, and the store gets `route` for routes whose `onComplete` receives it as `tx`; a completion
   * holds a connection and the row lock while `onComplete` runs. Off (the default): a completion holds its file with
   * a lease and no connection.
   */
  transaction?: boolean;
  /**
   * Who counts each owner's bytes. `"internal"` (the default): the store, in its usage table, which `quota`,
   * `api.usage` and `api.eraseOwner` rely on. `"external"`: your app, in its own tables. The store then never reads,
   * writes or locks the usage table, which need not exist: it keeps the file rows only, a `quota` is refused,
   * `api.usage` counts the owner's rows on every call and `api.eraseOwner` is refused.
   */
  usageTracking?: "internal" | "external";
}

const NEEDS_POSTGRES =
  "transaction: true needs Postgres. SQLite has one writer at a time, so a transaction held open while onComplete runs would stall every other upload; leave the option out and completions use a lease.";
const NEEDS_TRANSACTION =
  "transaction: true needs an executor with transaction(), such as pgExecutor or postgresJsExecutor. Add one to your executor, or leave the option out and completions use a lease.";

/** Postgres waits at most this long for a row lock inside a transaction; a claim that waits longer is `busy`. */
const LOCK_TIMEOUT = "2s";

type Target = SqlContext["executor"];
/** What a store is built over, whatever its files table holds: `upgraded` and `record` are added per call. */
type Base = Omit<SqlContext, "executor" | "upgraded" | "record">;

function methodsOver(context: SqlContext): StoreMethods {
  const writes = context.dialect === "postgres" ? postgresWrites(context) : sqliteWrites(context);
  const rest = context.tracked ? erasureMethods(context) : untrackedMethods(context, writes.reserve);
  return { ...singleStatementMethods(context), ...writes, ...rest };
}

/**
 * The methods over `target`, built once for each state of the files table: with 1.1's columns (`upgraded`) and
 * without them.
 */
function methodSets(base: Base, target: Target): (upgraded: boolean) => StoreMethods {
  const sets = new Map<boolean, StoreMethods>();
  return (upgraded) => {
    const built =
      sets.get(upgraded) ?? methodsOver({ ...base, executor: target, upgraded, record: recordColumns(upgraded) });
    sets.set(upgraded, built);
    return built;
  };
}

/** True for the two calls that write one of 1.1's columns: a reserve of a file with metadata of its own, and retryUntil. */
function needsUpgrade(method: string, args: readonly unknown[]): boolean {
  if (method === "retryUntil") return true;
  if (method !== "reserve") return false;
  const [{ files }] = args as Parameters<StoreMethods["reserve"]>;
  return files.some((file) => file.fileMetadata != null);
}

/** The methods of `setFor`, each deferred until `serving` has answered which set serves the call, and retried on conflict. */
function deferred(
  setFor: (upgraded: boolean) => StoreMethods,
  serving: (method: string, args: readonly unknown[]) => Promise<boolean>,
): StoreMethods {
  const checked: Record<string, (...args: never[]) => Promise<unknown>> = {};
  for (const name of Object.keys(setFor(true))) {
    checked[name] = async (...args) => {
      const methods = setFor(await serving(name, args));
      const method = methods[name as keyof StoreMethods] as (...args: never[]) => Promise<unknown>;
      return onceMoreAfterConflict(() => method(...args));
    };
  }
  // Every key of the set was copied with its own signature, only deferred.
  return checked as unknown as StoreMethods;
}

/**
 * A store over SQL tables. Each method is one atomic unit (one statement on Postgres, one batch on SQLite), but
 * Postgres's `revoke`, which ends each row a completion holds in a unit of its own once that row is free. The schema
 * is checked once, on the first call, and a missing table or column fails that call with `INVALID_CONFIG`. A files
 * table without the two columns 1.1 added is served as 1.0 served it; only a call that needs them is refused, with the
 * SQL that adds them. With `transaction: true` the store has `transaction` too, from the executor's: inside it a claim
 * waits at most 2 seconds for Postgres's row lock, so an overlapping `/complete` answers `busy` instead of waiting for
 * `onComplete` to finish; the app's own statements through `tx` keep the lock timeout their session had. A transaction
 * Postgres ends as a conflict runs once more, `onComplete` with it. Postgres must run at its default isolation,
 * READ COMMITTED: claims, quota and reconcile rely on its re-reading of a row they waited for.
 */
export function sqlStore<TTx = never>(executor: SqlExecutor<TTx>, options: SqlStoreOptions = {}): CloudropStore<TTx> {
  const { dialect } = executor;
  if (dialect !== "postgres" && dialect !== "sqlite") {
    throw configError(
      `The executor's dialect ${JSON.stringify(dialect)} is not supported. Use "postgres" or "sqlite".`,
    );
  }
  const { usageTracking = "internal" } = options;
  if (usageTracking !== "internal" && usageTracking !== "external") {
    throw configError(
      `usageTracking ${JSON.stringify(usageTracking)} is not supported. Use "internal", the default, or "external".`,
    );
  }
  const tracked = usageTracking === "internal";
  const names = tableNames(options.tables, dialect);
  const base: Base = { dialect, tables: quoteTables(names), tracked };
  // The 1.1 columns the files table lacks, read once: none after the upgrade (M14-D2).
  let schema: Promise<string[]> | undefined;
  const ready = () => {
    // A failed check is not kept, so a fixed schema (or a database back up) is picked up by the next call.
    schema ??= checkSchema(executor, names, tracked).catch((error: unknown) => {
      schema = undefined;
      throw error;
    });
    return schema;
  };
  /**
   * Whether the call runs on a files table with 1.1's columns. A call that needs them on a table read without them
   * reads the table again first, so a migration run since then is picked up without a restart, and is refused with
   * the upgrade's SQL when they are still missing.
   */
  const serving = async (method: string, args: readonly unknown[]): Promise<boolean> => {
    if ((await ready()).length === 0) return true;
    if (!needsUpgrade(method, args)) return false;
    schema = undefined;
    const absent = await ready();
    if (absent.length > 0) throw upgradeNeeded(dialect, names, absent);
    return true;
  };
  // The store's code travels on the store object, so a copy with spread, the transaction's below included, keeps it.
  // It says how it counts, so createCloudrop can refuse a quota no counter would hold (M14-D6).
  const store: CloudropStore<TTx> = defineStore({
    ...deferred(methodSets(base, executor), serving),
    usageTracking,
  });
  if (!options.transaction) return store;
  if (dialect !== "postgres") throw configError(NEEDS_POSTGRES);
  if (!executor.transaction) throw configError(NEEDS_TRANSACTION);
  const transaction = executor.transaction.bind(executor);
  return {
    ...store,
    async transaction<T>(run: (tx: TTx, store: StoreMethods) => Promise<T>): Promise<T> {
      const absent = await ready();
      const upgraded = absent.length === 0;
      // Inside the transaction nothing reads the schema again: that read would need a second connection while this
      // one is held. A call that needs a missing column is refused, and the next call outside checks again.
      const refuseUpgrade = (): never => {
        schema = undefined;
        throw upgradeNeeded(dialect, names, absent);
      };
      // A transaction Postgres ended as a conflict rolled back whole, the writes `run` made through tx included, so it
      // runs once more from the start, as every other call of the store does (M11-R241).
      return onceMoreAfterConflict(async () => {
        let timedOut = false;
        let answer: { value: T } | undefined;
        try {
          return await transaction<T>(async (inner, tx) => {
            const raw = methodsOver({ ...base, executor: inner, upgraded, record: recordColumns(upgraded) });
            const methods: StoreMethods = upgraded
              ? raw
              : {
                  ...raw,
                  reserve: (input, now) =>
                    input.files.some((file) => file.fileMetadata != null) ? refuseUpgrade() : raw.reserve(input, now),
                  retryUntil: () => refuseUpgrade(),
                };
            // The cap covers the claim alone: onComplete's own statements through tx then run at whatever lock
            // timeout the session had, restored exactly (a session-level SET included, which DEFAULT would drop).
            // Another /complete holding the row lock past the cap makes the row busy, not broken. The CTE is
            // materialized so the saved value is read before set_config changes it. Transaction mode is Postgres
            // only (checked above). claimBatch needs no cap: it never waits for a row.
            const claim: StoreMethods["claim"] = async (...args) => {
              const [row] = await inner.query(
                `WITH before AS MATERIALIZED (SELECT current_setting('lock_timeout') AS saved)
                 SELECT saved, set_config('lock_timeout', '${LOCK_TIMEOUT}', true) FROM before`,
                [],
              );
              let outcome: Awaited<ReturnType<StoreMethods["claim"]>>;
              try {
                outcome = await methods.claim(...args);
              } catch (error) {
                if (!isLockTimeout(error)) throw error;
                timedOut = true;
                return { kind: "busy" };
              }
              await inner.query("SELECT set_config('lock_timeout', $1::text, true)", [String(row?.saved)]);
              return outcome;
            };
            const value = await run(tx, { ...methods, claim });
            answer = { value };
            return value;
          });
        } catch (error) {
          // postgres.js fails a transaction in which any statement failed, even the claim answered as busy above.
          // That transaction rolled back with nothing written, which is what node-postgres does silently, so run's
          // answer stands.
          if (timedOut && answer && isLockTimeout(error)) return answer.value;
          throw error;
        }
      });
    },
  };
}
