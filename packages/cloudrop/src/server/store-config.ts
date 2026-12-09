// createCloudrop's store options (M5 spec §5.1), checked once at construction like every other option: a mistake
// throws INVALID_CONFIG naming the option and the fix.

import { configError, fail, ok, type Result } from "../errors.ts";
import type { RouteConfig } from "./config.ts";
import type { Awaitable } from "./route.ts";
import { isFunction } from "./route-config.ts";
import type { CloudropStore } from "./store.ts";
import { STORE_PATHS, type StorePaths } from "./store-paths.ts";
import { brandOf, storeOfRoute } from "./store-route.ts";

/** An owner's limit in bytes, or null for no limit. */
export type Quota = (owner: string) => Awaitable<number | null>;

/** `eraseOwner`'s settings. */
export interface EraseSettings {
  /**
   * Folders of the owner's that no row tracks, such as files your app wrote with `putObject`, emptied with
   * `deletePrefix` once the owner's rows are erased: `(owner) => ["exports/" + owner + "/"]`. Each must end in "/",
   * have the owner, as it is or URI-encoded, as one whole segment between slashes, and not start in the folder of a
   * route without its own `prefix`, which holds every owner's files; any other answers INVALID_CONFIG. When owner ids
   * can contain "/", use `encodeURIComponent(owner)`: "exports/acme/" also holds an owner "acme/alice"'s folder.
   */
  prefixes?: (owner: string) => readonly string[];
}

export interface StoreOptions {
  /**
   * A database store, such as `sqlStore(...)` from `cloudrop/adapters/sql`. With one, `/upload` writes a row per file
   * before anything is signed, `onComplete` runs once per file, `/abort` never deletes a completed file, and `api`
   * gains `file`, `files`, `allFiles`, `usage`, `revokeUploads`, `expireUpload`, `deleteFile`, `eraseOwner`,
   * `reopenOwner`, `reconcile` and `sweep`.
   */
  store?: CloudropStore<unknown>;
  /**
   * With a store: each owner's limit in bytes (null: no limit), asked once per `/upload` before its files are reserved.
   * A file over the limit is refused with QUOTA_EXCEEDED; a throw refuses the whole upload, retryably.
   */
  quota?: Quota;
  /**
   * With a store: how long a `/complete` may hold a file while `onComplete` runs before another request may take it
   * over. Make it longer than your slowest `onComplete`. Default 300000 (5 minutes), at most 2592000000 (30 days).
   */
  completionLeaseMs?: number;
  /** With a store: what `eraseOwner` empties beyond the owner's rows. */
  erase?: EraseSettings;
}

export interface StoreConfig {
  store: CloudropStore<unknown> | undefined;
  quota: Quota | undefined;
  completionLeaseMs: number;
  /** `erase.prefixes`, or none. */
  erasePrefixes: EraseSettings["prefixes"];
}

const DEFAULT_LEASE_MS = 300_000;
/**
 * 30 days, far beyond any completion. The claim and the sweep subtract the lease from the time, and the result must
 * stay a date every database stores.
 */
const MAX_LEASE_MS = 2_592_000_000;
const STORE_METHODS = [
  "reserve",
  "attach",
  "get",
  "claim",
  "release",
  "complete",
  "end",
  "revoke",
  "stale",
  "list",
  "cleaned",
  "usage",
  "reconcile",
  "owners",
  "markErasure",
  "erased",
  "reopen",
  "erasing",
] as const;

function readStoreObject(given: unknown): CloudropStore<unknown> | undefined {
  if (given === undefined) return undefined;
  const store = (typeof given === "object" && given !== null ? given : {}) as Record<string, unknown>;
  const missing = STORE_METHODS.find((method) => !isFunction(store[method]));
  if (missing) {
    throw configError(
      `store must be a CloudropStore, such as sqlStore(...) from cloudrop/adapters/sql. Its ${missing} method is missing.`,
    );
  }
  if (store.transaction !== undefined && !isFunction(store.transaction)) {
    throw configError("store.transaction must be a function, or left out for a store without transactions.");
  }
  return given as CloudropStore<unknown>;
}

/** A replacing route deletes by owner in the store's own write, so it needs both. */
function checkReplace(name: string, definition: RouteConfig["definition"], store: CloudropStore<unknown> | undefined) {
  if (!store) {
    throw configError(
      `Route "${name}": replace needs a database store, which deletes the previous file when the next one completes. Pass store to createCloudrop, or remove replace.`,
    );
  }
  if (!definition.owner) {
    throw configError(
      `Route "${name}": replace keeps one file per owner, so it needs owner. Add owner to the route, or remove replace.`,
    );
  }
}

/** What a route can ask for only with a store: its row is where each of them is kept or decided. */
const STORE_ONLY = [
  "owner",
  "afterComplete",
  "afterCompleteBatch",
  "onDelete",
  "confirmationRetryWindowMs",
  "deferMultipart",
] as const;

/** Route options that only a store can serve, and routes made by a store's own route(). */
function checkRoutes(routes: readonly RouteConfig[], store: CloudropStore<unknown> | undefined): void {
  for (const { name, definition, replace } of routes) {
    if (replace) checkReplace(name, definition, store);
    const needsStore = STORE_ONLY.find((option) => definition[option]);
    if (needsStore && !store) {
      throw configError(
        `Route "${name}": ${needsStore} needs a database store. Pass store to createCloudrop, or remove ${needsStore}.`,
      );
    }
    if (definition.confirmationRetryWindowMs !== undefined && !isFunction(store?.retryUntil)) {
      throw configError(
        `Route "${name}": confirmationRetryWindowMs needs a store that records the deadline, with a retryUntil method. The adapters' stores have it; add it to your store, or remove confirmationRetryWindowMs.`,
      );
    }
    const brand = storeOfRoute(definition);
    if (brand === undefined) continue;
    if (brand !== brandOf(store)) {
      throw configError(
        `Route "${name}" was made by another store's route(), so its onComplete expects that store's tx. Pass that store, or a copy of it made with spread ({ ...store }), to createCloudrop, or build the route with route().`,
      );
    }
    if (!store?.transaction) {
      throw configError(
        `Route "${name}" expects a tx in onComplete, but the store has no transaction. Build the store with transaction: true, or build the route with route().`,
      );
    }
  }
}

function readErase(given: unknown, store: CloudropStore<unknown> | undefined): EraseSettings["prefixes"] {
  if (given === undefined) return undefined;
  if (!store) {
    throw configError("erase needs a database store, which erases by the owner's rows. Pass store, or remove erase.");
  }
  if (store.usageTracking === "external") {
    throw configError(
      'erase needs the store\'s erase mark, and the store was built with usageTracking: "external", which keeps none. Remove erase from createCloudrop, or build the store without usageTracking.',
    );
  }
  const { prefixes } = (typeof given === "object" && given !== null ? given : { prefixes: null }) as EraseSettings;
  if (prefixes !== undefined && !isFunction(prefixes)) {
    throw configError(
      'erase.prefixes must be a function from an owner to their folders, such as (owner) => ["exports/" + owner + "/"].',
    );
  }
  return prefixes;
}

export function readStoreConfig(options: StoreOptions, routes: readonly RouteConfig[]): StoreConfig {
  const store = readStoreObject(options.store);
  const erasePrefixes = readErase(options.erase, store);
  const { quota, completionLeaseMs } = options;
  if (!store && quota !== undefined) {
    throw configError("quota needs a database store to count usage. Pass store to createCloudrop, or remove quota.");
  }
  if (!store && completionLeaseMs !== undefined) {
    throw configError(
      "completionLeaseMs needs a database store. Pass store to createCloudrop, or remove completionLeaseMs.",
    );
  }
  if (quota !== undefined && !isFunction(quota)) {
    throw configError("quota must be a function from an owner to their limit in bytes, or null for no limit.");
  }
  // The store's own reserve refuses a limit too; here the mistake is reported before any upload meets it (M14-D6).
  if (quota !== undefined && store?.usageTracking === "external") {
    throw configError(
      "quota needs the store's usage counters, and the store was built with usageTracking: \"external\", which keeps none. Remove quota from createCloudrop and enforce your limits in the route's admit and onComplete, or build the store without usageTracking.",
    );
  }
  const leaseMs = completionLeaseMs ?? DEFAULT_LEASE_MS;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > MAX_LEASE_MS) {
    throw configError(
      `completionLeaseMs must be a whole number of milliseconds from 1000 to ${MAX_LEASE_MS} (30 days), such as 300000.`,
    );
  }
  checkRoutes(routes, store);
  return { store, quota, completionLeaseMs: leaseMs, erasePrefixes };
}

/**
 * The code the server runs with a store, which the store object carries (M12-S1); undefined without a store. A store
 * without it, or with another copy's, is reported by every request and api call, as a missing environment setting is.
 */
export function readStorePaths(store: CloudropStore<unknown> | undefined): Result<StorePaths | undefined> {
  if (!store) return ok(undefined);
  const paths = (store as { [STORE_PATHS]?: Partial<StorePaths> })[STORE_PATHS];
  if (paths?.version === 2) return ok(paths as StorePaths);
  return fail(
    configError(
      paths === undefined
        ? 'The store carries none of the store code the server runs. If you wrote it yourself, wrap it with defineStore from "cloudrop/store"; if you wrapped an adapter\'s store, copy it with spread ({ ...store }), which keeps that code.'
        : "cloudrop is installed twice: the store's adapter comes from another copy. Install cloudrop once.",
    ),
  );
}

/** The routes whose uploads a quota cannot count, because they name no owner. */
export function unownedRoutes(config: StoreConfig & { routes: ReadonlyMap<string, RouteConfig> }): string[] {
  if (!config.quota) return [];
  return [...config.routes.values()].filter((route) => !route.definition.owner).map((route) => route.name);
}
