// The browser's store of unfinished uploads, so that one can resume after a reload (resume spec §3.1, §3.2;
// rulings M3-U70 to M3-U72). An upload only queues writes here: it never waits for the store or fails on it. Reads
// report a failure as BROWSER_STORAGE_ERROR, never with the browser's own text.

import { fail, ok, type Result } from "../errors.ts";
import { isPartPlan } from "./answers.ts";
import { storageUnavailable } from "./failures.ts";

/**
 * One upload as IndexedDB keeps it: never a presigned URL, an ETag or a part list (spec §3.1). The fields 1.1 added
 * are optional, so a record of 1.0 reads as it always did (M14-C14).
 */
export interface UploadRecord {
  id: string;
  namespace: string;
  route: string;
  /** As sent to /upload. */
  metadata: unknown;
  /** The file's own metadata as sent to /upload; absent without (M14-C3). */
  fileMetadata?: unknown;
  /**
   * "single" for an upload sent in one PUT, which has no plan: `partSize` and `partCount` are 0. Absent for a
   * multipart upload, as in every record of 1.0. A 1.0 client reads a plan of 0 parts as a record it cannot use and
   * deletes it, as it deletes any record of another shape, so it never sends a single PUT as parts (M14-C14).
   */
  kind?: "single";
  name: string;
  size: number;
  type: string;
  lastModified: number;
  fingerprint: string;
  token: string;
  key: string;
  partSize: number;
  partCount: number;
  expiresAt: string;
  /** Milliseconds since the epoch, for newest first. */
  savedAt: number;
}

export interface Records {
  /**
   * False when persistence is off or the runtime has no indexedDB or no Web Locks: then nothing is read or written
   * (spec §3.7, M3-U88).
   */
  readonly enabled: boolean;
  /**
   * Queued in its place when called, also when the record is still being made (its fingerprint is read from the file):
   * a remove called after it runs after it. Never rejects; a failure, or a record that could not be made (a rejection),
   * is dropped: an upload never waits for or fails on the store.
   */
  save(record: UploadRecord | Promise<UploadRecord>): void;
  /** Resolves once the delete has run (a failure resolves BROWSER_STORAGE_ERROR); most callers ignore it. */
  remove(id: string): Promise<Result<unknown>>;
  /** The namespace's unexpired records, newest first (`savedAt` descending); expired ones are removed. */
  list(namespace: string): Promise<Result<UploadRecord[]>>;
  /** Deletes the namespace's records, or every record when `namespace` is null; resolves the count. */
  clear(namespace: string | null): Promise<Result<number>>;
}

/** Whether `record` is of an upload sent in parts: every record but a single PUT's. */
export const isMultipart = (record: Pick<UploadRecord, "kind">): boolean => record.kind !== "single";

const STORE = "uploads";

/** A record with less time left than this counts as expired, so a listed upload has time to start (M3-U72, §3.6). */
const EXPIRY_MARGIN_MS = 60_000;

/**
 * True when a record that expires at `expiresAt` counts as expired at `now`: less than the margin is left. NaN, from an
 * expiresAt that is not a date, compares false, so such a record counts as expired.
 */
export const expiresSoon = (expiresAt: string, now: number): boolean =>
  !(Date.parse(expiresAt) - now >= EXPIRY_MARGIN_MS);

const noRecords: Records = {
  enabled: false,
  save: () => undefined,
  remove: async () => ok(undefined),
  list: async () => ok([]),
  clear: async () => ok(0),
};

/** Database `cloudrop`, version 1, store `uploads` keyed by `id`, no index (M3-U70). */
function open(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open("cloudrop", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "id" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * The type of each field of a record, checked on every record read: the database is shared with every script and
 * library version of the origin (M3-U80).
 */
const SHAPE = {
  id: "string",
  namespace: "string",
  route: "string",
  name: "string",
  size: "number",
  type: "string",
  lastModified: "number",
  fingerprint: "string",
  token: "string",
  key: "string",
  partSize: "number",
  partCount: "number",
  expiresAt: "string",
  savedAt: "number",
};

const isRecord = (value: unknown): value is UploadRecord =>
  typeof value === "object" &&
  value !== null &&
  Object.entries(SHAPE).every(([field, type]) => typeof (value as Record<string, unknown>)[field] === type);

type Work<T> = (store: IDBObjectStore, settle: (value: T) => void) => void;

/** Runs `work` in one transaction; resolves with the value it settled once the transaction commits. */
function transact<T>(database: IDBDatabase, work: Work<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE, "readwrite");
    let value: T;
    transaction.oncomplete = () => resolve(value);
    // A failed request aborts its transaction, and so does a failed commit (a full disk).
    transaction.onabort = () => reject(transaction.error);
    work(transaction.objectStore(STORE), (settled) => {
      value = settled;
    });
  });
}

const onResult = <T>(request: IDBRequest<T>, use: (result: T) => void): void => {
  request.onsuccess = () => use(request.result);
};

/**
 * A store over globalThis.indexedDB; a no-op one (lists [], counts 0) when `enabled` is false or the runtime has no
 * indexedDB or no navigator.locks, looked for once, now (M3-U89). Without Web Locks another holder could complete an
 * upload that this page's /abort then deletes, so nothing is kept (M3-U88).
 */
export function createRecords(
  enabled: boolean,
  now: () => number = () => Date.now(),
  /** Hears of each record deleted because it expired or cannot be used: its file is kept no longer (M14-C13). */
  dropped: (id: string, namespace?: string) => void = () => {},
): Records {
  const factory: IDBFactory | undefined = enabled && globalThis.navigator?.locks ? globalThis.indexedDB : undefined;
  if (factory == null) return noRecords;

  // Opened on the first operation and kept. A failed open, or a connection the browser closed (site data cleared, a
  // newer schema in another tab), is opened again by the next operation, so one bad moment does not end resuming for
  // the page's life (M3-U71).
  let database: Promise<IDBDatabase> | undefined;
  const connect = (): Promise<IDBDatabase> => {
    const drop = () => {
      if (database === opening) database = undefined;
    };
    const opening = open(factory).then((connection) => {
      connection.onclose = drop;
      connection.onversionchange = () => {
        connection.close();
        drop();
      };
      return connection;
    });
    opening.catch(drop);
    return opening;
  };
  // Every operation runs after the one made before it, so a remove made after a save never runs first (M3-U71).
  let queue: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(work: Work<T> | Promise<Work<T>>): Promise<Result<T>> => {
    const done = queue.then(async () => {
      const ready = await work;
      database ??= connect();
      try {
        return ok(await transact(await database, ready));
      } catch (error) {
        // Safari/WebKit silently closes cached IDB connections when backgrounded: reopen and retry once before failing.
        if (!(error instanceof DOMException && error.name === "InvalidStateError")) throw error;
        database = connect();
        return ok(await transact(await database, ready));
      }
    });
    const result = done.catch(() => fail(storageUnavailable()));
    queue = result;
    return result;
  };

  /**
   * Whether `value`, stored under `id`, is a record this client can use. One that expired, has another shape, or a
   * plan a live ticket would be refused for (isPartPlan: audit M2, final review M1, M11-R85), is deleted.
   */
  const usable = (store: IDBObjectStore, id: IDBValidKey, value: unknown): value is UploadRecord => {
    if (
      isRecord(value) &&
      (isMultipart(value) ? isPartPlan(value.size, value.partSize, value.partCount) : value.partCount === 0) &&
      !expiresSoon(value.expiresAt, now())
    ) {
      return true;
    }
    if (value !== undefined) {
      store.delete(id);
      const { namespace } = value as { namespace?: unknown };
      dropped(String(id), typeof namespace === "string" ? namespace : undefined);
    }
    return false;
  };

  // Expired records of any namespace are dropped too, since their tokens no longer work (spec §3.2): what earlier
  // pages left by this client's first save, the rest by each list(). Not by every save: that read every record.
  let swept = false;
  return {
    enabled: true,
    save(pending) {
      const work = Promise.resolve(pending).then((record) => (store: IDBObjectStore) => {
        store.put(record);
        if (swept) return;
        onResult(store.getAll(), (all: UploadRecord[]) => {
          swept = true;
          for (const stale of all) usable(store, stale.id, stale);
        });
      });
      // Handled at once: a record that fails while earlier operations still run is no unhandled rejection.
      work.catch(() => undefined);
      void enqueue(work);
    },
    remove: (id) => enqueue((store) => store.delete(id)),
    list: (namespace) =>
      enqueue((store, settle) =>
        onResult(store.getAll(), (all: UploadRecord[]) => {
          const live = all.filter((record) => usable(store, record.id, record) && record.namespace === namespace);
          settle(live.sort((a, b) => b.savedAt - a.savedAt));
        }),
      ),
    clear: (namespace) =>
      enqueue((store, settle) =>
        onResult(store.getAll(), (all: UploadRecord[]) => {
          const doomed = namespace === null ? all : all.filter((record) => record.namespace === namespace);
          for (const record of doomed) store.delete(record.id);
          settle(doomed.length);
        }),
      ),
  };
}
