// Contract: close() (M7-P3, M8-L1 to M8-L5). Afterwards start(), upload() and resume() are refused with CLIENT_CLOSED
// before any request, and every job of the client stops in any phase. close() alone, for a user who changed in another
// tab, keeps what the same user can resume after signing in again: a multipart upload keeps its record and gets no
// /abort, as when the tab closes. close({ abort: true }), for sign-out, cancels as job.abort() does: the server is told
// and the records go. Either way a file whose /complete may have finished is kept, and nothing asks /upload afterwards.
// Oracle: the requests the fixture saw after close(), the fake bucket's objects and open uploads, the records the fake
// IndexedDB holds, the stored bytes' hash, and literal error codes and messages.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCloudropClient, type UploadJob } from "../client.ts";
import { MiB } from "../rules.ts";
import type { Fault } from "../testing/client-fixture.ts";
import {
  bytesHash,
  firstOf,
  gate,
  LAST_MODIFIED,
  nth,
  partThree,
  persistFixture,
  smallFile,
  unreachable,
} from "../testing/persist-fixture.ts";
import { offsetBytes } from "../testing/storage-contract.ts";

const TWO_PARTS = 8 * MiB + 5;
const THREE_PARTS = 16 * MiB + 5;
const twoParts = (name = "a.bin") =>
  new File([offsetBytes(TWO_PARTS)], name, { type: "application/octet-stream", lastModified: LAST_MODIFIED });
const threePartsB = () =>
  new File([offsetBytes(THREE_PARTS)], "b.bin", { type: "application/octet-stream", lastModified: LAST_MODIFIED });

const CLOSED = {
  code: "CLIENT_CLOSED",
  message:
    "This upload client was closed, so it starts no more uploads. Use a new client, such as the one of the user who is signed in now.",
  retryable: false,
};
const brief = (error: { code: string; message: string; retryable: boolean } | null) =>
  error && { code: error.code, message: error.message, retryable: error.retryable };
/** Each file's name and status once the job is done: a job whose /upload was cancelled has no outcomes, only these. */
async function statusesOf(job: UploadJob<unknown>) {
  await job.done;
  return job.getSnapshot().files.map((file) => `${file.name} ${file.status}`);
}

beforeEach(() => {
  // Every backoff wait becomes 0 ms.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * One PUT at a time: b.bin (three parts) holds its part 3 while a.bin (two parts) waits for a connection with its
 * ticket, and a second job's c.txt waits for its /upload, which is held. Both multipart files have their records.
 */
async function threeFilesRunning(namespace: string) {
  const upload = gate(nth("POST /upload", 2));
  const setup = persistFixture({
    fault: firstOf(gate(partThree).fault, upload.fault),
    options: { concurrency: 1, namespace },
  });
  const big = setup.client.start("files", [threePartsB(), twoParts()]);
  await vi.waitFor(() => expect(setup.fixture.requests).toContain("PUT part 3"), { interval: 1 });
  const [first, second] = setup.issued;
  const small = setup.client.start("files", smallFile("c.txt"));
  await upload.reached;
  await setup.drained();
  return { ...setup, big, small, upload, ids: [first?.id, second?.id].sort(), sent: setup.from() };
}

describe("close() when the user changed in another tab", () => {
  it("stops every job without an /abort, keeps the records, and the same user resumes on a new client", async () => {
    const setup = await threeFilesRunning("user-1");
    setup.client.close();
    // The first call decides: sign-out's close({ abort: true }) after it sends nothing more.
    setup.client.close({ abort: true });
    const stopped = { big: await statusesOf(setup.big), small: await statusesOf(setup.small) };
    await setup.drained();
    const afterClose = setup.sent();
    const kept = Object.keys(setup.db.stored()).sort();
    // The same user signs in again in this page: the locks were let go, so a new client resumes at once.
    const again = createCloudropClient({
      basePath: setup.fixture.basePath,
      fetch: setup.fixture.fetch,
      namespace: "user-1",
    });
    const upload = (await again.resumable()).data?.find((listed) => listed.name === "b.bin");
    if (!upload) throw new Error("close() kept no record of b.bin.");
    const resumed = await again.resume(upload, threePartsB()).done;

    expect({
      stopped,
      afterClose,
      kept,
      resumed: resumed.error,
      bytes: await setup.storedHash(setup.issued[0]?.key ?? ""),
    }).toEqual({
      stopped: { big: ["b.bin aborted", "a.bin aborted"], small: ["c.txt aborted"] },
      afterClose: [],
      kept: setup.ids,
      resumed: null,
      bytes: bytesHash(THREE_PARTS),
    });
  });
});

describe("close() during /complete", () => {
  it("keeps the file and its record, and asks nothing more", async () => {
    const closed = Promise.withResolvers<void>();
    const completing = Promise.withResolvers<void>();
    const lostAnswer: Fault = async (call) => {
      if (call.label !== "POST /complete") return undefined;
      await call.forward(call.init);
      completing.resolve();
      await closed.promise;
      return unreachable();
    };
    const setup = persistFixture({ fault: lostAnswer });
    const job = setup.client.start("files", twoParts());
    await completing.promise;
    await setup.drained();
    const sent = setup.from();
    setup.client.close();
    closed.resolve();
    const status = await statusesOf(job);
    await setup.drained();
    const key = setup.issued[0]?.key ?? "";

    expect({
      status,
      afterClose: sent(),
      bytes: await setup.storedHash(key),
      kept: Object.keys(setup.db.stored()),
    }).toEqual({
      status: ["a.bin aborted"],
      afterClose: [],
      bytes: bytesHash(TWO_PARTS),
      kept: [setup.issued[0]?.id],
    });
  });
});

describe("close({ abort: true }) at sign-out", () => {
  it("tells the server of every ticket, frees the bucket's uploads, and forget() leaves no record", async () => {
    const setup = await threeFilesRunning("user-1");
    const closing = setup.client.close({ abort: true });
    // c.txt's /upload is left to answer, and close() waits for the /abort of the ticket it brings (M11-R261).
    setup.upload.open();
    await closing;
    // Resolved once each /abort was answered: the bucket already holds no open upload.
    const open = setup.fixture.server.fake.pendingUploads();
    const stopped = { big: await statusesOf(setup.big), small: await statusesOf(setup.small) };
    const forgotten = await setup.client.forget();
    await setup.drained();

    expect({
      stopped,
      afterClose: setup.sent(),
      open,
      stored: setup.db.stored(),
      forgotten: forgotten.data,
    }).toEqual({
      stopped: { big: ["b.bin aborted", "a.bin aborted"], small: ["c.txt aborted"] },
      afterClose: ["POST /abort", "POST /abort", "POST /abort"],
      open: 0,
      stored: {},
      forgotten: { forgotten: 0 },
    });
  });
});

describe("close() and an upload no reload could resume", () => {
  it("cancels a single PUT, telling the server", async () => {
    const put = gate(nth("PUT object", 1));
    const setup = persistFixture({ fault: put.fault, options: { concurrency: 1 } });
    const job = setup.client.start("files", smallFile("c.txt"));
    await put.reached;
    await setup.drained();
    const sent = setup.from();
    await setup.client.close();

    expect({
      status: await statusesOf(job),
      afterClose: sent(),
      open: setup.fixture.server.fake.pendingUploads(),
    }).toEqual({
      status: ["c.txt aborted"],
      afterClose: ["POST /abort"],
      open: 0,
    });
  });
});

describe("after close()", () => {
  it("refuses start(), upload() and resume() with CLIENT_CLOSED before any request", async () => {
    const setup = persistFixture();
    setup.client.close();
    const started = setup.client.start("files", smallFile("c.txt"));
    const uploaded = await setup.client.upload("files", smallFile("c.txt"));
    const listed = { id: "x", route: "files", name: "a.bin", size: 1, type: "", lastModified: 0, expiresAt: "" };
    const resumed = setup.client.resume(listed, smallFile("a.bin"));

    expect({
      started: brief((await started.done).error),
      files: started.files.length,
      uploaded: brief(uploaded.error),
      resumed: brief((await resumed.done).error),
      requests: setup.fixture.requests,
    }).toEqual({ started: CLOSED, files: 0, uploaded: CLOSED, resumed: CLOSED, requests: [] });
  });
});
