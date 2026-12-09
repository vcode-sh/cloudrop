// Contract: M14-C17 through indexedDbBlobStore itself on the fake IndexedDB: it keeps one file per upload and
// namespace, drops the files kept longest when a new one would pass maxFiles or maxTotalBytes, never keeps a file over
// maxFileBytes, and clears one namespace or all.
// Oracle: which files each rule leaves, worked by hand from sizes of 4, 6 and 8 bytes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { indexedDbBlobStore } from "./persistence.ts";
import { fakeIndexedDb } from "./testing/fake-indexeddb.ts";

const file = (name: string, size: number) => new File(["x".repeat(size)], name, { type: "text/plain" });
const mine = { namespace: "user-1" };
const context = { ...mine, route: "photos" };

/** The names of the files the store still answers for `ids`, null for one it dropped. */
const keptOf = async (store: ReturnType<typeof indexedDbBlobStore>, ids: string[], namespace = mine) =>
  Promise.all(ids.map(async (id) => (await store.get(id, namespace))?.name ?? null));

beforeEach(() => {
  vi.stubGlobal("indexedDB", fakeIndexedDb().indexedDB);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("indexedDbBlobStore", () => {
  it("answers the file it kept, with its bytes, name, type and date", async () => {
    const store = indexedDbBlobStore();
    const photo = new File(["pixels"], "a.jpg", { type: "image/jpeg", lastModified: 1_763_200_000_000 });
    await store.put("a", photo, context);
    const kept = await store.get("a", mine);

    expect({ name: kept?.name, type: kept?.type, lastModified: kept?.lastModified, text: await kept?.text() }).toEqual({
      name: "a.jpg",
      type: "image/jpeg",
      lastModified: 1_763_200_000_000,
      text: "pixels",
    });
  });

  it("drops the files kept longest, in the order they were kept, when one more would pass maxFiles", async () => {
    const store = indexedDbBlobStore({ maxFiles: 2 });
    for (const id of ["a", "b", "c", "d"]) await store.put(id, file(`${id}.txt`, 4), context);

    expect(await keptOf(store, ["a", "b", "c", "d"])).toEqual([null, null, "c.txt", "d.txt"]);
  });

  it("drops as many of the oldest as a new file's bytes need under maxTotalBytes", async () => {
    const store = indexedDbBlobStore({ maxTotalBytes: 16 });
    await store.put("a", file("a.txt", 4), context);
    await store.put("b", file("b.txt", 6), context);
    await store.put("c", file("c.txt", 6), context);
    // 16 bytes are kept: 8 more need a and b gone (4 is not enough), and c stays.
    await store.put("d", file("d.txt", 8), context);

    expect(await keptOf(store, ["a", "b", "c", "d"])).toEqual([null, null, "c.txt", "d.txt"]);
  });

  it("counts a file kept again as new, and its earlier copy for nothing", async () => {
    const store = indexedDbBlobStore({ maxTotalBytes: 12 });
    await store.put("a", file("a.txt", 6), context);
    await store.put("b", file("b.txt", 6), context);
    await store.put("a", file("a2.txt", 6), context);
    // b is the oldest now.
    await store.put("c", file("c.txt", 6), context);

    expect(await keptOf(store, ["a", "b", "c"])).toEqual(["a2.txt", null, "c.txt"]);
  });

  it("keeps no file over maxFileBytes, and drops nothing for it", async () => {
    const store = indexedDbBlobStore({ maxFileBytes: 5 });
    await store.put("a", file("a.txt", 5), context);
    await store.put("b", file("b.txt", 6), context);

    expect(await keptOf(store, ["a", "b"])).toEqual(["a.txt", null]);
  });

  it("keeps one namespace's files apart from another's, and clears one or all", async () => {
    const store = indexedDbBlobStore();
    const theirs = { namespace: "user-2" };
    await store.put("a", file("mine.txt", 4), context);
    await store.put("a", file("theirs.txt", 4), { ...theirs, route: "photos" });
    const both = [await keptOf(store, ["a"]), await keptOf(store, ["a"], theirs)];
    await store.remove("a", mine);
    const afterRemove = [await keptOf(store, ["a"]), await keptOf(store, ["a"], theirs)];
    await store.put("b", file("b.txt", 4), context);
    await store.clear("user-2");
    const afterClear = [await keptOf(store, ["b"]), await keptOf(store, ["a"], theirs)];
    await store.clear(null);

    expect({ both, afterRemove, afterClear, afterAll: await keptOf(store, ["b"]) }).toEqual({
      both: [["mine.txt"], ["theirs.txt"]],
      afterRemove: [[null], ["theirs.txt"]],
      afterClear: [["b.txt"], [null]],
      afterAll: [null],
    });
  });

  it("rejects when the browser refuses the write, so the client can go on without the file", async () => {
    const db = fakeIndexedDb();
    vi.stubGlobal("indexedDB", db.indexedDB);
    const store = indexedDbBlobStore();
    await store.put("a", file("a.txt", 4), context);
    db.failNext("QuotaExceededError");

    await expect(store.put("b", file("b.txt", 4), context)).rejects.toMatchObject({ name: "QuotaExceededError" });
    expect(await keptOf(store, ["a", "b"])).toEqual(["a.txt", null]);
  });

  it("checks existence via has() and recovers after the browser closes its cached connection", async () => {
    const db = fakeIndexedDb();
    vi.stubGlobal("indexedDB", db.indexedDB);
    const store = indexedDbBlobStore();
    await store.put("a", file("a.txt", 4), context);
    expect([await store.has?.("a", mine), await store.has?.("missing", mine)]).toEqual([true, false]);
    // Silent close (no onclose event) triggers InvalidStateError on the next transaction, which reopens transparently.
    db.closeConnections(false);
    expect(await store.has?.("a", mine)).toBe(true);
    expect((await store.get("a", mine))?.name).toBe("a.txt");
  });

  it("evicts oldest files across namespaces, rejects invalid limits, and recovers from a sync open() throw", async () => {
    expect(() => indexedDbBlobStore({ maxFiles: 0 })).toThrow(expect.objectContaining({ code: "INVALID_CONFIG" }));
    expect(() => indexedDbBlobStore({ maxTotalBytes: Number.NaN })).toThrow(
      expect.objectContaining({ code: "INVALID_CONFIG" }),
    );
    const db = fakeIndexedDb();
    let blocked = true;
    vi.stubGlobal("indexedDB", {
      open: (name: string, version: number) => {
        if (blocked) {
          blocked = false;
          throw new DOMException("blocked", "SecurityError");
        }
        return db.indexedDB.open(name, version);
      },
    });
    const store = indexedDbBlobStore({ maxFiles: 2 });
    await expect(store.has?.("a", mine)).rejects.toMatchObject({ name: "SecurityError" });
    await store.put("a", file("a.txt", 4), context);
    await store.put("b", file("b.txt", 4), { namespace: "user-2", route: "photos" });
    await store.put("c", file("c.txt", 4), context);

    expect({
      mine: await keptOf(store, ["a", "c"]),
      theirs: await keptOf(store, ["b"], { namespace: "user-2" }),
    }).toEqual({ mine: [null, "c.txt"], theirs: ["b.txt"] });
  });
});
