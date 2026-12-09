// Contract: client/records.ts, the store of unfinished multipart uploads (resume spec §3.1, §3.2, §3.6, §3.7;
// rulings M3-U70 to M3-U72). One record per upload, kept per namespace; expired ones (less than 60 s left) are never
// returned and are deleted when seen; operations apply in the order they were made; uploads never hear of a store
// failure, while list and clear report it as BROWSER_STORAGE_ERROR; off or without IndexedDB nothing is read or written.
// Oracle: what the fake IndexedDB holds (`stored()`: structured clones keyed as the browser keys them), literal
// records and literal timestamps. The fake is the platform boundary; the store under test is the real module.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeIndexedDb, fakeIndexedDb } from "../testing/fake-indexeddb.ts";
import { fakeLocks } from "../testing/fake-locks.ts";
import { createRecords, type Records, type UploadRecord } from "./records.ts";

const NOW = Date.parse("2026-11-16T12:00:00.000Z");

const SAVED: UploadRecord = {
  id: "u-1",
  namespace: "user-1",
  route: "photos",
  metadata: { album: "Trip", tags: ["sea", "sun"], cover: null },
  name: "beach.jpg",
  size: 52_428_800,
  type: "image/jpeg",
  lastModified: 1_763_200_000_000,
  fingerprint: "5d41402abc4b2a76b9719d911017c592",
  token: "v1.eyJ1cGxvYWQiOiJ1LTEifQ.c2ln",
  key: "photos/2026/beach.jpg",
  partSize: 10_485_760,
  partCount: 5,
  expiresAt: "2026-11-17T12:00:00.000Z",
  savedAt: NOW,
};

/** SAVED under another id, namespace, save time or expiry. */
const recordOf = (changes: Partial<UploadRecord>): UploadRecord => ({ ...SAVED, ...changes });

const BROWSER_STORAGE_ERROR = {
  code: "BROWSER_STORAGE_ERROR",
  message:
    "The browser's storage for unfinished uploads could not be read or written. Uploads still work; resuming after a reload may not.",
  retryable: false,
};

let fake: FakeIndexedDb;

beforeEach(() => {
  fake = fakeIndexedDb();
  vi.stubGlobal("indexedDB", fake.indexedDB);
  // The store needs Web Locks (M3-U88); a fake, so the rows never depend on the runtime having them.
  vi.stubGlobal("navigator", { locks: fakeLocks().locks });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const storeAt = (): Records => createRecords(true, () => NOW);

/**
 * Resolves once every operation queued before it has run (M3-U71): a clear of a namespace no record has, which, unlike
 * a list, deletes no expired record itself.
 */
const afterQueued = (records: Records) => records.clear("nobody");

describe("saving and reading", () => {
  it("keeps every field of a saved record, keyed by its id, and lists a copy of it", async () => {
    const records = storeAt();
    records.save(SAVED);
    const listed = await records.list("user-1");
    expect(listed).toEqual({ data: [SAVED], error: null });
    expect(listed.data?.[0]).not.toBe(SAVED);
    expect(fake.stored()).toEqual({ "u-1": SAVED });
  });
});

describe("order (M3-U71: operations apply in the order they were made)", () => {
  it("a remove made right after a save wins", async () => {
    const records = storeAt();
    records.save(SAVED);
    records.remove("u-1");
    await afterQueued(records);
    expect(fake.stored()).toEqual({});
  });

  it("a save made right after a remove of the same id stores the new record", async () => {
    const records = storeAt();
    records.save(recordOf({ savedAt: NOW - 1000 }));
    records.remove("u-1");
    records.save(SAVED);
    await afterQueued(records);
    expect(fake.stored()).toEqual({ "u-1": SAVED });
  });
});

describe("a record still being made (audit C1: the save holds its place in the queue)", () => {
  it("a remove made right after it wins, though the record is ready only later", async () => {
    const records = storeAt();
    const record = Promise.withResolvers<UploadRecord>();
    records.save(record.promise);
    records.remove("u-1");
    record.resolve(SAVED);
    await afterQueued(records);
    expect(fake.stored()).toEqual({});
  });

  it("is dropped when it cannot be made (a file the browser can no longer read), and the store keeps working", async () => {
    const records = storeAt();
    const first = Promise.withResolvers<UploadRecord>();
    const second = Promise.withResolvers<UploadRecord>();
    records.save(first.promise);
    records.save(second.promise);
    second.reject(new DOMException("The file could not be read.", "NotReadableError"));
    // A task passes while the first save still waits, as a browser's store answers in tasks: Vitest fails the run on a
    // rejection nobody handled by then.
    await new Promise((resolve) => setImmediate(resolve));
    first.resolve(recordOf({ id: "u-0" }));
    records.save(SAVED);
    expect((await records.list("user-1")).data?.map(({ id }) => id)).toEqual(["u-0", "u-1"]);
  });
});

describe("expired records (spec §3.2: their tokens no longer work)", () => {
  it("are deleted, of every namespace, by a client's first save, which tells whose kept files go", async () => {
    // What an earlier page left: saved while it had over a minute to live.
    const earlier = createRecords(true, () => NOW - 86_400_000);
    earlier.save(recordOf({ id: "old", namespace: "user-2", expiresAt: "2026-11-16T12:00:59.999Z" }));
    await afterQueued(earlier);
    const dropped: unknown[] = [];
    const records = createRecords(
      true,
      () => NOW,
      (id, namespace) => dropped.push([id, namespace]),
    );
    records.save(SAVED);
    await afterQueued(records);

    expect({ stored: Object.keys(fake.stored()), dropped }).toEqual({ stored: ["u-1"], dropped: [["old", "user-2"]] });
  });

  it("are never listed, and are deleted by that list(), also when they expired after the client's first save", async () => {
    let now = NOW;
    const records = createRecords(true, () => now);
    records.save(recordOf({ id: "soon", expiresAt: "2026-11-16T13:00:00.000Z" }));
    records.save(SAVED);
    // 59 minutes and 1 second later, "soon" has under a minute left.
    now = NOW + 3_541_000;
    const listed = await records.list("user-1");

    expect({ listed: listed.data?.map(({ id }) => id), stored: Object.keys(fake.stored()) }).toEqual({
      listed: ["u-1"],
      stored: ["u-1"],
    });
  });
});

describe("records of another shape (audit M2: another library version or script of the origin)", () => {
  /** Writes `value` into M3-U70's store as another script on the origin would. */
  const putRaw = (value: unknown) =>
    new Promise<void>((resolve) => {
      const request = fake.indexedDB.open("cloudrop", 1) as IDBOpenDBRequest;
      request.onupgradeneeded = () => request.result.createObjectStore("uploads", { keyPath: "id" });
      request.onsuccess = () => {
        const transaction = request.result.transaction("uploads", "readwrite");
        transaction.objectStore("uploads").put(value);
        transaction.oncomplete = () => resolve();
      };
    });

  it.each([
    { name: "a size that is a string", value: { ...SAVED, id: "u-2", size: "52428800" } },
    // Math.ceil(size / 0) is Infinity, so the count matches, and resume() would never end its loop (final review M1).
    { name: "a part size of 0 and Infinity parts", value: { ...SAVED, id: "u-2", partSize: 0, partCount: Infinity } },
    // 10,000 parts of 5 MiB and 1 byte more: one part over the limit of S3 and R2.
    {
      name: "10,001 parts",
      value: { ...SAVED, id: "u-2", size: 52_428_800_001, partSize: 5_242_880, partCount: 10_001 },
    },
  ])("are never listed and are deleted when seen: $name", async ({ value }) => {
    await putRaw(SAVED);
    await putRaw(value);
    expect(await storeAt().list("user-1")).toEqual({ data: [SAVED], error: null });
    expect(Object.keys(fake.stored())).toEqual(["u-1"]);
  });

  it("keeps a record of exactly 10,000 parts", async () => {
    const largest = { ...SAVED, size: 52_428_800_000, partSize: 5_242_880, partCount: 10_000 };
    await putRaw(largest);
    expect(await storeAt().list("user-1")).toEqual({ data: [largest], error: null });
  });
});

describe("store failures", () => {
  it("a failed read resolves BROWSER_STORAGE_ERROR without the browser's text, and the next read works", async () => {
    const records = storeAt();
    records.save(SAVED);
    await afterQueued(records);
    fake.failNext("UnknownError");
    const failed = await records.list("user-1");
    // The whole message is cloudrop's own sentence.
    expect(failed).toMatchObject({ data: null, error: BROWSER_STORAGE_ERROR });
    expect(await records.list("user-1")).toEqual({ data: [SAVED], error: null });
  });

  it("reopens transparently when Safari/WebKit silently closes the cached IDB connection", async () => {
    const records = storeAt();
    records.save(SAVED);
    await afterQueued(records);
    fake.closeConnections(false);
    expect(await records.list("user-1")).toEqual({ data: [SAVED], error: null });
  });
});
