// Contract: M14-C8 and M14-C9 through the real client on the real handler's /complete-batch: finished files of one
// route are confirmed in batches that leave when full, early for a job's first files, or once the job has drained; a
// file cancelled while it waits leaves its batch; each file gets its own answer, so PARTS_MISSING repairs one file and a
// wait from Retry-After reaches one file; a failed call is every file's; a server without the endpoint (404) is asked
// /complete from then on; and no call's body passes the server's cap, by the client's own count or by the limit a 413
// names.
// Oracle: the batch sizes those rules give, worked by hand; the token counts and body sizes the fixture read from the
// requests; the bytes the server's default cap is (262,144).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ClientOptions, createCloudropClient, type UploadJob } from "../client.ts";
import { MiB } from "../rules.ts";
import { allowAnyone, route } from "../server/route.ts";
import type { StandardSchema } from "../server/schema.ts";
import { clientFixture, type Fault, lostPart, serverError, statuses, unfinished } from "../testing/client-fixture.ts";
import { firstOf, gate } from "../testing/persist-fixture.ts";
import { offsetBytes } from "../testing/storage-contract.ts";

const any: StandardSchema = { "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) } };
const notes = route({ accept: "*/*", maxSize: "20MB", maxFiles: 100, metadata: any, authorize: allowAnyone });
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

/** Never by itself: a batch leaves these tests only when it is full, early or its job has drained. */
const NEVER_MS = 600_000;

function setup(batchComplete: ClientOptions["batchComplete"], fault: Fault = () => undefined, server: object = {}) {
  const batches: { tokens: string[]; bytes: number; status: number }[] = [];
  const read: Fault = async (call) => {
    if (call.label !== "POST /complete-batch") return undefined;
    const answer = (await fault(call)) ?? (await call.forward(call.init));
    const body = String(call.init.body);
    batches.push({ tokens: JSON.parse(body).tokens, bytes: body.length, status: answer.status });
    return answer;
  };
  const fixture = clientFixture(
    { notes, tagged, pairs },
    { multipartThreshold: "8MB", fault: firstOf(read, fault), ...server },
  );
  const client = createCloudropClient({
    basePath: fixture.basePath,
    fetch: fixture.fetch,
    persist: false,
    batchComplete,
  });
  const count = (label: string) => fixture.requests.filter((request) => request === label).length;
  return { fixture, client, batches, count, sizes: () => batches.map((batch) => batch.tokens.length) };
}

/** A file of `size` bytes: a fault picks a file by its body's size, never by the order requests arrive. */
const note = (size: number) => new File(["n".repeat(size)], `${size}.txt`, { type: "text/plain" });
const notesOf = (count: number) => Array.from({ length: count }, (_, index) => note(index + 1));
const putOf = (...sizes: number[]) =>
  gate((call) => call.label === "PUT object" && sizes.includes((call.init.body as Blob).size));

/** Resolves once the job's snapshot passes `test`. */
function until(job: UploadJob<unknown>, test: (statuses: string[]) => boolean): Promise<void> {
  return new Promise((resolve) => {
    const check = () => test(statuses(job)) && resolve();
    job.subscribe(check);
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

describe("batched completion", () => {
  it("sends a batch when it holds maxBatchSize files, and the rest once the job has drained", async () => {
    const { client, sizes, count } = setup({ maxBatchSize: 2, flushDelayMs: NEVER_MS });
    const { data } = await client.upload("notes", notesOf(5));

    expect({ done: data?.files.map((file) => file.status), batches: sizes(), alone: count("POST /complete") }).toEqual({
      done: ["done", "done", "done", "done", "done"],
      batches: [2, 2, 1],
      alone: 0,
    });
  });

  it.each([
    { name: "of firstFlushSize files", early: { firstFlushSize: 1 } },
    { name: "after firstFlushDelayMs", early: { firstFlushDelayMs: 0 } },
  ])("sends a job's first batch early, $name, and whole batches after it", async ({ early }) => {
    const { client, sizes } = setup({ maxBatchSize: 4, flushDelayMs: NEVER_MS, ...early });
    await client.upload("notes", notesOf(5));

    expect(sizes()).toEqual([1, 4]);
  });

  it("takes a file cancelled while it waits out of its batch, and tells the server to abort it", async () => {
    // The third file's PUT is held, so the first two wait in the buffer for it.
    const held = putOf(3);
    const { client, batches, count } = setup({ maxBatchSize: 3, flushDelayMs: NEVER_MS }, held.fault);
    const job = client.start("notes", notesOf(3));
    await until(job, ([first, second]) => first === "completing" && second === "completing");
    job.files[0]?.abort();
    held.open();
    const { data } = await job.done;
    const tokens = batches.flatMap((batch) => batch.tokens);

    expect({
      outcomes: data?.files.map((file) => file.status),
      sent: tokens.length,
      aborts: count("POST /abort"),
    }).toEqual({ outcomes: ["aborted", "done", "done"], sent: 2, aborts: 1 });
  });

  // About 60 ms: one file of 8 MiB and 5 bytes, the smallest that has a second part.
  it("repairs only the file whose answer in the batch is PARTS_MISSING", async () => {
    const lost: Fault = (call) => (call.label === "PUT part 2" && call.nth === 1 ? lostPart() : undefined);
    const { client, sizes, count } = setup({ maxBatchSize: 2, flushDelayMs: NEVER_MS }, lost);
    const large = new File([offsetBytes(8 * MiB + 5)], "large.bin");
    const { data, error } = await client.upload("notes", [large, note(1)]);

    expect({
      error,
      done: data?.files.map((file) => file.status),
      batches: sizes(),
      partTwo: count("PUT part 2"),
      small: count("PUT object"),
    }).toEqual({ error: null, done: ["done", "done"], batches: [2, 1], partTwo: 2, small: 1 });
  });

  it("gives every file of a call that failed as a whole the call's error, and each retries", async () => {
    const down: Fault = (call) => (call.label === "POST /complete-batch" && call.nth === 1 ? unfinished() : undefined);
    const { client, batches } = setup({ maxBatchSize: 2, flushDelayMs: NEVER_MS }, down);
    const { data } = await client.upload("notes", notesOf(2));

    expect({
      done: data?.files.map((file) => file.status),
      calls: batches.map((batch) => [batch.status, batch.tokens.length]),
    }).toEqual({
      done: ["done", "done"],
      calls: [
        [500, 2],
        [200, 2],
      ],
    });
  });

  it("gives one file the wait the batch's Retry-After names, when its own answer is retryable", async () => {
    // The real answer with the first file's result replaced by the busy answer /complete gives, 30 s to wait.
    const busy: Fault = async (call) => {
      if (call.label !== "POST /complete-batch" || call.nth > 1) return undefined;
      const { results } = await (await call.forward(call.init)).json();
      const error = {
        code: "RATE_LIMITED",
        message: "The storage service is busy. Try again in a moment.",
        retryable: true,
      };
      return Response.json({ results: [{ kind: "failed", error }, results[1]] }, { headers: { "retry-after": "30" } });
    };
    const { client } = setup({ maxBatchSize: 2, flushDelayMs: NEVER_MS }, busy);
    const { data } = await client.upload("notes", notesOf(2));
    const [first, second] = data?.files ?? [];

    expect({
      first: first?.status === "failed" && [first.error.code, first.error.retryAfter],
      second: second?.status,
    }).toEqual({ first: ["RATE_LIMITED", 30], second: "done" });
  });

  it("asks /complete for the rest of the client's life once /complete-batch answered 404, as a 1.0 server does", async () => {
    const old: Fault = (call) =>
      call.label === "POST /complete-batch"
        ? serverError(404, "NOT_FOUND", "There is no cloudrop endpoint at this path. Check basePath.")
        : undefined;
    const { client, count } = setup(true, old);
    const first = await client.upload("notes", notesOf(2));
    const second = await client.upload("notes", notesOf(2));

    expect({
      errors: [first.error, second.error],
      batched: count("POST /complete-batch"),
      alone: count("POST /complete"),
    }).toEqual({ errors: [null, null], batched: 1, alone: 4 });
  });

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
});
