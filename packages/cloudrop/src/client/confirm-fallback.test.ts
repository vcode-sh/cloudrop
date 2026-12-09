// Contract: M14-C8 and M14-C9 through the real client on the real handler, for a /complete-batch call the server cannot
// take. A server without the endpoint is asked /complete from then on, the files that wait included: one that answers
// 404, and one whose answer never reaches the page while /complete's does, as a 1.0 server on another origin, whose 404
// has no CORS headers; a network that is down changes nothing. A call refused as a whole without a limit has each file
// ask for itself. And no call passes the route's `maxFiles` or the server's body cap twice: the client counts the body
// itself and takes the limit a refusal names.
// Oracle: the requests the fixture counted, the token counts and body sizes it read from them, and the bytes the
// server's default cap is (262,144).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ClientOptions, createCloudropClient, type UploadJob } from "../client.ts";
import { allowAnyone, route } from "../server/route.ts";
import type { StandardSchema } from "../server/schema.ts";
import { clientFixture, type Fault, serverError, statuses, storageBusy } from "../testing/client-fixture.ts";
import { firstOf, gate, unreachable } from "../testing/persist-fixture.ts";

const any: StandardSchema = { "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) } };
const notes = route({ accept: "*/*", maxSize: 64, maxFiles: 100, authorize: allowAnyone });
const tagged = route({
  accept: "*/*",
  maxSize: 64,
  maxFiles: 100,
  metadata: any,
  fileMetadata: any,
  maxFileMetadataBytes: 4096,
  authorize: allowAnyone,
});
const pairs = route({ accept: "*/*", maxSize: 16, maxFiles: 2, authorize: allowAnyone });

/** Never by itself: a batch leaves these tests only when it is full or its job has drained. */
const NEVER_MS = 60_000;

/** A batching client whose /complete-batch calls `batches` records once they are answered. */
function setup(batchComplete: ClientOptions["batchComplete"], fault: Fault = () => undefined, server: object = {}) {
  const batches: { tokens: string[]; bytes: number; status: number }[] = [];
  const read: Fault = async (call) => {
    if (call.label !== "POST /complete-batch") return undefined;
    const answer = (await fault(call)) ?? (await call.forward(call.init));
    const body = String(call.init.body);
    batches.push({ tokens: JSON.parse(body).tokens, bytes: body.length, status: answer.status });
    return answer;
  };
  const fixture = clientFixture({ notes, tagged, pairs }, { fault: firstOf(read, fault), ...server });
  const client = createCloudropClient({
    basePath: fixture.basePath,
    fetch: fixture.fetch,
    persist: false,
    batchComplete,
  });
  const count = (label: string) => fixture.requests.filter((request) => request === label).length;
  return { client, batches, count, sizes: () => batches.map((batch) => batch.tokens.length) };
}

/** A file of `size` bytes: a fault picks a file by its body's size, never by the order requests arrive. */
const note = (size: number) => new File(["n".repeat(size)], `${size}.txt`, { type: "text/plain" });
const notesOf = (count: number) => Array.from({ length: count }, (_, index) => note(index + 1));
const putOf = (...sizes: number[]) =>
  gate((call) => call.label === "PUT object" && sizes.includes((call.init.body as Blob).size));

/** Resolves once the job's snapshot passes `test`. */
function until(job: UploadJob<unknown>, test: (statuses: string[]) => boolean): Promise<void> {
  return new Promise((resolve) => {
    let stop = () => {};
    const check = () => {
      if (!test(statuses(job))) return;
      stop();
      resolve();
    };
    stop = job.subscribe(check);
    check();
  });
}

beforeEach(() => {
  // Every backoff wait becomes 0 ms.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a server without /complete-batch", () => {
  const notFound = () => serverError(404, "NOT_FOUND", "There is no cloudrop endpoint at this path. Check basePath.");

  it("asks /complete for the rest of the client's life once /complete-batch answered 404, as a 1.0 server does", async () => {
    const old: Fault = (call) => (call.label === "POST /complete-batch" ? notFound() : undefined);
    const { client, count } = setup(true, old);
    const first = await client.upload("notes", notesOf(2));
    const second = await client.upload("notes", notesOf(2));

    expect({
      errors: [first.error, second.error],
      batched: count("POST /complete-batch"),
      alone: count("POST /complete"),
    }).toEqual({ errors: [null, null], batched: 1, alone: 4 });
  });

  it("completes the files that wait in a buffer at once when the 404 arrives, through /complete", async () => {
    // Two files fill a batch, whose answer is held; the third waits in the buffer, and the fourth's PUT is held, so
    // nothing but the fallback sends the third.
    const call = gate(({ label }) => label === "POST /complete-batch");
    const held = putOf(4);
    const old: Fault = (call) => (call.label === "POST /complete-batch" ? notFound() : undefined);
    const { client, count } = setup({ maxBatchSize: 2, flushDelayMs: NEVER_MS }, firstOf(call.fault, old, held.fault));
    const job = client.start("notes", notesOf(4));
    await call.reached;
    await until(job, (files) => files.slice(0, 3).every((status) => status === "completing"));
    call.open();
    await until(job, (files) => files.slice(0, 3).every((status) => status === "done"));
    const meanwhile = statuses(job);
    held.open();
    const { error } = await job.done;

    expect({ meanwhile, error, batched: count("POST /complete-batch"), alone: count("POST /complete") }).toEqual({
      meanwhile: ["done", "done", "done", "uploading"],
      error: null,
      batched: 1,
      alone: 4,
    });
  });

  // Without a page, or on the page's own origin, no preflight exists: a call without an answer is the network's, and
  // a short break on the first batch must not end batching for the client's life.
  it("sends a batch again when its call got no answer from a server on the page's own origin", async () => {
    const lost: Fault = (call) => (call.label === "POST /complete-batch" && call.nth === 1 ? unreachable() : undefined);
    const { client, count, sizes } = setup(true, lost);
    const { error } = await client.upload("notes", notesOf(2));

    expect({
      error,
      answered: sizes(),
      batched: count("POST /complete-batch"),
      alone: count("POST /complete"),
    }).toEqual({ error: null, answered: [2], batched: 2, alone: 0 });
  });
});

describe("a server on another origin without /complete-batch", () => {
  beforeEach(() => {
    vi.stubGlobal("location", { href: "https://pages.example.org/album", origin: "https://pages.example.org" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks /complete for good when /complete-batch never gets an answer while /complete does, as a blocked preflight", async () => {
    // What a page on another origin sees of a 1.0 server: its 404 for the unknown endpoint carries no CORS headers.
    const blocked: Fault = (call) => (call.label === "POST /complete-batch" ? unreachable() : undefined);
    const { client, count } = setup(true, blocked);
    const first = await client.upload("notes", notesOf(2));
    const second = await client.upload("notes", notesOf(2));

    expect({
      errors: [first.error, second.error],
      batched: count("POST /complete-batch"),
      alone: count("POST /complete"),
    }).toEqual({ errors: [null, null], batched: 1, alone: 4 });
  });

  it("keeps a file whose batch call got no answer and may have completed it, whatever /complete says after", async () => {
    // The call may have reached a server that completed the file and lost its answer; /complete then answers busy on
    // every attempt. Without a store, an /abort with the live token would delete the completed object.
    const doubtful: Fault = (call) => {
      if (call.label === "POST /complete-batch") return unreachable();
      return call.label === "POST /complete" ? storageBusy() : undefined;
    };
    const { client, count } = setup(true, doubtful);
    const job = client.start("notes", notesOf(1));
    const { error } = await job.done;
    job.files[0]?.abort();
    await client.close();

    expect({ code: error?.code, status: statuses(job), aborts: count("POST /abort") }).toEqual({
      code: "RATE_LIMITED",
      status: ["aborted"],
      aborts: 0,
    });
  });

  it("goes on batching when /complete got no answer either: the network was down", async () => {
    const down: Fault = (call) =>
      (call.label === "POST /complete-batch" && call.nth === 1) || (call.label === "POST /complete" && call.nth <= 2)
        ? unreachable()
        : undefined;
    const { client, count, sizes } = setup(true, down);
    const { error } = await client.upload("notes", notesOf(2));

    expect({
      error,
      answered: sizes(),
      batched: count("POST /complete-batch"),
      alone: count("POST /complete"),
    }).toEqual({ error: null, answered: [2], batched: 2, alone: 2 });
  });
  it("keeps batching when headers() throws before sending the first cross-origin batch", async () => {
    let asks = 0;
    const fixture = clientFixture({ notes });
    const client = createCloudropClient({
      basePath: fixture.basePath,
      fetch: fixture.fetch,
      persist: false,
      batchComplete: { maxBatchSize: 4, flushDelayMs: NEVER_MS },
      headers: () => {
        if (++asks === 2) throw new Error("token refresh blip");
        return {};
      },
    });
    const first = await client.upload("notes", notesOf(2));
    const second = await client.upload("notes", notesOf(2));
    const count = (label: string) => fixture.requests.filter((r) => r === label).length;

    expect({
      errors: [first.error, second.error],
      batched: count("POST /complete-batch"),
      alone: count("POST /complete"),
    }).toEqual({ errors: [null, null], batched: 2, alone: 0 });
  });
});

describe("a call the server refuses as a whole", () => {
  it("asks /complete for each file of a call the server refused as a whole without a limit, such as two owners' tokens", async () => {
    const mixed: Fault = (call) =>
      call.label === "POST /complete-batch"
        ? serverError(400, "INVALID_INPUT", "These tokens are for different owners. Send one owner's.")
        : undefined;
    const { client, count } = setup({ maxBatchSize: 2, flushDelayMs: NEVER_MS }, mixed);
    const { error } = await client.upload("notes", notesOf(2));

    expect({ error, batched: count("POST /complete-batch"), alone: count("POST /complete") }).toEqual({
      error: null,
      batched: 1,
      alone: 2,
    });
  });

  it("sends the same files in smaller calls when the route takes fewer tokens than the batch held", async () => {
    // Two jobs on a route of 2 files per request: one file of each waits while the others are held, so the first
    // job to drain sends a batch of 3.
    const held = putOf(2, 4);
    const { client, batches } = setup({ maxBatchSize: 4, flushDelayMs: NEVER_MS }, held.fault);
    const jobs = [client.start("pairs", [note(1), note(2)]), client.start("pairs", [note(3), note(4)])];
    await Promise.all(jobs.map((job) => until(job, ([first]) => first === "completing")));
    held.open();
    const results = await Promise.all(jobs.map((job) => job.done));
    const [first, ...rest] = batches;

    expect({
      errors: results.map((result) => result.error),
      first: [first?.status, first?.tokens.length],
      refusedLater: rest.filter((batch) => batch.status !== 200 || batch.tokens.length > 2).length,
      tokens: rest.reduce((count, batch) => count + batch.tokens.length, 0),
    }).toEqual({ errors: [null, null], first: [400, 3], refusedLater: 0, tokens: 4 });
  });
  it("does not shrink and retry /complete-batch on QUOTA_EXCEEDED carrying unit: files", async () => {
    const quota: Fault = (call) =>
      call.label === "POST /complete-batch"
        ? Response.json(
            {
              error: {
                code: "QUOTA_EXCEEDED",
                message: "File quota reached.",
                retryable: false,
                details: { unit: "files", limit: 1 },
              },
            },
            { status: 403 },
          )
        : undefined;
    const { client, count } = setup({ maxBatchSize: 4, flushDelayMs: NEVER_MS }, quota);
    const { error } = await client.upload("notes", notesOf(2));

    expect({
      code: error?.code,
      batched: count("POST /complete-batch"),
      alone: count("POST /complete"),
    }).toEqual({ code: "QUOTA_EXCEEDED", batched: 1, alone: 0 });
  });
});

describe("a batch's body", () => {
  const big = "m".repeat(3900);
  /** Tokens of about 9 KiB: the route's metadata and the file's own are signed into each. */
  const heavy = (count: number) => notesOf(count).map((file) => ({ file, metadata: { big } }));
  const options = { metadata: { big: "r".repeat(1900) } };

  // About 100 ms: 40 files, whose tokens together pass 256 KiB.
  it("stays under the server's default cap of 256 KiB: the files go in two calls", async () => {
    const { client, batches } = setup({ maxBatchSize: 100, flushDelayMs: NEVER_MS });
    const { error } = await client.upload("tagged", heavy(40), options);
    const total = batches.reduce((bytes, batch) => bytes + batch.bytes, 0);

    expect({
      error,
      overCap: total > 262_144,
      calls: batches.map((batch) => [batch.status, batch.bytes <= 262_144]),
      tokens: batches.reduce((count, batch) => count + batch.tokens.length, 0),
    }).toEqual({
      error: null,
      overCap: true,
      calls: [
        [200, true],
        [200, true],
      ],
      tokens: 40,
    });
  });

  it("is cut to the limit a 413 names, and the same files are sent again", async () => {
    const { client, batches } = setup({ maxBatchSize: 12, flushDelayMs: NEVER_MS }, undefined, {
      maxBodyBytes: 65_536,
    });
    const { error } = await client.upload("tagged", heavy(12), options);
    const [first, ...rest] = batches;

    expect({
      error,
      first: [first?.status, (first?.bytes ?? 0) > 65_536],
      rest: rest.map((batch) => [batch.status, batch.bytes <= 65_536]),
      tokens: rest.reduce((count, batch) => count + batch.tokens.length, 0),
    }).toEqual({
      error: null,
      first: [413, true],
      rest: [
        [200, true],
        [200, true],
      ],
      tokens: 12,
    });
  });

  it("halves the batch budget when a 413 BODY_TOO_LARGE names no details.limit", async () => {
    let refused = false;
    const noLimit: Fault = (call) => {
      if (call.label !== "POST /complete-batch" || refused) return undefined;
      refused = true;
      return serverError(413, "BODY_TOO_LARGE", "Request body too large.");
    };
    const { client, batches } = setup({ maxBatchSize: 6, flushDelayMs: NEVER_MS }, noLimit);
    const { error } = await client.upload("tagged", heavy(6), options);
    const [first, ...rest] = batches;

    expect({
      error,
      firstStatus: first?.status,
      restStatuses: rest.map((b) => b.status),
      tokens: rest.reduce((count, b) => count + b.tokens.length, 0),
    }).toEqual({ error: null, firstStatus: 413, restStatuses: [200, 200, 200], tokens: 6 });
  });
});
