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
  /** Drops what is kept for upload `id`: it finished, was cancelled or discarded, or expired. */
  remove(id: string, context: { namespace: string }): Promise<void>;
  /** Drops everything kept for `namespace`, or for every namespace when it is null. */
  clear(namespace: string | null): Promise<void>;
}

/** The app's source store as the client uses it: in the client's namespace, in order, and never rejecting. */
export interface Sources {
  /** False without a source store: then nothing below does anything. */
  readonly enabled: boolean;
  /** Keeps the file once `saved` resolves with the upload's route and metadata; a rejection keeps nothing. */
  put(id: string, file: File, saved: Promise<{ route: string; metadata: unknown }>): void;
  /** The upload's file, or null when there is none or the store failed. */
  get(id: string): Promise<File | null>;
  /** `namespace`: the record's own when it is another client's (an expired record of any namespace is dropped). */
  remove(id: string, namespace?: string): void;
  /** Everything of the client's namespace, or of every namespace with `all`. Resolves once it ran. */
  clear(all?: boolean): Promise<void>;
}

export function createSources(store: FileSourceStore | undefined, namespace: string): Sources {
  // One after the other, as records are written (M3-U71): a remove made after a put runs after it, also while the
  // put still waits for its record, so a file that ends at once leaves nothing behind.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(work: (store: FileSourceStore) => Promise<T>): Promise<T | null> => {
    // A store that throws, rejects or never had the upload: the page goes on without the file (quota, private mode).
    const done = queue.then(() => (store ? work(store) : null)).catch(() => null);
    queue = done;
    return done;
  };
  return {
    enabled: store !== undefined,
    put: (id, file, saved) =>
      void enqueue(async (store) => {
        const { route, metadata } = await saved;
        await store.put(id, file, { namespace, route, metadata });
      }),
    get: (id) =>
      enqueue(async (store) => {
        const file = await store.get(id, { namespace });
        return file instanceof File ? file : null;
      }),
    remove: (id, of = namespace) => void enqueue((store) => store.remove(id, { namespace: of })),
    clear: async (all) => void (await enqueue((store) => store.clear(all ? null : namespace))),
  };
}
