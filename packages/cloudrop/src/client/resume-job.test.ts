// Contract: resume spec §2 and §3.4 with the plan audit's C2, through the real client after a simulated reload:
// aborting a resumed job sends /abort with the record's token and lets the record and the lock go. In the page that
// holds an upload's ticket, a failed file or a resume() running, resume() of it is UPLOAD_IN_USE, and once that page
// gives the ticket up, NOT_FOUND.
// Oracle: the requests the fixture saw and the bodies it read, what the fake IndexedDB holds, and the locks the fake
// LockManager holds.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorResponse } from "../testing/fake-r2/responses.ts";
import {
  bodiesOf,
  fourParts,
  gate,
  lockOf,
  nth,
  partThree,
  persistFixture,
  reloaded,
} from "../testing/persist-fixture.ts";
import type { UploadRecord } from "./records.ts";

beforeEach(() => {
  // Every backoff wait becomes 0 ms.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a resumed job sending its missing parts", () => {
  it("abort() sends /abort with the record's token, and lets the record and the lock go", async () => {
    const aborts = bodiesOf("POST /abort");
    const third = gate(nth("PUT part 3", 2));
    const setup = await reloaded(gate(partThree), aborts.fault, third.fault);
    const job = setup.client.resume(setup.upload, fourParts());
    await third.reached;
    await setup.drained();
    const whileSent = { stored: Object.keys(setup.db.stored()), locks: setup.locks.held() };
    job.abort();
    const { data } = await job.done;
    await setup.drained();
    const [ticket] = setup.issued;

    expect({
      whileSent,
      status: data?.files[0]?.status,
      sent: setup.sent(),
      aborted: aborts.bodies,
      stored: setup.db.stored(),
      locks: setup.locks.held(),
    }).toEqual({
      whileSent: { stored: [ticket?.id], locks: [lockOf(ticket?.id)] },
      status: "aborted",
      sent: ["POST /complete", "POST /sign", "PUT part 3", "POST /abort"],
      aborted: [{ token: ticket?.token }],
      stored: {},
      locks: [],
    });
  });
});

describe("in the page that holds the upload's ticket (audit C2)", () => {
  it("a second resume() of one upload while the first runs is UPLOAD_IN_USE, and sends nothing", async () => {
    const setup = await reloaded(gate(partThree));
    const first = setup.client.resume(setup.upload, fourParts());
    const second = setup.client.resume(setup.upload, fourParts());
    const [one, two] = await Promise.all([first.done, second.done]);
    await setup.drained();

    expect({ first: one.data?.files[0]?.status, second: two.error?.code, sent: setup.sent() }).toEqual({
      first: "done",
      second: "UPLOAD_IN_USE",
      sent: ["POST /complete", "POST /sign", "PUT part 3", "PUT part 4", "POST /complete"],
    });
  });

  it("resume() of a failed file it keeps is UPLOAD_IN_USE; once abort() gave the ticket up, NOT_FOUND", async () => {
    const setup = persistFixture({
      fault: (call) => (call.label === "PUT part 2" ? errorResponse(400, "InvalidArgument", "Invalid.") : undefined),
    });
    const started = setup.client.start("files", fourParts());
    await started.done;
    await setup.drained();
    // resumable() leaves out an upload this page holds (M4-F22): the record is read from the store.
    const [record] = Object.values(setup.db.stored()) as UploadRecord[];
    if (!record) throw new Error("The failed file left no record.");
    const { id, route, name, size, type, lastModified, expiresAt } = record;
    const upload = { id, route, name, size, type, lastModified, expiresAt };
    const sent = setup.from();
    const inUse = (await setup.client.resume(upload, fourParts()).done).error?.code;
    // The refused resume did not hold it: the failed file still does, so it stays out of the list (M4-F22).
    const listedWhileKept = (await setup.client.resumable()).data;
    started.files[0]?.abort();
    await setup.drained();
    const afterAbort = setup.from();
    const gone = (await setup.client.resume(upload, fourParts()).done).error?.code;

    expect({ inUse, listedWhileKept, sentMeanwhile: sent(), gone, sentAfterAbort: afterAbort() }).toEqual({
      inUse: "UPLOAD_IN_USE",
      listedWhileKept: [],
      sentMeanwhile: ["POST /abort"],
      gone: "NOT_FOUND",
      sentAfterAbort: [],
    });
  });
});
