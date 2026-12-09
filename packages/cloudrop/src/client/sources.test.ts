// Contract: M14-C13 and M14-C14 through the real client after a simulated reload, with indexedDbBlobStore as the source
// store: a kept upload's file is kept with its record, so resume(upload) needs no file, for a multipart upload and,
// with includeSingle, for a single PUT; the kept file passes the same check as a picked one, and one that fails it is
// dropped; the file goes when the upload is done, on forget() and on close({ abort: true }), and is never written for
// an upload that ended first; a source store that fails or never answers fails and holds up nothing; a kept single
// PUT the page gives up keeps its record only while the bucket holds no object of it; and a file's own metadata is
// kept with its record (M14-C3), listed, and sent again when the resumed upload starts over.
// Oracle: the requests the fixture saw, the bucket's object hashed by node:crypto against the file's bytes, what the
// fake IndexedDB holds, and what the source store still answers.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientOptions, CloudropClient, FileSourceStore } from "../client.ts";
import { indexedDbBlobStore } from "../persistence.ts";
import { type Fault, noSuchUpload, storageBusy } from "../testing/client-fixture.ts";
import { fakeIndexedDb } from "../testing/fake-indexeddb.ts";
import { fakeLocks } from "../testing/fake-locks.ts";
import {
  bodiesOf,
  bytesHash,
  FOUR_PARTS,
  firstOf,
  fourParts,
  gate,
  nth,
  partThree,
  persistFixture,
  unreachable,
} from "../testing/persist-fixture.ts";
import { offsetBytes } from "../testing/storage-contract.ts";
import { closeClient, createLifetime } from "./close.ts";
import type { UploadContext } from "./context.ts";
import { createRecords } from "./records.ts";
import { forget, resumable } from "./resumable.ts";
import { createSources } from "./sources.ts";

/** Whose uploads and kept files these are: a client with a source store must say. */
const NAMESPACE = "user-1";
const whose = { namespace: NAMESPACE };

/** 1000 bytes with a fixed date: the file the user picks again is the same one. */
const small = (name: string) => new File([offsetBytes(1000)], name, { type: "text/plain", lastModified: 5 });
const everyPut = () => gate((call) => call.label === "PUT object");

beforeEach(() => {
  // Every backoff wait becomes 0 ms.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * The page before the reload starts `file` and is interrupted once `held` holds a call; the new client, on the same
 * IndexedDB, lists that upload.
 */
async function reloaded(file: File, held: ReturnType<typeof gate>, persist: ClientOptions["persist"]) {
  const setup = persistFixture({ fault: held.fault, options: { concurrency: 1, persist, ...whose } });
  const before = setup.client.start("files", file);
  await held.reached;
  await setup.drained();
  const client = setup.reload();
  const [upload] = (await client.resumable()).data ?? [];
  if (!upload) throw new Error("The page before the reload left no record.");
  return { ...setup, before, client, upload, sent: setup.from() };
}

describe("resume() without a file", () => {
  // About 150 ms: 24 MiB sent and checksummed in process, in parts of 8 MiB.
  it("sends a multipart upload's missing parts from the file the source store kept, then drops that file", async () => {
    const sources = indexedDbBlobStore();
    const setup = await reloaded(fourParts(), gate(partThree), { sources });
    const listed = setup.upload.hasLocalSource;
    const { error } = await setup.client.resume(setup.upload).done;
    await setup.drained();

    expect({
      listed,
      error,
      sent: setup.sent(),
      object: await setup.storedHash(setup.issued[0]?.key ?? ""),
      records: setup.db.stored(),
      kept: await sources.get(setup.upload.id, whose),
    }).toEqual({
      listed: true,
      error: null,
      sent: ["POST /complete", "POST /sign", "PUT part 3", "PUT part 4", "POST /complete"],
      object: bytesHash(FOUR_PARTS),
      records: {},
      kept: null,
    });
  });

  it("sends a single PUT again under its own ticket, with includeSingle", async () => {
    const sources = indexedDbBlobStore();
    const setup = await reloaded(small("a.txt"), gate(nth("PUT object", 1)), { includeSingle: true, sources });
    const record = setup.db.stored()[setup.upload.id] as { kind?: string; token?: string };
    const { data, error } = await setup.client.resume(setup.upload).done;
    await setup.drained();
    const [outcome] = data?.files ?? [];

    expect({
      kind: record.kind,
      error,
      key: outcome?.status === "done" && outcome.result.file.key,
      sent: setup.sent(),
      asked: setup.fixture.requests.filter((request) => request === "POST /upload").length,
      object: await setup.storedHash(setup.issued[0]?.key ?? ""),
      records: setup.db.stored(),
      kept: await sources.get(setup.upload.id, whose),
    }).toEqual({
      kind: "single",
      error: null,
      key: setup.issued[0]?.key,
      sent: ["POST /complete", "POST /sign", "PUT object", "POST /complete"],
      asked: 1,
      object: bytesHash(1000),
      records: {},
      kept: null,
    });
  });

  it("drops a kept file that is not the upload's and asks for a pick, before any request", async () => {
    // Same name, size, type and date, other bytes: only the fingerprint tells.
    const other = new File([new Uint8Array(1000)], "a.txt", { type: "text/plain", lastModified: 5 });
    const kept = new Map<string, File>();
    const wrong: FileSourceStore = {
      put: async (id) => void kept.set(id, other),
      get: async (id) => kept.get(id) ?? null,
      remove: async (id) => void kept.delete(id),
      clear: async () => kept.clear(),
    };
    const setup = await reloaded(small("a.txt"), gate(nth("PUT object", 1)), { includeSingle: true, sources: wrong });
    const { error } = await setup.client.resume(setup.upload).done;
    const [again] = (await setup.client.resumable()).data ?? [];

    expect({
      listed: setup.upload.hasLocalSource,
      error: [error?.code, error?.details?.reason],
      sent: setup.sent(),
      again: again?.hasLocalSource,
    }).toEqual({ listed: true, error: ["INVALID_INPUT", "no_local_source"], sent: [], again: false });
  });

  it("lists by `where` with hasLocalSource already set", async () => {
    const sources = indexedDbBlobStore();
    const setup = await reloaded(small("a.txt"), gate(nth("PUT object", 1)), { includeSingle: true, sources });
    const { data } = await setup.client.resumable("files", { where: (upload) => upload.hasLocalSource === true });

    expect(data?.map((upload) => upload.id)).toEqual([setup.upload.id]);
  });
});

describe("a source store that fails", () => {
  const broken: FileSourceStore = {
    put: () => Promise.reject(new DOMException("The quota has been exceeded.", "QuotaExceededError")),
    get: () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    },
    remove: () => Promise.reject(new Error("remove failed")),
    clear: () => Promise.reject(new Error("clear failed")),
  };

  it("fails no upload: the file is stored, and nothing is left unhandled", async () => {
    const setup = persistFixture({ options: { persist: { includeSingle: true, sources: broken }, ...whose } });
    const { data, error } = await setup.client.upload("files", small("a.txt"));
    await setup.drained();

    expect({
      error,
      object: await setup.storedHash(data?.file.key ?? ""),
      forgotten: await setup.client.forget(),
    }).toEqual({ error: null, object: bytesHash(1000), forgotten: { data: { forgotten: 0 }, error: null } });
  });

  it("lists the upload without a local source, and resumes it with the file picked again", async () => {
    const setup = await reloaded(small("a.txt"), gate(nth("PUT object", 1)), {
      includeSingle: true,
      sources: broken,
    });
    const without = await setup.client.resume(setup.upload).done;
    const picked = await setup.client.resume(setup.upload, small("a.txt")).done;

    expect({
      listed: setup.upload.hasLocalSource,
      without: [without.error?.code, without.error?.details?.reason],
      picked: picked.error,
    }).toEqual({ listed: false, without: ["INVALID_INPUT", "no_local_source"], picked: null });
  });
});

describe("a source store that never answers", () => {
  it("holds up neither resumable() nor forget() and close({ abort: true }): each call is given up after the deadline", async () => {
    vi.stubGlobal("indexedDB", fakeIndexedDb().indexedDB);
    vi.stubGlobal("navigator", { locks: fakeLocks().locks });
    const stuck: FileSourceStore = {
      put: () => new Promise(() => {}),
      get: async () => small("a.txt"),
      remove: async () => undefined,
      clear: async () => undefined,
    };
    const records = createRecords(true);
    // The deadline of each store call, 10 seconds in a client, is 5 ms here.
    const sources = createSources(stuck, NAMESPACE, 5);
    // What resumable(), forget() and close() use of a client.
    const context = { records, sources, ...whose, claims: new Set(), lifetime: createLifetime() } as UploadContext;
    records.save({
      id: "u-1",
      ...whose,
      route: "files",
      metadata: undefined,
      kind: "single",
      name: "a.txt",
      size: 1000,
      type: "text/plain",
      lastModified: 5,
      fingerprint: "f",
      token: "t",
      key: "k",
      partSize: 0,
      partCount: 0,
      expiresAt: "2999-01-01T00:00:00.000Z",
      savedAt: 1,
    });
    sources.put("u-1", small("a.txt"), Promise.resolve({ route: "files", metadata: undefined }));
    const listed = await resumable(context);
    const forgotten = await forget(context, undefined);
    await closeClient(context, true);

    expect({
      listed: listed.data?.map((upload) => [upload.id, upload.hasLocalSource]),
      forgotten: forgotten.data,
    }).toEqual({ listed: [["u-1", true]], forgotten: { forgotten: 1 } });
  });
});

describe("a kept file whose upload ended first", () => {
  it("is never written: three quick uploads behind a slow first put leave the store one put", async () => {
    const first = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const puts: string[] = [];
    const slow: FileSourceStore = {
      put: async (_, file) => {
        puts.push(file.name);
        started.resolve();
        if (puts.length === 1) await first.promise;
      },
      get: async () => null,
      remove: async () => undefined,
      clear: async () => undefined,
    };
    // The three files end while the first one's put is still being written.
    const complete = gate((call) => call.label === "POST /complete");
    const setup = persistFixture({
      fault: complete.fault,
      options: { persist: { includeSingle: true, sources: slow }, ...whose },
    });
    const done = setup.client.upload("files", [small("a.txt"), small("b.txt"), small("c.txt")]);
    await started.promise;
    complete.open();
    const { error } = await done;
    first.resolve();
    // Resolves after everything queued for the source store.
    await setup.client.forget();

    expect({ error, puts }).toEqual({ error: null, puts: ["a.txt"] });
  });
});

describe("a kept single PUT the page gives up", () => {
  // /complete answers 503 on every attempt: the object is in the bucket, and nothing says a /complete finished it.
  const busy: Fault = (call) => (call.label === "POST /complete" ? storageBusy() : undefined);
  const lost: Fault = (call) => (call.label === "PUT object" ? unreachable() : undefined);
  const upload = async (client: CloudropClient) => (await client.upload("files", small("a.txt"))).error?.code;
  /** A failed file of start() holds its ticket for retry() until close() lets it go as a closing tab would. */
  const startThenClose = async (client: CloudropClient) => {
    const { error } = await client.start("files", small("a.txt")).done;
    await client.close();
    return error?.code;
  };

  it.each([
    { name: "upload() that failed after the bucket stored the object", fault: busy, giveUp: upload },
    { name: "close() of a file that failed after the bucket stored the object", fault: busy, giveUp: startThenClose },
  ])("is aborted and keeps no record, since no lifecycle rule removes a stored object: $name", async (row) => {
    const setup = persistFixture({ fault: row.fault, options: { persist: { includeSingle: true } } });
    const code = await row.giveUp(setup.client);
    await setup.drained();

    expect({
      code,
      aborts: setup.fixture.requests.filter((request) => request === "POST /abort").length,
      records: setup.db.stored(),
      object: await setup.storedHash(setup.issued[0]?.key ?? ""),
    }).toEqual({ code: "RATE_LIMITED", aborts: 1, records: {}, object: null });
  });

  it.each([
    { name: "upload() whose PUT never landed", fault: lost, giveUp: upload },
    { name: "close() of a file whose PUT never landed", fault: lost, giveUp: startThenClose },
  ])("keeps its record for a resume and sends no /abort: $name", async (row) => {
    const setup = persistFixture({ fault: row.fault, options: { persist: { includeSingle: true } } });
    const code = await row.giveUp(setup.client);
    await setup.drained();

    expect({
      code,
      aborts: setup.fixture.requests.filter((request) => request === "POST /abort").length,
      records: Object.keys(setup.db.stored()),
    }).toEqual({ code: "NETWORK_ERROR", aborts: 0, records: [setup.issued[0]?.id] });
  });
});

describe("a file's own metadata", () => {
  it("is kept with the record, listed by resumable(), and sent to the /upload of a resume that starts over", async () => {
    const asked = bodiesOf("POST /upload");
    const held = gate(nth("PUT object", 1));
    // The resumed upload's first /complete finds it gone, so the file is asked for again.
    const gone: Fault = (call) => (call.label === "POST /complete" && call.nth === 1 ? noSuchUpload() : undefined);
    const setup = persistFixture({
      fault: firstOf(asked.fault, held.fault, gone),
      options: { persist: { includeSingle: true } },
    });
    setup.client.start("files", [{ file: small("a.txt"), metadata: { width: 4 } }], { metadata: { album: "Trip" } });
    await held.reached;
    await setup.drained();
    const client = setup.reload();
    const [upload] = (await client.resumable()).data ?? [];
    const { error } = upload ? await client.resume(upload, small("a.txt")).done : { error: "not listed" };
    const [, again] = asked.bodies as { metadata: unknown; files: { metadata: unknown }[] }[];

    expect({
      listed: [upload?.metadata, upload?.fileMetadata],
      error,
      again: [again?.metadata, again?.files[0]?.metadata],
    }).toEqual({
      listed: [{ album: "Trip" }, { width: 4 }],
      error: null,
      again: [{ album: "Trip" }, { width: 4 }],
    });
  });
});

describe("the kept files of a namespace", () => {
  const options = { includeSingle: true };

  it("go on forget(), with the records", async () => {
    const sources = indexedDbBlobStore();
    const setup = await reloaded(small("a.txt"), gate(nth("PUT object", 1)), { ...options, sources });
    const before = (await sources.get(setup.upload.id, whose))?.name;
    const forgotten = await setup.client.forget();

    expect({ before, forgotten: forgotten.data, after: await sources.get(setup.upload.id, whose) }).toEqual({
      before: "a.txt",
      forgotten: { forgotten: 1 },
      after: null,
    });
  });

  it("go on close({ abort: true }), also the file of an upload this page did not hold", async () => {
    const sources = indexedDbBlobStore();
    const setup = await reloaded(small("a.txt"), everyPut(), { ...options, sources });
    const earlier = setup.upload.id;
    const held = setup.client.start("files", small("b.txt"));
    await setup.drained();
    const [ticket] = setup.issued.slice(-1);
    const whileHeld = (await sources.get(ticket?.id ?? "", whose))?.name;
    await setup.client.close({ abort: true });
    await held.done;

    expect({
      whileHeld,
      held: await sources.get(ticket?.id ?? "", whose),
      earlier: await sources.get(earlier, whose),
    }).toEqual({ whileHeld: "b.txt", held: null, earlier: null });
  });
});
