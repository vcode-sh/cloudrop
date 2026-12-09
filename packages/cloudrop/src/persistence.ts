// The cloudrop/persistence entry (M14-C17): a source store that keeps the files of unfinished uploads in IndexedDB, so
// that a page reloaded on a phone resumes them without the user picking the files again. An entry of its own: the
// client never imports it, and an app that keeps no files ships none of it.
//
// Metadata (`meta`) and file bytes (`blobs`) live in separate object stores so `put()`, `has()`, and `clear()` never
// deserialize existing File blobs. One connection is reused and yields on `onversionchange` / `onclose`.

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
const META = "meta";
const BLOBS = "blobs";
const BOTH = [META, BLOBS] as const;

/** Lightweight index row (~70 B, no Blob), so eviction and namespace clearing never touch stored File bytes. */
interface Meta {
  key: string;
  namespace: string;
  size: number;
  order: number;
}

interface BlobRow {
  key: string;
  file: File;
}

/** A namespace and an id as one key: JSON keeps apart what a separator inside either would join. */
const keyOf = (namespace: string, id: string) => JSON.stringify([namespace, id]);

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

  let connection: Promise<IDBDatabase> | null = null;
  const drop = (owned: Promise<IDBDatabase>) => {
    if (connection === owned) connection = null;
  };
  const open = (): Promise<IDBDatabase> => {
    if (connection) return connection;
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      const request = globalThis.indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: "key" });
        if (!db.objectStoreNames.contains(BLOBS)) db.createObjectStore(BLOBS, { keyPath: "key" });
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onclose = () => drop(pending);
        db.onversionchange = () => {
          drop(pending);
          db.close();
        };
        resolve(db);
      };
      request.onerror = () => {
        drop(pending);
        reject(request.error);
      };
    });
    // Also clear on synchronous throws inside the executor (e.g. SecurityError from indexedDB.open).
    pending.catch(() => drop(pending));
    connection = pending;
    return pending;
  };

  /** Runs `work` in one transaction, reopening once if the browser silently closed the cached connection. */
  async function transact<T>(
    stores: string | readonly string[],
    mode: IDBTransactionMode,
    work: (tx: IDBTransaction, settle: (value: T) => void) => void,
    reopen = true,
  ): Promise<T> {
    const opened = open();
    const db = await opened;
    let tx: IDBTransaction;
    try {
      tx = db.transaction(stores as string | string[], mode);
    } catch (error) {
      if (reopen && error instanceof DOMException && error.name === "InvalidStateError") {
        drop(opened);
        return transact(stores, mode, work, false);
      }
      throw error;
    }
    return new Promise<T>((resolve, reject) => {
      let value: T;
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(tx.error);
      work(tx, (settled) => {
        value = settled;
      });
    });
  }

  /** Reads lightweight metadata rows only (never Blobs), oldest first. */
  const withMeta = (store: IDBObjectStore, use: (all: Meta[]) => void): void => {
    const request: IDBRequest<Meta[]> = store.getAll();
    request.onsuccess = () => use(request.result.sort((a, b) => a.order - b.order));
  };

  return {
    async put(id, file, { namespace }) {
      if (file.size > maxFileBytes || file.size > maxTotalBytes) return;
      await transact<void>(BOTH, "readwrite", (tx) => {
        const meta = tx.objectStore(META);
        const blobs = tx.objectStore(BLOBS);
        withMeta(meta, (all) => {
          const key = keyOf(namespace, id);
          // The file's own earlier copy is replaced, so it counts for nothing.
          const others = all.filter((kept) => kept.key !== key);
          let bytes = others.reduce((total, kept) => total + kept.size, 0);
          let count = others.length;
          for (const oldest of others) {
            if (bytes + file.size <= maxTotalBytes && count < maxFiles) break;
            meta.delete(oldest.key);
            blobs.delete(oldest.key);
            bytes -= oldest.size;
            count--;
          }
          meta.put({ key, namespace, size: file.size, order: (all.at(-1)?.order ?? 0) + 1 } satisfies Meta);
          blobs.put({ key, file } satisfies BlobRow);
        });
      });
    },
    get: (id, { namespace }) =>
      transact<File | null>(BLOBS, "readonly", (tx, settle) => {
        const request: IDBRequest<BlobRow | undefined> = tx.objectStore(BLOBS).get(keyOf(namespace, id));
        request.onsuccess = () => settle(request.result?.file ?? null);
      }),
    has: (id, { namespace }) =>
      transact<boolean>(META, "readonly", (tx, settle) => {
        const request: IDBRequest<number> = tx.objectStore(META).count(keyOf(namespace, id));
        request.onsuccess = () => settle(request.result > 0);
      }),
    remove: (id, { namespace }) =>
      transact<void>(BOTH, "readwrite", (tx) => {
        const key = keyOf(namespace, id);
        tx.objectStore(META).delete(key);
        tx.objectStore(BLOBS).delete(key);
      }),
    clear: (namespace) =>
      transact<void>(BOTH, "readwrite", (tx) => {
        const meta = tx.objectStore(META);
        const blobs = tx.objectStore(BLOBS);
        if (namespace === null) {
          meta.clear();
          blobs.clear();
          return;
        }
        withMeta(meta, (all) => {
          for (const kept of all) {
            if (kept.namespace !== namespace) continue;
            meta.delete(kept.key);
            blobs.delete(kept.key);
          }
        });
      }),
  };
}
