// createCloudropClient's options and how they are read: a wrong one throws INVALID_CONFIG when the client is created
// (S17, M3-U41, M3-U42, M3-U79, M8-L5), since it needs a code change, not a retry.

import { configError } from "../errors.ts";
import { isPlainObject } from "../input.ts";
import { MAX_BATCH_TOKENS } from "../protocol/types.ts";
import { type Account, encodeAccount } from "./account.ts";
import { isCount } from "./arguments.ts";
import type { BatchCompleteOptions } from "./confirm.ts";
import type { ClientFetch, ServerHeaders } from "./endpoints.ts";
import type { PoolSize } from "./pool.ts";
import type { FileSourceStore } from "./sources.ts";

/** What `persist` takes besides true and false. */
export interface PersistOptions {
  /** Keeps unfinished uploads in the browser's IndexedDB. Default true. */
  enabled?: boolean;
  /**
   * Also keeps uploads sent in one PUT, so a reload can send them again without a new /upload. Default false: only
   * multipart uploads are kept.
   */
  includeSingle?: boolean;
  /**
   * Keeps each kept upload's file too, so that `resume(upload)` needs no file from the user: `indexedDbBlobStore()`
   * from `cloudrop/persistence`, or your own. A source store that fails never fails an upload. It needs a `namespace`,
   * or an `account` that is a string: without one the client is refused, since the browser's next user could resume
   * from files they never picked.
   */
  sources?: FileSourceStore;
}

export interface ClientOptions {
  /** Where the server's handler is mounted: a path on this page's origin or an absolute URL. Default "/api/cloudrop". */
  basePath?: string;
  /**
   * Headers for the requests to the upload server (/upload, /sign, /complete and /abort), never for bucket PUTs: an
   * object, or a function, possibly async, called before each request, such as one that returns a fresh bearer token.
   */
  headers?: ServerHeaders;
  /**
   * The signed-in user this page shows, as the route's `owner` returns it (at most 255 characters; "" for nobody), sent
   * with /upload only. On a route with a store and `owner`, the server refuses an upload whose session names someone
   * else, as after a sign-in in another tab, with ACCOUNT_CHANGED. A function, possibly async, is called before each
   * /upload; null or undefined from it sends nothing, and the upload is checked as without the option.
   */
  account?: Account;
  /** Replaces the global fetch, for tests and runtimes that bring their own. Bucket PUTs then go through it too. */
  fetch?: ClientFetch;
  /**
   * Whether the browser sends its cookies with the requests to the upload server: "include" (the default), which a
   * cookie session on another origin needs, "same-origin" or "omit", for an app that signs in with `headers` alone.
   * Bucket PUTs never send any.
   */
  credentials?: RequestCredentials;
  /**
   * How many bucket PUTs this client sends at once, across all its uploads: 1 to 32, or "auto" (the default), which
   * starts at 4, adds one while the bytes sent keep rising, up to 12 (past 8 only on a fast link), and halves on a
   * network error or a busy bucket. `{ start, max }`, each 1 to 32, sizes itself the same way between your own bounds.
   */
  concurrency?: number | "auto" | { start?: number; max?: number };
  /** Which PUTs go first when they wait for a connection: "added" (the default) or "smallest-first" by file size. */
  order?: "added" | "smallest-first";
  /**
   * Keeps each unfinished multipart upload in the browser's IndexedDB, with its upload token, until the file ends, so
   * that it can resume after a reload. Default true; false keeps nothing on disk. An object also keeps single PUTs
   * (`includeSingle`) or the files themselves (`sources`).
   */
  persist?: boolean | PersistOptions;
  /**
   * Confirms finished files in batches, through one /complete-batch call for several files of a route, instead of one
   * /complete each. Default false. A server older than 1.1 has no such endpoint: the client then goes back to
   * /complete by itself.
   */
  batchComplete?: boolean | BatchCompleteOptions;
  /**
   * Keeps one signed-in user's unfinished uploads apart from another's in the same browser: pass the user's id. At most
   * 256 characters. Default: `account` when it is a string, otherwise "", which a client with `persist.sources` is
   * refused for.
   */
  namespace?: string;
}

/** A path such as /api/cloudrop, or an absolute http(s) URL ending in one; no trailing slash, query or fragment (S17). */
const BASE_PATH = /^(?:https?:\/\/[^/?#\s]+)?(?:\/[^/?#\s]+)+$/;

/** Undefined, a function, or an object `new Headers()` takes: a static header a browser refuses fails here, not later. */
function isHeaders(headers: unknown): boolean {
  if (headers === undefined || typeof headers === "function") return true;
  // An object only: Headers would read a string as a list of pairs and fail with less to say.
  if (typeof headers !== "object" || headers === null) return false;
  try {
    new Headers(headers as HeadersInit);
    return true;
  } catch {
    return false;
  }
}

type Connection = Required<Pick<ClientOptions, "basePath" | "credentials">> &
  Pick<ClientOptions, "headers" | "account" | "fetch">;

/** Where and how the client reaches the upload server. */
function readConnection({
  basePath = "/api/cloudrop",
  headers,
  account,
  fetch,
  credentials = "include",
}: ClientOptions): Connection {
  if (typeof basePath !== "string" || !BASE_PATH.test(basePath)) {
    throw configError(
      'basePath must be where the cloudrop handler is mounted, such as "/api/cloudrop" or "https://api.example.com/api/cloudrop": no trailing slash, query or fragment.',
    );
  }
  if (!isHeaders(headers)) {
    throw configError(
      'headers must be the headers for the upload server, such as { authorization: "Bearer …" }, or a function that returns them.',
    );
  }
  if (account !== undefined && typeof account !== "function" && encodeAccount(account) === null) {
    throw configError(
      "account must be the signed-in user's id as the route's owner returns it, at most 255 characters, or a function that returns it.",
    );
  }
  if (fetch !== undefined && typeof fetch !== "function") throw configError("The fetch option must be a function.");
  if (typeof (fetch ?? globalThis.fetch) !== "function") {
    throw configError("No fetch is available here. Pass createCloudropClient({ fetch }).");
  }
  if (credentials !== "include" && credentials !== "same-origin" && credentials !== "omit") {
    throw configError('credentials must be "include", "same-origin" or "omit".');
  }
  return { basePath, headers, account, fetch, credentials };
}

const isCountOrAbsent = (value: unknown, most: number) => value === undefined || isCount(value, most);

function readConcurrency(concurrency: unknown): PoolSize {
  const bounds = isPlainObject(concurrency) ? concurrency : null;
  const fits = bounds
    ? isCountOrAbsent(bounds.start, 32) &&
      isCountOrAbsent(bounds.max, 32) &&
      !((bounds.start as number) > (bounds.max as number))
    : concurrency === "auto" || isCount(concurrency, 32);
  if (!fits) {
    throw configError(
      'concurrency must be "auto", a whole number from 1 to 32, or { start, max } with whole numbers from 1 to 32 and start no larger than max.',
    );
  }
  return concurrency as PoolSize;
}

/** What the client keeps in the browser: `persist` as an object, whatever form it was given in. */
function readPersist(persist: unknown): Required<Omit<PersistOptions, "sources">> & Pick<PersistOptions, "sources"> {
  const given = typeof persist === "boolean" ? { enabled: persist } : persist;
  if (isPlainObject(given)) {
    const { enabled = true, includeSingle = false, sources } = given as PersistOptions;
    const isStore =
      sources === undefined ||
      ["put", "get", "remove", "clear"].every((method) => typeof Object(sources)[method] === "function");
    if (typeof enabled === "boolean" && typeof includeSingle === "boolean" && isStore) {
      return { enabled, includeSingle, sources };
    }
  }
  throw configError(
    "persist must be true, false, or { enabled, includeSingle, sources } with two booleans and a source store that has put, get, remove and clear.",
  );
}

/** The longest a finished file may wait for its batch. */
const MAX_FLUSH_DELAY_MS = 60_000;

/** Batched completion's settings with their defaults, or null when it is off. */
function readBatch(batchComplete: unknown): Required<BatchCompleteOptions> | null {
  if (batchComplete === false) return null;
  const given = batchComplete === true ? {} : batchComplete;
  if (isPlainObject(given)) {
    const { maxBatchSize = 32, flushDelayMs = 1500 } = given;
    const { firstFlushSize = maxBatchSize, firstFlushDelayMs = flushDelayMs } = given;
    // A longer wait serves no page, and past 24.8 days setTimeout would end it at once.
    const isDelay = (value: unknown): value is number =>
      Number.isFinite(value) && (value as number) >= 0 && (value as number) <= MAX_FLUSH_DELAY_MS;
    if (
      isCount(maxBatchSize, MAX_BATCH_TOKENS) &&
      isCount(firstFlushSize, MAX_BATCH_TOKENS) &&
      isDelay(flushDelayMs) &&
      isDelay(firstFlushDelayMs)
    ) {
      return { maxBatchSize, flushDelayMs, firstFlushSize, firstFlushDelayMs };
    }
  }
  throw configError(
    "batchComplete must be true, false, or { maxBatchSize, flushDelayMs, firstFlushSize, firstFlushDelayMs }: sizes from 1 to 100 and delays from 0 to 60,000 milliseconds.",
  );
}

/** The options with their defaults; a wrong one throws its configuration error. */
export function readOptions(options: ClientOptions | null): Connection & {
  concurrency: PoolSize;
  order: "added" | "smallest-first";
  persist: ReturnType<typeof readPersist>;
  batchComplete: ReturnType<typeof readBatch>;
  namespace: string;
} {
  // null counts as no options, as createCloudrop reads its own (readConfig in server/config.ts).
  const given = options ?? {};
  // A signed-in user's id given as account keeps their records apart without saying it twice (M12-A4). A function's
  // value is known only at /upload, after records were listed, so it keeps the shared default.
  const { concurrency = "auto", order = "added", persist = true, batchComplete = false, account } = given;
  const { namespace = typeof account === "string" ? account : "" } = given;
  const connection = readConnection(given);
  if (order !== "added" && order !== "smallest-first") {
    throw configError('order must be "added" or "smallest-first".');
  }
  if (typeof namespace !== "string" || namespace.length > 256) {
    throw configError("namespace must be a string of at most 256 characters, such as the signed-in user's id.");
  }
  const kept = readPersist(persist);
  // Kept files under the namespace every client shares by default could be resumed by the browser's next user, who
  // never picked them: a client that keeps files says whose they are (M14-C13).
  if (kept.enabled && kept.sources && given.namespace === undefined && typeof account !== "string") {
    throw configError(
      "persist.sources keeps the files of unfinished uploads in this browser, so the client must say whose they are: pass the signed-in user's id as namespace.",
    );
  }
  return {
    ...connection,
    concurrency: readConcurrency(concurrency),
    order,
    persist: kept,
    batchComplete: readBatch(batchComplete),
    namespace,
  };
}
