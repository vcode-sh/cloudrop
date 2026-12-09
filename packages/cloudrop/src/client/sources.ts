// The files of the uploads a page keeps (M14-C13): a store the app passes as `persist.sources` holds each kept
// upload's file, so that a reload can resume it without the user picking the file again. The client only queues work
// here, as with its records (records.ts): an upload never waits for the source store and never fails on it.

/**
 * Keeps the files of unfinished uploads, so that an upload can resume after a reload without the user picking its file
 * again: the files' bytes, or handles the browser can read again without asking. `indexedDbBlobStore()` from
 * `cloudrop/persistence` is one. Each method may reject: the client then goes on without the file, and the upload
 * itself never fails for it.
 */
export interface FileSourceStore {
  /** Keeps `file` for upload `id`. Called when the upload's record is saved. */
  put(id: string, file: File, context: { namespace: string; route: string; metadata?: unknown }): Promise<void>;
  /** The file kept for upload `id`, when it can be read without asking the user; otherwise null. */
  get(id: string, context: { namespace: string }): Promise<File | null>;
  /** Optional lightweight check for whether a file is kept for upload `id`, avoiding blob reads during `resumable()`. */
  has?(id: string, context: { namespace: string }): Promise<boolean>;
  /** Drops what is kept for upload `id`: it finished, was cancelled or discarded, or expired. */
  remove(id: string, context: { namespace: string }): Promise<void>;
  /** Drops everything kept for `namespace`, or for every namespace when it is null. */
  clear(namespace: string | null): Promise<void>;
}

/**
 * The app's source store as the client uses it: in the client's namespace, in order, never rejecting, and never
 * waiting for one call longer than its deadline.
 */
export interface Sources {
  /** False without a source store: then nothing below does anything. */
  readonly enabled: boolean;
  /**
   * Keeps the file once `saved` resolves with the upload's route and metadata; a rejection keeps nothing, and neither
   * does a remove() of the upload made before the store was called.
   */
  put(id: string, file: File, saved: Promise<{ route: string; metadata: unknown }>): void;
  /** The upload's file, or null when there is none or the store failed. */
  get(id: string): Promise<File | null>;
  /** Whether the store holds a file for `id`, using `store.has` when available to avoid reading blob bytes. */
  has(id: string): Promise<boolean>;
  /** `namespace`: the record's own when it is another client's (an expired record of any namespace is dropped). */
  remove(id: string, namespace?: string): void;
  /** Everything of the client's namespace, or of every namespace with `all`. Resolves once it ran. */
  clear(all?: boolean): Promise<void>;
}

/**
 * How long one call of the store may take before the calls queued behind it go on. As long as an /abort may take, which
 * close() waits for too: a `put` of a large file passes it only on a store that hangs.
 */
const STORE_DEADLINE_MS = 10_000;

const NO_SOURCES: Sources = {
  enabled: false,
  put() {},
  get: async () => null,
  has: async () => false,
  remove() {},
  clear: async () => {},
};

/** `store` for the client of `namespace`; `deadlineMs` replaces the deadline of each call of the store, for tests. */
export function createSources(
  store: FileSourceStore | undefined,
  namespace: string,
  deadlineMs: number = STORE_DEADLINE_MS,
): Sources {
  if (!store) return NO_SOURCES;
  // One after the other, as records are written (M3-U71): a remove made after a put runs after it, also while the
  // put still waits for its record, so a file that ends at once leaves nothing behind.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(work: (store: FileSourceStore) => Promise<T>): Promise<T | null> => {
    const done = queue.then(() => work(store)).catch(() => null);
    queue = done;
    return done;
  };
  /** What `call` resolves with, or null once the deadline passed, so a hung store never stalls sign-out (M14-C13). */
  const inTime = <T>(call: Promise<T>): Promise<T | null> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(null), deadlineMs);
      // Promise.resolve: a store written in plain JavaScript may answer without a promise.
      void Promise.resolve(call)
        .then(resolve, reject)
        .then(() => clearTimeout(timer));
    });
  // The uploads whose put still waits in the queue: for one that ends meanwhile nothing is written or removed.
  const waiting = new Set<string>();
  return {
    enabled: true,
    put(id, file, saved) {
      waiting.add(id);
      void enqueue(async (active) => {
        const record = await inTime(saved.catch(() => null));
        // The upload ended meanwhile, or no record of it was made: nothing is kept.
        if (!waiting.delete(id) || !record) return;
        await inTime(active.put(id, file, { namespace, route: record.route, metadata: record.metadata }));
      });
    },
    get: (id) =>
      enqueue(async (active) => {
        const file = await inTime(active.get(id, { namespace }));
        return file instanceof File ? file : null;
      }),
    has: async (id) =>
      (await enqueue(async (active) => {
        if (active.has) return Boolean(await inTime(active.has(id, { namespace })));
        return (await inTime(active.get(id, { namespace }))) instanceof File;
      })) === true,
    remove(id, of = namespace) {
      if (waiting.delete(id)) return;
      void enqueue((active) => inTime(active.remove(id, { namespace: of })));
    },
    clear: async (all) => void (await enqueue((active) => inTime(active.clear(all ? null : namespace)))),
  };
}
