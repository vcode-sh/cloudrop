import { configError } from "../errors.ts";
import type { CloudropStore } from "../server/store.ts";
import { defineStore } from "./define-store.ts";

/**
 * What `defineMinimalStore` takes: the nine methods an upload's life needs, each as `CloudropStore` describes it, and
 * any of the others you choose to write.
 */
export type MinimalStore<TTx = never> = Pick<
  CloudropStore<TTx>,
  "reserve" | "attach" | "get" | "claim" | "release" | "complete" | "end" | "stale" | "cleaned"
> &
  Partial<CloudropStore<TTx>>;

/** The methods filled in when the store has none of its own. */
type Rest = Pick<
  CloudropStore<unknown>,
  "revoke" | "list" | "usage" | "reconcile" | "owners" | "markErasure" | "erased" | "reopen" | "erasing"
>;

/** A method only some `api` calls need: it throws, naming the call, instead of answering something untrue. */
const unsupported = (method: keyof Rest, needs: string) => async (): Promise<never> => {
  throw configError(
    `The store has no ${method} method, which ${needs}. defineMinimalStore fills in only what uploads and the sweep call: add ${method} to your store, as CloudropStore describes it.`,
  );
};

const noOwners = async (): Promise<{ owners: string[]; cursor: null }> => ({ owners: [], cursor: null });

// A store that keeps no counters and no erase marks answers what such a store holds: zeros, nothing to repair, nobody
// counted and nobody being erased. The sweep asks `erasing` on every run, so that one must answer.
const REST: Rest = {
  usage: async () => ({ reservedBytes: 0, activeBytes: 0, files: 0, erasure: null }),
  reconcile: async () => false,
  owners: noOwners,
  erasing: noOwners,
  erased: async () => false,
  reopen: async () => false,
  list: unsupported("list", "api.files, api.eraseOwner and a replace route with onDelete need"),
  revoke: unsupported("revoke", "api.revokeUploads and api.eraseOwner need"),
  markErasure: unsupported("markErasure", "api.eraseOwner needs"),
};

/**
 * `defineStore` for a store that keeps upload rows in your own table and nothing else: write the nine methods an
 * upload's life needs (`reserve`, `attach`, `get`, `claim`, `release`, `complete`, `end`, `stale`, `cleaned`) and this
 * fills in the other nine, unless the store has its own. Uploads, completions, `/abort`, `api.file`, `api.deleteFile`
 * and `api.sweep` then work. `usage` answers zeros, `reconcile` false, and `owners` and `erasing` an empty page;
 * `erased` and `reopen` answer false. `list`, `revoke` and `markErasure` throw `INVALID_CONFIG` naming the `api` call
 * that needs them (`api.files`, `api.revokeUploads`, `api.eraseOwner`), which the server logs.
 *
 * Such a store counts no bytes: its `reserve` must enforce the `limit` it is given, or throw when it is not null, so
 * a `quota` is never ignored silently. Returns the same object, as `defineStore` does.
 */
export function defineMinimalStore<TTx = never>(store: MinimalStore<TTx>): CloudropStore<TTx> {
  if (typeof store !== "object" || store === null) {
    throw configError(
      "defineMinimalStore takes the store object, with at least reserve, attach, get, claim, release, complete, end, stale and cleaned.",
    );
  }
  const methods = store as Partial<Record<keyof Rest, unknown>>;
  const missing = Object.fromEntries(
    (Object.keys(REST) as (keyof Rest)[])
      .filter((name) => typeof methods[name] !== "function")
      .map((name) => [name, REST[name]]),
  );
  // defineStore refuses a frozen store with its own message, before anything is assigned here.
  return Object.assign(defineStore(store as CloudropStore<TTx>), missing);
}
