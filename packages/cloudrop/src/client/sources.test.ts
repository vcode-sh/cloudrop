// Contract: M14-C13 and M14-C14 through the real client after a simulated reload, with indexedDbBlobStore as the source
// store: a kept upload's file is kept with its record, so resume(upload) needs no file, for a multipart upload and,
// with includeSingle, for a single PUT; the kept file passes the same check as a picked one; the file goes when the
// upload is done, on forget() and on close({ abort: true }); a source store that fails never fails an upload; and a
// file's own metadata is kept with its record (M14-C3), listed, and sent again when the resumed upload starts over.
// Oracle: the requests the fixture saw, the bucket's object hashed by node:crypto against the file's bytes, what the
// fake IndexedDB holds, and what the source store still answers.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientOptions, FileSourceStore } from "../client.ts";
import { indexedDbBlobStore } from "../persistence.ts";
import { type Fault, noSuchUpload } from "../testing/client-fixture.ts";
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
} from "../testing/persist-fixture.ts";
import { offsetBytes } from "../testing/storage-contract.ts";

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
  const setup = persistFixture({ fault: held.fault, options: { concurrency: 1, persist } });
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
      kept: await sources.get(setup.upload.id, { namespace: "" }),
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
      kept: await sources.get(setup.upload.id, { namespace: "" }),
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

  it("refuses a kept file that is not the upload's, before any request", async () => {
    // Same name, size, type and date, other bytes: only the fingerprint tells.
    const other = new File([new Uint8Array(1000)], "a.txt", { type: "text/plain", lastModified: 5 });
    const wrong: FileSourceStore = {
      put: async () => undefined,
      get: async () => other,
      remove: async () => undefined,
      clear: async () => undefined,
    };
    const setup = await reloaded(small("a.txt"), gate(nth("PUT object", 1)), { includeSingle: true, sources: wrong });
    const { error } = await setup.client.resume(setup.upload).done;

    expect({ code: error?.code, sent: setup.sent() }).toEqual({ code: "INVALID_INPUT", sent: [] });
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
    const setup = persistFixture({ options: { persist: { includeSingle: true, sources: broken } } });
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
    const before = (await sources.get(setup.upload.id, { namespace: "" }))?.name;
    const forgotten = await setup.client.forget();

    expect({ before, forgotten: forgotten.data, after: await sources.get(setup.upload.id, { namespace: "" }) }).toEqual(
      {
        before: "a.txt",
        forgotten: { forgotten: 1 },
        after: null,
      },
    );
  });

  it("go on close({ abort: true }), also the file of an upload this page did not hold", async () => {
    const sources = indexedDbBlobStore();
    const setup = await reloaded(small("a.txt"), everyPut(), { ...options, sources });
    const earlier = setup.upload.id;
    const held = setup.client.start("files", small("b.txt"));
    await setup.drained();
    const [ticket] = setup.issued.slice(-1);
    const whileHeld = (await sources.get(ticket?.id ?? "", { namespace: "" }))?.name;
    await setup.client.close({ abort: true });
    await held.done;

    expect({
      whileHeld,
      held: await sources.get(ticket?.id ?? "", { namespace: "" }),
      earlier: await sources.get(earlier, { namespace: "" }),
    }).toEqual({ whileHeld: "b.txt", held: null, earlier: null });
  });
});
