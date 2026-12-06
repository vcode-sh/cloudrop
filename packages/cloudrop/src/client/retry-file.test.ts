// Contract: spec §4.7 and rulings M3-U30, M3-U31, M3-U34 to M3-U37 through the real client: retry() of a failed file
// reuses its ticket when a new attempt with it can succeed, re-sending only the parts that had not landed and keeping
// the key and the bytes counted; after a refusal only a new upload fixes, it asks /upload for a new ticket (new key,
// bytes from 0), one /upload for every file of job.retry(). A file that has not failed is left as it is, and a listener
// that retries inside a retry's status change never runs a file twice (M3-U59). Oracle: the requests the fixture saw,
// the keys the server issued, and the objects the fake bucket holds.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCloudropClient, type FileOutcome } from "../client.ts";
import { MiB } from "../rules.ts";
import { allowAnyone, route, unauthorized } from "../server/route.ts";
import { clientFixture, type Fault } from "../testing/client-fixture.ts";
import { errorResponse } from "../testing/fake-r2/responses.ts";
import { offsetBytes } from "../testing/storage-contract.ts";

const files = route({ accept: "*/*", maxSize: "100MB", authorize: allowAnyone });
const members = route({
  accept: "*/*",
  maxSize: "100MB",
  authorize: ({ request }) => (request.headers.get("x-user") ? {} : unauthorized("Sign in to upload files.")),
});

/** Every ticket /upload answered, in order: its key. */
interface Issued {
  key: string;
}

/** A client on the fake bucket; /upload is forwarded and its tickets kept in `issued`, `fault` answers the rest. */
function setup(fault: Fault = () => undefined) {
  const issued: Issued[] = [];
  const fixture = clientFixture(
    { files, members },
    {
      multipartThreshold: "8MB",
      fault: async (call) => {
        if (call.label !== "POST /upload") return fault(call);
        const answer = (await fault(call)) ?? (await call.forward(call.init));
        issued.push(...((await answer.clone().json()).files ?? []));
        return answer;
      },
    },
  );
  const client = createCloudropClient({ basePath: fixture.basePath, fetch: fixture.fetch });
  /** The requests sent from now on. */
  const from = () => {
    const start = fixture.requests.length;
    return () => fixture.requests.slice(start);
  };
  return { fixture, issued, client, from };
}

const fileOf = (size: number, name = "a.bin") =>
  new File([offsetBytes(size)], name, { type: "application/octet-stream" });
/** Three parts of the 8 MiB plan: 8 MiB, 8 MiB and 5 bytes. */
const threeParts = () => fileOf(16 * MiB + 5);
const twoParts = () => fileOf(8 * MiB + 5);
const storageDown = () => errorResponse(500, "InternalError", "We encountered an internal error. Please try again.");
const keyOf = (outcome: FileOutcome<unknown> | undefined) =>
  outcome?.status === "done" ? outcome.result.file.key : null;

beforeEach(() => {
  // Every backoff wait becomes 0 ms.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("retry with the file's ticket", () => {
  it("re-sends only the part that ran out of attempts and completes under the same key, keeping the bytes", async () => {
    let failing = true;
    const { fixture, issued, client, from } = setup(({ label }) =>
      failing && label === "PUT part 3" ? storageDown() : undefined,
    );
    const job = client.start("files", threeParts());
    const first = await job.done;
    failing = false;
    const sent = from();
    const retried = job.files[0]?.retry();
    const bytesAtRetry = job.getSnapshot().files[0]?.bytes;
    const outcome = await retried;
    const key = keyOf(outcome);
    expect({
      first: first.error?.code,
      bytesAtRetry,
      sent: sent(),
      sameKey: key === issued[0]?.key,
      stored: key && (await fixture.server.storage.head(key)).data?.size,
    }).toEqual({
      first: "STORAGE_ERROR",
      bytesAtRetry: 16 * MiB,
      sent: ["PUT part 3", "POST /complete"],
      sameKey: true,
      stored: 16 * MiB + 5,
    });
  });

  it("repairs again a file that failed with PARTS_MISSING after its two repair rounds (M3-U50)", async () => {
    // The bucket says it stored part 2 and keeps nothing: on the first send, on both repairs and on the retry's send.
    const { client, from } = setup(({ label, nth }) =>
      label === "PUT part 2" && nth <= 4 ? new Response(null, { status: 200 }) : undefined,
    );
    const job = client.start("files", twoParts());
    const first = await job.done;
    const sent = from();
    const outcome = await job.files[0]?.retry();
    expect({ first: first.error?.code, sent: sent(), outcome: outcome?.status }).toEqual({
      first: "PARTS_MISSING",
      // The retry's own repair round: the retry starts counting repairs from 0 again.
      sent: ["PUT part 2", "POST /complete", "PUT part 2", "POST /complete"],
      outcome: "done",
    });
  });
});

describe("retry with a new ticket", () => {
  it("asks /upload again and starts over under a new key when the bucket refused the part's signature", async () => {
    let failing = true;
    const { client, issued, from } = setup(({ label }) =>
      failing && label === "PUT part 2"
        ? errorResponse(403, "SignatureDoesNotMatch", "Signature mismatch.")
        : undefined,
    );
    const job = client.start("files", twoParts());
    const first = await job.done;
    const bytesBefore = job.getSnapshot().files[0]?.bytes;
    failing = false;
    const sent = from();
    const retried = job.files[0]?.retry();
    const bytesAtRetry = job.getSnapshot().files[0]?.bytes;
    const key = keyOf(await retried);
    expect({
      first: first.error?.code,
      bytes: [bytesBefore, bytesAtRetry],
      sent: sent().sort(),
      newKey: key !== null && key === issued[1]?.key && key !== issued[0]?.key,
    }).toEqual({
      first: "UPLOAD_REJECTED",
      // A new upload has stored nothing: its bytes start from 0 (M3-U36).
      bytes: [8 * MiB, 0],
      // The /abort gives the first ticket up, so its part and its reservation do not stay behind (M11-R89).
      sent: ["POST /abort", "POST /complete", "POST /upload", "PUT part 1", "PUT part 2"],
      newKey: true,
    });
  });

  it("asks one /upload for every file of a job the server refused, once the user signs in (M3-U34)", async () => {
    let signedIn = false;
    const { client, from } = setup(({ label, init, forward }) =>
      signedIn && label === "POST /upload"
        ? forward({ ...init, headers: { ...init.headers, "x-user": "ada" } })
        : undefined,
    );
    const job = client.start("members", [fileOf(1000, "a.bin"), fileOf(2000, "b.bin")]);
    const first = await job.done;
    signedIn = true;
    const sent = from();
    const { data, error } = await job.retry();
    expect({
      first: [first.data, first.error?.code],
      sent: sent().sort(),
      files: data?.files.map((outcome) => [outcome.name, outcome.status]),
      error,
    }).toEqual({
      first: [null, "UNAUTHORIZED"],
      sent: ["POST /complete", "POST /complete", "POST /upload", "PUT object", "PUT object"],
      files: [
        ["a.bin", "done"],
        ["b.bin", "done"],
      ],
      error: null,
    });
  });
});

describe("retry of a file that has not failed", () => {
  it("resolves at once with the outcome of a done file and sends nothing", async () => {
    const { client, from } = setup();
    const job = client.start("files", fileOf(1000));
    const { data } = await job.done;
    const sent = from();
    const outcome = await job.files[0]?.retry();
    expect({ outcome, status: outcome?.status, sent: sent() }).toEqual({
      outcome: data?.files[0],
      status: "done",
      sent: [],
    });
  });
});

describe("a subscriber that retries during job.retry() (M3-U59)", () => {
  it("runs each file once when the listener retries every failed file", async () => {
    let failing = true;
    const { fixture, client, from } = setup(({ label }) =>
      failing && label === "PUT object" ? storageDown() : undefined,
    );
    const job = client.start("files", [fileOf(1000, "a.bin"), fileOf(2000, "b.bin")]);
    await job.done;
    failing = false;
    job.subscribe(() =>
      job.getSnapshot().files.forEach((file, index) => {
        if (file.status === "failed") void job.files[index]?.retry();
      }),
    );
    const sent = from();
    const { error } = await job.retry();
    const stored = (await fixture.server.storage.list("")).data?.items.length;
    expect({ error, sent: sent().sort(), stored }).toEqual({
      error: null,
      sent: ["POST /complete", "POST /complete", "PUT object", "PUT object"],
      stored: 2,
    });
  });
});
