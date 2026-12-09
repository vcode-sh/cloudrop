// The cloudrop/persistence entry (M14-C17): a source store that keeps the files of unfinished uploads in IndexedDB, so
// that a page reloaded on a phone resumes them without the user picking the files again. An entry of its own: the
// client never imports it, and an app that keeps no files ships none of it.

import type { FileSourceStore } from "./client/sources.ts";
import { configError } from "./errors.ts";

export type { FileSourceStore } from "./client/sources.ts";

export interface BlobStoreOptions {
  /** The most bytes the store keeps, over every namespace. Default 268,435,456 (256 MiB). */
  maxTotalBytes?: number;
  /** A larger file is not kept: its upload resumes with the file picked again. Default: `maxTotalBytes`. */
  maxFileBytes?: number;
  /** The most files the store keeps, over every namespace. Default 500. */
  maxFiles?: number;
}

const DATABASE = "cloudrop-files";
const STORE = "files";

/** One kept file. `order` counts up with every file kept, so the oldest is the one with the lowest. */
interface Kept {
  key: string;
  namespace: string;
  file: File;
  size: number;
  order: number;
}

/** A namespace and an id as one key: JSON keeps apart what a separator inside either would join. */
const keyOf = (namespace: string, id: string) => JSON.stringify([namespace, id]);

const open = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    // Read when used, never when the store is created: an app creates it where it defines its client, also on a server.
    const request = globalThis.indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "key" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

/**
 * Runs `work` in one transaction on a connection of its own, and resolves with what it settled once the transaction
 * committed. Rejects when the browser has no IndexedDB, refuses it (private browsing) or is out of room.
 */
async function transact<T>(work: (store: IDBObjectStore, settle: (value: T) => void) => void): Promise<T> {
  const database = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(STORE, "readwrite");
      let value: T;
      transaction.oncomplete = () => resolve(value);
      // A failed request aborts its transaction, and so does a failed commit (a full disk).
      transaction.onabort = () => reject(transaction.error);
      work(transaction.objectStore(STORE), (settled) => {
        value = settled;
      });
    });
  } finally {
    database.close();
  }
}

/** Every kept file, oldest first, handed to `use` inside the transaction. */
const withAll = (store: IDBObjectStore, use: (all: Kept[]) => void): void => {
  const request: IDBRequest<Kept[]> = store.getAll();
  request.onsuccess = () => use(request.result.sort((a, b) => a.order - b.order));
};

/**
 * A source store for `persist.sources` that keeps each unfinished upload's file in the browser's IndexedDB, in a
 * database of its own (`cloudrop-files`), within the limits given. When a new file would pass a limit, the files kept
 * longest go first, whatever their namespace, until it fits; a file over `maxFileBytes` is not kept at all. An upload
 * whose file is gone still resumes, with the file picked again.
 */
export function indexedDbBlobStore(options: BlobStoreOptions = {}): FileSourceStore {
  const { maxTotalBytes = 256 * 1024 * 1024, maxFiles = 500 } = options;
  const { maxFileBytes = maxTotalBytes } = options;
  for (const [name, limit] of Object.entries({ maxTotalBytes, maxFileBytes, maxFiles })) {
    if (!(Number.isFinite(limit) && limit >= 1)) {
      throw configError(`${name} must be a number of 1 or more. Pass it to indexedDbBlobStore({ ${name} }).`);
    }
  }
  return {
    async put(id, file, { namespace }) {
      if (file.size > maxFileBytes || file.size > maxTotalBytes) return;
      await transact<void>((store) =>
        withAll(store, (all) => {
          const key = keyOf(namespace, id);
          // The file's own earlier copy is replaced, so it counts for nothing.
          const others = all.filter((kept) => kept.key !== key);
          let bytes = others.reduce((total, kept) => total + kept.size, 0);
          let count = others.length;
          for (const oldest of others) {
            if (bytes + file.size <= maxTotalBytes && count < maxFiles) break;
            store.delete(oldest.key);
            bytes -= oldest.size;
            count--;
          }
          store.put({ key, namespace, file, size: file.size, order: (all.at(-1)?.order ?? 0) + 1 } satisfies Kept);
        }),
      );
    },
    get: (id, { namespace }) =>
      transact<File | null>((store, settle) => {
        const request: IDBRequest<Kept | undefined> = store.get(keyOf(namespace, id));
        request.onsuccess = () => settle(request.result?.file ?? null);
      }),
    remove: (id, { namespace }) => transact<void>((store) => void store.delete(keyOf(namespace, id))),
    clear: (namespace) =>
      transact<void>((store) =>
        withAll(store, (all) => {
          for (const kept of all) if (namespace === null || kept.namespace === namespace) store.delete(kept.key);
        }),
      ),
  };
}
