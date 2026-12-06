// Contract: spec 1.0 §2d (M12-E7, M12-R40, M12-R60): in a browser on the XHR path, a single PUT or a part that used up
// its six attempts fails with BUCKET_BLOCKED, retryable, when every attempt ended in XHR onerror without upload
// progress while the page was online and a /sign of that part answered 2xx between attempts; any other mix ends
// NETWORK_ERROR as before. Firefox reports no progress for a fast body whose answer is an error, so a dropped
// connection or a bad signature looks blocked there, and the budget is never cut short. BUCKET_BLOCKED keeps the
// ticket, so retry() sends only what had not landed.
// Oracle: the spec's conditions; the six attempts are MAX_ATTEMPTS (client/retry.ts); the Firefox pattern measured in
// r2-spike-findings.md ("Upload progress in Firefox and WebKit, 2026-11-22"); the requests the fake XHR and the fixture
// saw, in order.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCloudropClient, type UploadJob } from "../client.ts";
import { MiB } from "../rules.ts";
import { allowAnyone, route } from "../server/route.ts";
import { clientFixture } from "../testing/client-fixture.ts";
import { fakeXhr, type XhrCall } from "../testing/fake-xhr.ts";
import { offsetBytes } from "../testing/storage-contract.ts";

const files = route({ accept: "*/*", maxSize: "100MB", authorize: allowAnyone });

/** How the bucket ends a PUT: `nth` counts the file's PUTs from 1. */
type End = (call: XhrCall, nth: number) => unknown;

/**
 * A client in an online browser whose bucket PUTs end as `bucket.end` says. `log` holds every request in order: the
 * server's as the fixture saw them, each PUT when the XHR sent it.
 */
function setup() {
  const log: string[] = [];
  const fixture = clientFixture(
    { files },
    {
      multipartThreshold: "8MB",
      fault: (call) => {
        if (call.label.startsWith("POST")) log.push(call.label);
        return undefined;
      },
    },
  );
  const bucket: { end: End; puts: number } = { end: (call) => call.finish(), puts: 0 };
  const xhr = fakeXhr(fixture.fetch, {
    end: (call) => {
      log.push(call.label);
      void bucket.end(call, ++bucket.puts);
    },
  });
  vi.stubGlobal("XMLHttpRequest", xhr.XMLHttpRequest);
  vi.stubGlobal("fetch", fixture.fetch);
  vi.stubGlobal("navigator", { onLine: true });
  const client = createCloudropClient({ basePath: fixture.basePath, persist: false });
  /** Starts `file` with the bucket ending its PUTs by `end`, and waits until the job has settled. */
  const run = async (file: File, end: End) => {
    bucket.end = end;
    const job = client.start("files", file);
    await job.done;
    return job;
  };
  return { bucket, log, run };
}

const small = () => new File([offsetBytes(1000)], "a.bin", { type: "application/octet-stream" });
/** Two parts: 8 MiB, then 5 bytes. */
const twoParts = () => new File([offsetBytes(8 * MiB + 5)], "b.bin", { type: "application/octet-stream" });

/** The page's request is refused before its body leaves, as for a preflight the bucket's CORS rule fails. */
const refused = (call: XhrCall) => call.fail();
/** The connection drops after a byte of the body was sent. */
const dropped = (call: XhrCall) => {
  call.progress(1);
  call.fail();
};

const errorOf = (job: UploadJob<unknown>) => {
  const { status, error } = job.getSnapshot().files[0] ?? {};
  return { status, code: error?.code, retryable: error?.retryable };
};
const BLOCKED = { status: "failed", code: "BUCKET_BLOCKED", retryable: true };
const LOST = { status: "failed", code: "NETWORK_ERROR", retryable: true };
/** One renewal after the first failure, then the rest of the six attempts on the renewed URL. */
const SIX_PUTS = ["POST /upload", "PUT object", "POST /sign", ...Array(5).fill("PUT object")];

beforeEach(() => {
  // Every backoff wait becomes 0 ms.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("BUCKET_BLOCKED", () => {
  it("fails a single PUT after six refusals without progress around one renewal, before /complete", async () => {
    const { log, run } = setup();
    const job = await run(small(), refused);
    expect({ error: errorOf(job), log }).toEqual({ error: BLOCKED, log: SIX_PUTS });
  });

  it.each([
    { name: "upload progress before each failure", end: dropped },
    {
      name: "a page that is offline at the second failure only",
      end: (call: XhrCall, nth: number) => {
        vi.stubGlobal("navigator", { onLine: nth !== 2 });
        call.fail();
      },
    },
  ])("keeps NETWORK_ERROR after six attempts with $name", async ({ end }) => {
    const { log, run } = setup();
    const job = await run(small(), end);
    expect({ error: errorOf(job), log }).toEqual({ error: LOST, log: SIX_PUTS });
  });

  it("is retryable and keeps the ticket: retry() sends the PUT again without a new /upload", async () => {
    const { bucket, log, run } = setup();
    const job = await run(small(), refused);
    const { retryable } = errorOf(job);
    const before = log.length;
    bucket.end = (call) => call.finish();
    expect({ retryable, status: (await job.files[0]?.retry())?.status, sent: log.slice(before) }).toEqual({
      retryable: true,
      status: "done",
      sent: ["PUT object", "POST /complete"],
    });
  });

  it("fails a multipart file on the part that is refused, and retry() sends only that part", async () => {
    const { bucket, log, run } = setup();
    const job = await run(twoParts(), (call) => (call.label === "PUT part 1" ? call.finish() : call.fail()));
    const failed = { error: errorOf(job), log: [...log].sort() };
    const before = log.length;
    bucket.end = (call) => call.finish();
    expect({ failed, status: (await job.files[0]?.retry())?.status, sent: log.slice(before) }).toEqual({
      failed: {
        error: BLOCKED,
        // Both parts start together, so their order is not part of the contract.
        log: ["POST /sign", "POST /upload", "PUT part 1", ...Array(6).fill("PUT part 2")],
      },
      status: "done",
      sent: ["PUT part 2", "POST /complete"],
    });
  });
});
