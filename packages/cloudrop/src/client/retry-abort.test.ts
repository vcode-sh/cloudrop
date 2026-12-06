// Contract: spec §4.7 and rulings M3-U32, M3-U33 and M3-U38 through the real client: a failed file of start() keeps its
// ticket until abort() ends it aborted with its /abort, or pagehide sends a keepalive /abort for it (leaving running
// and done files alone), after which a retry asks for a new ticket. The caller's signal also cancels a retry and tells
// the server.
// Oracle: the requests the fixture saw, the tokens /upload issued, and the snapshot's statuses.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCloudropClient } from "../client.ts";
import { allowAnyone, route } from "../server/route.ts";
import { clientFixture, type Fault, statuses } from "../testing/client-fixture.ts";
import { errorResponse } from "../testing/fake-r2/responses.ts";
import { pageEvents } from "../testing/page-events.ts";
import { offsetBytes } from "../testing/storage-contract.ts";

const files = route({ accept: "*/*", maxSize: "100MB", authorize: allowAnyone });

/** One /abort as the server received it. */
interface AbortSent {
  token: string;
  keepalive: boolean;
}

/**
 * A client on the fake bucket: `fault` answers every request but /abort, which is forwarded, recorded in `aborts` and
 * its settling kept in `aborted`; the tokens /upload answered are kept in `tokens`.
 */
function setup(fault: Fault = () => undefined) {
  const seen = { tokens: [] as string[], aborts: [] as AbortSent[], aborted: Promise.resolve() };
  const fixture = clientFixture(
    { files },
    {
      fault: async (call) => {
        if (call.label === "POST /abort") {
          seen.aborts.push({ token: JSON.parse(call.init.body as string).token, keepalive: !!call.init.keepalive });
          const answer = call.forward(call.init);
          seen.aborted = answer.then(() => undefined);
          return answer;
        }
        if (call.label !== "POST /upload") return fault(call);
        const answer = (await fault(call)) ?? (await call.forward(call.init));
        const tickets: { token: string }[] = (await answer.clone().json()).files ?? [];
        seen.tokens.push(...tickets.map((ticket) => ticket.token));
        return answer;
      },
    },
  );
  const client = createCloudropClient({ basePath: fixture.basePath, fetch: fixture.fetch });
  return { fixture, seen, client };
}

const fileOf = (size: number, name: string) =>
  new File([offsetBytes(size)], name, { type: "application/octet-stream" });
const storageDown = () => errorResponse(500, "InternalError", "We encountered an internal error. Please try again.");

/** Holds every caller of `pass()` until `release()`; `reached` resolves when the first arrives. */
function gate() {
  let release = () => {};
  const open = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrived = () => {};
  const reached = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const pass = async () => {
    arrived();
    await open;
  };
  return { release, reached, pass };
}

/** A PUT of `size` bytes held until `release()`; `reached` resolves when it arrives. */
function heldPut(size: number) {
  const { release, reached, pass } = gate();
  const hold = async (body: Blob) => {
    if (body.size === size) await pass();
  };
  return { release, reached, hold };
}

beforeEach(() => {
  // Every backoff wait becomes 0 ms.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("abort of a failed file", () => {
  it("ends it aborted and sends the /abort it kept: the job's abort()", async () => {
    const { seen, client } = setup(({ label }) => (label === "PUT object" ? storageDown() : undefined));
    const job = client.start("files", fileOf(1000, "a.bin"));
    const { data } = await job.done;
    const abortsAfterFailure = seen.aborts.length;
    job.abort();
    await seen.aborted;
    const status = statuses(job);
    const retried = await job.files[0]?.retry();
    expect({
      first: data?.files[0]?.status,
      abortsAfterFailure,
      aborts: seen.aborts.map((sent) => sent.token),
      status,
      retried: retried?.status,
    }).toEqual({
      first: "failed",
      abortsAfterFailure: 0,
      aborts: seen.tokens,
      status: ["aborted"],
      retried: "aborted",
    });
  });

  it("cancels a retry when the caller's signal fires during it, and tells the server", async () => {
    let failing = true;
    const put = heldPut(1000);
    const { seen, client } = setup(async ({ label, init }) => {
      if (label !== "PUT object") return undefined;
      if (failing) return storageDown();
      await put.hold(init.body as Blob);
      return undefined;
    });
    const signal = new AbortController();
    const job = client.start("files", fileOf(1000, "a.bin"), { signal: signal.signal });
    await job.done;
    failing = false;
    const retried = job.files[0]?.retry();
    await put.reached;
    signal.abort();
    put.release();
    const outcome = await retried;
    await seen.aborted;
    expect({
      outcome: [outcome?.status, outcome?.status === "done" ? null : outcome?.error.code],
      aborts: seen.aborts.map((sent) => sent.token),
    }).toEqual({ outcome: ["aborted", "ABORTED"], aborts: seen.tokens });
  });
});

describe("pagehide", () => {
  it("sends a keepalive /abort for a failed file only, and a later retry asks for a new ticket (M3-U33)", async () => {
    const page = pageEvents();
    let failing = true;
    const put = heldPut(3000);
    const { seen, client, fixture } = setup(async ({ label, init }) => {
      if (label !== "PUT object") return undefined;
      const { size } = init.body as Blob;
      if (failing && size === 1000) return storageDown();
      await put.hold(init.body as Blob);
      return undefined;
    });
    // a.bin fails, b.bin is done, c.bin uploads while the page hides.
    const job = client.start("files", [fileOf(1000, "a.bin"), fileOf(2000, "b.bin"), fileOf(3000, "c.bin")]);
    await put.reached;
    await vi.waitFor(() => expect(statuses(job)).toEqual(["failed", "done", "uploading"]), { interval: 1 });
    const whileHeld = page.listening();
    page.fire("pagehide");
    const aborts = [...seen.aborts];
    put.release();
    await job.done;
    failing = false;
    const uploadsBefore = seen.tokens.length;
    const retried = await job.files[0]?.retry();
    expect({
      whileHeld,
      aborts,
      retried: retried?.status,
      newTicket: seen.tokens.length === uploadsBefore + 1,
      listening: page.listening(),
      requests: fixture.requests.filter((label) => label === "POST /abort"),
    }).toEqual({
      // c.bin still runs, so connectivity is watched too.
      whileHeld: ["offline", "online", "pagehide"],
      aborts: [{ token: seen.tokens[0], keepalive: true }],
      retried: "done",
      newTicket: true,
      listening: [],
      requests: ["POST /abort"],
    });
  });
});
