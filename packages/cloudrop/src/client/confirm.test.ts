// Contract: M14-C8 through the real client on the real handler's /complete-batch: finished files of one route are
// confirmed in batches that leave when full, early for a job's first files, once a file has waited its delay, or once
// the job has drained; a file cancelled while it waits leaves its batch, and one whose call left ends with its answer;
// each file gets its own answer, so PARTS_MISSING repairs one file, a wait from Retry-After reaches one file, and an
// item this client cannot read fails one file; a failed or unreadable call is every file's, and aborts none.
// confirm-fallback.test.ts holds what the client does with a call the server cannot take.
// Oracle: the batch sizes those rules give, worked by hand, and the requests the fixture counted.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CloudropClient as Client, type ClientOptions, createCloudropClient, type UploadJob } from "../client.ts";
import { MiB } from "../rules.ts";
import { allowAnyone, route } from "../server/route.ts";
import { clientFixture, type Fault, lostPart, statuses, unfinished } from "../testing/client-fixture.ts";
import { firstOf, gate } from "../testing/persist-fixture.ts";
import { offsetBytes } from "../testing/storage-contract.ts";

const notes = route({ accept: "*/*", maxSize: "20MB", maxFiles: 100, authorize: allowAnyone });

/** Never by itself: a batch leaves these tests only when it is full, early or its job has drained. */
const NEVER_MS = 60_000;

function setup(batchComplete: ClientOptions["batchComplete"], fault: Fault = () => undefined) {
  const batches: { tokens: string[]; bytes: number; status: number }[] = [];
  const read: Fault = async (call) => {
    if (call.label !== "POST /complete-batch") return undefined;
    const answer = (await fault(call)) ?? (await call.forward(call.init));
    const body = String(call.init.body);
    batches.push({ tokens: JSON.parse(body).tokens, bytes: body.length, status: answer.status });
    return answer;
  };
  const fixture = clientFixture({ notes }, { multipartThreshold: "8MB", fault: firstOf(read, fault) });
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

  it("sends a file that has waited flushDelayMs, though its batch is not full and its job still sends", async () => {
    const held = putOf(2);
    const { client, sizes } = setup({ maxBatchSize: 3, flushDelayMs: 10 }, held.fault);
    const job = client.start("notes", notesOf(2));
    await until(job, ([first]) => first === "done");
    const meanwhile = { statuses: statuses(job), batches: sizes() };
    held.open();
    await job.done;

    expect({ meanwhile, batches: sizes() }).toEqual({
      meanwhile: { statuses: ["done", "uploading"], batches: [1] },
      batches: [1, 1],
    });
  });

  it.each([
    { name: "is cancelled", last: "aborted", end: (job: UploadJob<unknown>) => job.files[2]?.abort() },
    { name: "fails", last: "failed", end: () => undefined },
  ])(
    "flushes waiting files at once when the job's last file $name, without waiting flushDelayMs",
    async ({ last, end }) => {
      // With flushDelayMs: NEVER_MS (60 s), settling the last file must drain the buffer immediately.
      const held = putOf(3);
      const refused: Fault = (call) =>
        call.label === "PUT object" && (call.init.body as Blob).size === 3
          ? new Response(null, { status: 400 })
          : undefined;
      const { client, batches } = setup({ maxBatchSize: 3, flushDelayMs: NEVER_MS }, firstOf(held.fault, refused));
      const job = client.start("notes", notesOf(3));
      await until(job, ([first, second]) => first === "completing" && second === "completing");
      expect(batches).toHaveLength(0);
      end(job);
      held.open();
      const { data } = await job.done;

      expect({
        outcomes: data?.files.map((file) => file.status),
        confirmed: batches.flatMap((batch) => batch.tokens).length,
      }).toEqual({ outcomes: ["done", "done", last], confirmed: 2 });
    },
  );

  it("lets the answer decide for a file cancelled while its batch call is in flight", async () => {
    const call = gate(({ label }) => label === "POST /complete-batch");
    const { client, sizes, count } = setup({ maxBatchSize: 2, flushDelayMs: NEVER_MS }, call.fault);
    const job = client.start("notes", notesOf(2));
    await call.reached;
    job.files[0]?.abort();
    call.open();
    const { data } = await job.done;

    expect({
      outcomes: data?.files.map((file) => file.status),
      batches: sizes(),
      aborts: count("POST /abort"),
    }).toEqual({ outcomes: ["done", "done"], batches: [2], aborts: 0 });
  });

  it.each([
    { name: "job.abort()", stop: (job: UploadJob<unknown>) => job.abort() },
    { name: "close()", stop: (_: UploadJob<unknown>, client: Client) => client.close() },
  ])("ends every file on $name while two wait for their batch: none is sent and each is aborted", async ({ stop }) => {
    const held = putOf(3);
    const { client, sizes, count } = setup({ maxBatchSize: 3, flushDelayMs: NEVER_MS }, held.fault);
    const job = client.start("notes", notesOf(3));
    await until(job, ([first, second]) => first === "completing" && second === "completing");
    await stop(job, client);
    const { data } = await job.done;

    expect({
      outcomes: data?.files.map((file) => file.status),
      batches: sizes(),
      aborts: count("POST /abort"),
    }).toEqual({ outcomes: ["aborted", "aborted", "aborted"], batches: [], aborts: 3 });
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
      return Response.json(
        {
          results: results.map((item: { file?: { name?: string } }) =>
            item.file?.name === "1.txt" ? { kind: "failed", error } : item,
          ),
        },
        { headers: { "retry-after": "30" } },
      );
    };
    const { client } = setup({ maxBatchSize: 2, flushDelayMs: NEVER_MS }, busy);
    const { data } = await client.upload("notes", notesOf(2));
    const [first, second] = data?.files ?? [];

    expect({
      first: first?.status === "failed" && [first.error.code, first.error.retryAfter],
      second: second?.status,
    }).toEqual({ first: ["RATE_LIMITED", 30], second: "done" });
  });

  it("fails only the file whose item in the batch is of a kind this client does not know", async () => {
    const newer: Fault = async (call) => {
      if (call.label !== "POST /complete-batch") return undefined;
      const { results } = await (await call.forward(call.init)).json();
      return Response.json({
        results: results.map((item: { file?: { name?: string } }) =>
          item.file?.name === "1.txt" ? { kind: "deferred" } : item,
        ),
      });
    };
    const { client, count } = setup({ maxBatchSize: 2, flushDelayMs: NEVER_MS }, newer);
    const { data } = await client.upload("notes", notesOf(2));
    const [first, second] = data?.files ?? [];

    expect({
      first: first?.status === "failed" && first.error.code,
      second: second?.status,
      aborts: count("POST /abort"),
    }).toEqual({ first: "SERVER_ERROR", second: "done", aborts: 0 });
  });

  it("fails every file of a call answered with another number of results and aborts none, so retry() completes them", async () => {
    const short: Fault = async (call) => {
      if (call.label !== "POST /complete-batch" || call.nth > 1) return undefined;
      const { results } = await (await call.forward(call.init)).json();
      return Response.json({ results: results.slice(1) });
    };
    const { client, count } = setup({ maxBatchSize: 2, flushDelayMs: NEVER_MS }, short);
    const job = client.start("notes", notesOf(2));
    const first = await job.done;
    const aborts = count("POST /abort");
    const { error } = await job.retry();

    expect({
      first: first.data?.files.map((file) => file.status === "failed" && file.error.code),
      aborts,
      error,
      asked: count("POST /upload"),
    }).toEqual({ first: ["SERVER_ERROR", "SERVER_ERROR"], aborts: 0, error: null, asked: 1 });
  });
});
