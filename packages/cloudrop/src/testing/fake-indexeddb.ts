// A fake of the IndexedDB subset client/records.ts uses, for its unit tests: `indexedDB.open` with an upgrade on first
// open, readonly and readwrite transactions on object stores with string keys, and `put`, `get`, `getAll` and `delete`.
// As in a browser, events fire later (in microtasks), values are structured-cloned when written and when read,
// `getAll` returns values in key order, and a transaction completes after its last request or aborts after a failed
// one, rolling back its writes. Version changes, indexes, cursors and the requests left pending by an abort are not
// modelled. `settled()` waits for the database to go quiet. It is never shipped.

export interface FakeIndexedDb {
  /** For vi.stubGlobal("indexedDB", fake.indexedDB). */
  indexedDB: { open(name: string, version: number): unknown };
  /** The records stored in M3-U70's database `cloudrop`, store `uploads`, by key, as a structured clone keeps them. */
  stored(): Record<string, unknown>;
  /** Makes the next n requests (an open or any store request) fail with this DOMException name. */
  failNext(name: "QuotaExceededError" | "UnknownError" | "InvalidStateError", n?: number): void;
  /**
   * Closes every open connection as the browser does when site data is cleared: with `notify`, the connection's
   * `onclose` fires; without, it only stops working (its next transaction() throws InvalidStateError).
   */
  closeConnections(notify: boolean): void;
  /**
   * Resolves once no open, request or transaction is pending, checked after a macrotask (setTimeout 0, so a test that
   * fakes setTimeout cannot use it), when every microtask that could start another has run. Work the store has not
   * started yet, such as a record still waiting for its file's hash, is not seen.
   */
  settled(): Promise<void>;
}

type Handler = (() => void) | null;
type Rows = Map<string, unknown>;
interface Store {
  keyPath: string;
  rows: Rows;
}

class FakeRequest {
  result: unknown = undefined;
  error: DOMException | null = null;
  onsuccess: Handler = null;
  onerror: Handler = null;
  onupgradeneeded: Handler = null;
}

class FakeTransaction {
  oncomplete: Handler = null;
  onerror: Handler = null;
  onabort: Handler = null;
  error: DOMException | null = null;
  readonly #stores: ReadonlyMap<string, Store>;
  readonly #writable: boolean;
  readonly #nextFailure: () => DOMException | null;
  readonly #ended: () => void;
  readonly #before: Map<Store, Rows>;
  #pending = 0;
  #finished = false;

  constructor(
    stores: ReadonlyMap<string, Store>,
    mode: string,
    nextFailure: () => DOMException | null,
    ended: () => void,
  ) {
    this.#ended = ended;
    this.#stores = stores;
    this.#writable = mode === "readwrite";
    this.#nextFailure = nextFailure;
    this.#before = new Map([...stores.values()].map((store) => [store, new Map(store.rows)]));
    // A transaction that makes no request completes too.
    queueMicrotask(() => this.#completeIfIdle());
  }

  objectStore(name: string) {
    const store = this.#stores.get(name);
    if (!store) throw new DOMException(`No object store "${name}" in this transaction.`, "NotFoundError");
    const { keyPath, rows } = store;
    return {
      put: (value: unknown) => {
        // Cloned now, as a browser does: a later change to `value` is not stored, and an uncloneable value throws here.
        const copy = structuredClone(value) as Record<string, unknown>;
        return this.#request(true, () => {
          rows.set(String(copy[keyPath]), copy);
          return copy[keyPath];
        });
      },
      get: (key: string) => this.#request(false, () => structuredClone(rows.get(key))),
      count: (key?: string) => this.#request(false, () => (key === undefined ? rows.size : rows.has(key) ? 1 : 0)),
      getAll: () => this.#request(false, () => [...rows.keys()].sort().map((key) => structuredClone(rows.get(key)))),
      delete: (key: string) => this.#request(true, () => void rows.delete(key)),
      clear: () => this.#request(true, () => rows.clear()),
    };
  }

  #request(writes: boolean, run: () => unknown): FakeRequest {
    if (this.#finished) throw new DOMException("The transaction has finished.", "TransactionInactiveError");
    if (writes && !this.#writable) throw new DOMException("The transaction is read-only.", "ReadOnlyError");
    const request = new FakeRequest();
    this.#pending += 1;
    queueMicrotask(() => {
      this.#pending -= 1;
      if (this.#finished) return;
      const failure = this.#nextFailure();
      if (failure !== null) {
        request.error = failure;
        request.onerror?.();
        this.#abort(failure);
        return;
      }
      request.result = run();
      request.onsuccess?.();
      this.#completeIfIdle();
    });
    return request;
  }

  #completeIfIdle(): void {
    if (this.#pending > 0 || this.#finished) return;
    this.#finished = true;
    queueMicrotask(() => {
      this.oncomplete?.();
      this.#ended();
    });
  }

  #abort(error: DOMException): void {
    this.#finished = true;
    this.error = error;
    for (const [store, before] of this.#before) {
      store.rows.clear();
      for (const [key, value] of before) store.rows.set(key, value);
    }
    queueMicrotask(() => {
      this.onerror?.();
      this.onabort?.();
      this.#ended();
    });
  }
}

export function fakeIndexedDb(): FakeIndexedDb {
  const databases = new Map<string, Map<string, Store>>();
  const failures: string[] = [];
  const nextFailure = (): DOMException | null => {
    const name = failures.shift();
    return name === undefined ? null : new DOMException(`The fake database failed this request (${name}).`, name);
  };

  // Opens and transactions under way, for settled().
  let pending = 0;
  const ended = () => {
    pending -= 1;
  };
  const connections: ((notify: boolean) => void)[] = [];
  /** A connection to `stores`; `createObjectStore` works only while `upgrading()` holds, as in onupgradeneeded. */
  const connect = (stores: Map<string, Store>, upgrading: () => boolean) => {
    let closed = false;
    const connection = {
      onclose: null as (() => void) | null,
      onversionchange: null as (() => void) | null,
      objectStoreNames: { contains: (name: string) => stores.has(name) },
      createObjectStore(name: string, options: { keyPath: string }): void {
        if (!upgrading()) throw new DOMException("Not in an upgrade.", "InvalidStateError");
        stores.set(name, { keyPath: options.keyPath, rows: new Map() });
      },
      transaction(names: string | readonly string[], mode = "readonly"): FakeTransaction {
        if (closed) throw new DOMException("The database connection is closing.", "InvalidStateError");
        const list = typeof names === "string" ? [names] : names;
        const selected = new Map<string, Store>();
        for (const name of list) {
          const store = stores.get(name);
          if (store === undefined) throw new DOMException(`No object store "${name}".`, "NotFoundError");
          selected.set(name, store);
        }
        pending += 1;
        return new FakeTransaction(selected, mode, nextFailure, ended);
      },
      close(): void {
        closed = true;
      },
    };
    connections.push((notify) => {
      closed = true;
      if (notify) connection.onclose?.();
    });
    return connection;
  };

  const indexedDB = {
    open(name: string, _version: number): FakeRequest {
      const request = new FakeRequest();
      pending += 1;
      queueMicrotask(() => {
        const failure = nextFailure();
        if (failure !== null) {
          request.error = failure;
          request.onerror?.();
          ended();
          return;
        }
        let stores = databases.get(name);
        let upgrading = stores === undefined;
        stores ??= new Map();
        databases.set(name, stores);
        request.result = connect(stores, () => upgrading);
        if (upgrading) request.onupgradeneeded?.();
        upgrading = false;
        request.onsuccess?.();
        ended();
      });
      return request;
    },
  };

  return {
    indexedDB,
    stored: () => {
      const rows = databases.get("cloudrop")?.get("uploads")?.rows ?? new Map();
      return Object.fromEntries([...rows].map(([key, value]) => [key, structuredClone(value)]));
    },
    closeConnections(notify) {
      for (const close of connections.splice(0)) close(notify);
    },
    failNext(name, n = 1) {
      for (let i = 0; i < n; i += 1) failures.push(name);
    },
    async settled() {
      do await new Promise((resolve) => setTimeout(resolve, 0));
      while (pending > 0);
    },
  };
}
