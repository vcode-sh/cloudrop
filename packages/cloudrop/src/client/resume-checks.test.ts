// Contract: resume spec §2.1, §3.3 and §3.6 with rulings M3-U72 and M3-U76 and the plan audit's I7, through the real
// client after a simulated reload. resume() refuses, before any request and leaving the record as it was, a record of
// another namespace, a different file, an unreadable store and an upload another tab holds; a cancel while it checks
// ends it ABORTED the same way, and retry() of a refused resume() checks again once the transient blocker clears.
// Oracle: what the fake IndexedDB holds, the locks the fake LockManager holds, the requests the fixture saw and literal
// error codes/messages.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  edgeHash,
  FOUR_PARTS,
  fourParts,
  gate,
  LAST_MODIFIED,
  lockOf,
  partThree,
  reloaded,
} from "../testing/persist-fixture.ts";
import { offsetBytes } from "../testing/storage-contract.ts";

const TYPE = "application/octet-stream";
/** A resumed upload whose parts 1 and 2 landed before the reload: the probe, then parts 3 and 4. */
const RESUMED = ["POST /complete", "POST /sign", "PUT part 3", "PUT part 4", "POST /complete"];
const BROWSER_STORAGE_ERROR = {
  code: "BROWSER_STORAGE_ERROR",
  message:
    "The browser's storage for unfinished uploads could not be read or written. Uploads still work; resuming after a reload may not.",
};
const NOT_FOUND = {
  code: "NOT_FOUND",
  message: "This upload can no longer be resumed: it finished, was cancelled or expired. Start it again.",
};
const NOT_SAME_FILE = {
  code: "INVALID_INPUT",
  message: "This is not the file the upload started with. Pick the same file again to resume it.",
};
const brief = (error: { code: string; message: string } | null) =>
  error && { code: error.code, message: error.message };

beforeEach(() => {
  // Every backoff wait becomes 0 ms.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("resume() refuses before any request, leaving the record as it was", () => {
  /** A record left by a reload, the new client, and what resume() of it with `file` ends with. */
  async function refusal(file: File, change: (setup: Awaited<ReturnType<typeof reloaded>>) => void = () => {}) {
    const setup = await reloaded(gate(partThree));
    const before = setup.db.stored();
    change(setup);
    const job = setup.client.resume(setup.upload, file);
    const { data, error } = await job.done;
    await setup.drained();
    return {
      data,
      error: brief(error),
      status: job.getSnapshot().files[0]?.status,
      sent: setup.sent(),
      unchanged: JSON.stringify(setup.db.stored()) === JSON.stringify(before),
      locks: setup.locks.held(),
    };
  }

  it("NOT_FOUND for a record of another namespace", async () => {
    expect(
      await refusal(fourParts(), (setup) => {
        setup.client = setup.reload({ namespace: "user-12" });
      }),
    ).toEqual({
      data: null,
      error: NOT_FOUND,
      status: "failed",
      sent: [],
      unchanged: true,
      locks: [],
    });
  });

  it("INVALID_INPUT for a different first byte, every fact equal", async () => {
    const bytes = offsetBytes(FOUR_PARTS);
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    const file = new File([bytes], "b.bin", { lastModified: LAST_MODIFIED, type: TYPE });

    expect(await refusal(file)).toEqual({
      data: null,
      error: NOT_SAME_FILE,
      status: "failed",
      sent: [],
      unchanged: true,
      locks: [],
    });
  });
});

describe("while resume() checks (audit I7)", () => {
  it("its one file is queued under the client's next id; a cancel then ends it ABORTED, sending nothing", async () => {
    const setup = await reloaded(gate(partThree));
    // The file match's hash answers only after the cancel, with the right digest: the lock is then taken, and let go.
    const hashed = Promise.withResolvers<ArrayBuffer>();
    vi.mocked(crypto.subtle.digest).mockImplementationOnce(() => hashed.promise);
    const before = setup.db.stored();
    const job = setup.client.resume(setup.upload, fourParts());
    const checking = { ids: job.files.map(({ id }) => id), status: job.getSnapshot().files[0]?.status };
    job.abort();
    hashed.resolve(Uint8Array.from(Buffer.from(edgeHash(FOUR_PARTS), "hex")).buffer);
    const { data, error } = await job.done;
    await setup.drained();

    expect({
      checking,
      data,
      error: brief(error),
      status: job.getSnapshot().files[0]?.status,
      sent: setup.sent(),
      stored: setup.db.stored(),
      locks: setup.locks.held(),
    }).toEqual({
      checking: { ids: ["1"], status: "queued" },
      data: null,
      error: { code: "ABORTED", message: "The upload was cancelled. Start it again to upload the file." },
      status: "aborted",
      sent: [],
      stored: before,
      locks: [],
    });
  });
});

// Before the fix a retry asked /upload with the job's placeholder route "resume" (final review I1).
describe("retry() of a resume() that a check refused checks again (M3-U90)", () => {
  it("resumes after BROWSER_STORAGE_ERROR once the browser's storage reads again", async () => {
    const setup = await reloaded(gate(partThree));
    setup.db.failNext("UnknownError");
    const job = setup.client.resume(setup.upload, fourParts());
    const first = brief((await job.done).error);
    const { data, error } = await job.retry();
    await setup.drained();

    expect({ first, retried: data?.files[0]?.status, error, sent: setup.sent(), stored: setup.db.stored() }).toEqual({
      first: BROWSER_STORAGE_ERROR,
      retried: "done",
      error: null,
      sent: RESUMED,
      stored: {},
    });
  });

  it("is UPLOAD_IN_USE again while another tab holds the upload, and the file's retry() resumes once it lets go", async () => {
    const setup = await reloaded(gate(partThree));
    const letGo = setup.locks.holdElsewhere(lockOf(setup.upload.id));
    const job = setup.client.resume(setup.upload, fourParts());
    await job.done;
    const [file] = job.files;
    const held = await file?.retry();
    letGo();
    const resumed = await file?.retry();
    await setup.drained();

    expect({
      held: held?.status === "failed" && held.error.code,
      resumed: resumed?.status,
      sent: setup.sent(),
      locks: setup.locks.held(),
    }).toEqual({ held: "UPLOAD_IN_USE", resumed: "done", sent: RESUMED, locks: [] });
  });
});
