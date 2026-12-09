// Contract: chunkSize backpressure bounds open files to `chunkSize * chunkConcurrency`, multi-file cancels batch
// through POST /abort-batch with automatic 404 fallback to POST /abort on 1.0 servers, and FileSnapshot exposes
// fileMetadata while prepareFile/beforeStart carry each file's stable snapshot id.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCloudropClient } from "../client.ts";
import { allowAnyone, route } from "../server/route.ts";
import type { StandardSchema } from "../server/schema.ts";
import { clientFixture, type Fault, serverError } from "../testing/client-fixture.ts";
import { gate } from "../testing/persist-fixture.ts";

const count = (requests: readonly string[], label: string) => requests.filter((r) => r === label).length;

const anyMeta: StandardSchema = {
  "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) },
};
const photos = route(
  { accept: "image/jpeg", maxSize: 64, maxFiles: 100, fileMetadata: anyMeta, authorize: allowAnyone },
  { onComplete: ({ fileMetadata }) => fileMetadata },
);
const photo = (n: number) => new File(["p".repeat(n)], `${n}.jpg`, { type: "image/jpeg" });

beforeEach(() => {
  vi.spyOn(Math, "random").mockReturnValue(0);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("chunkSize backpressure and batched abort", () => {
  it("waits for open chunks to drain before preparing or presigning later chunks, and aborts via /abort-batch", async () => {
    const blockPut = gate((call) => call.label === "PUT object");
    const fixture = clientFixture({ photos }, { fault: blockPut.fault });
    const client = createCloudropClient({
      basePath: fixture.basePath,
      fetch: fixture.fetch,
      persist: false,
      concurrency: 4,
    });
    const prepared: string[] = [];
    const job = client.start("photos", [1, 2, 3, 4, 5, 6].map(photo), {
      chunkSize: 2,
      chunkConcurrency: 2,
      prepareFile: (file, { id }) => {
        prepared.push(`${id}:${file.name}`);
        return { metadata: { id } };
      },
    });
    await vi.waitFor(() => expect(count(fixture.requests, "PUT object")).toBe(4));
    // Give microtasks a turn to prove chunk 3 stays paused while chunks 1 & 2 (4 files) fill the window.
    await Promise.resolve();
    const whileFull = {
      prepared: [...prepared],
      uploads: count(fixture.requests, "POST /upload"),
      snapshotMeta: job
        .getSnapshot()
        .files.slice(0, 2)
        .map((f) => [f.id, f.fileMetadata]),
    };
    job.abort();
    blockPut.open();
    const { error } = await job.done;
    expect({
      whileFull,
      error: error?.code,
      uploads: count(fixture.requests, "POST /upload"),
      abortBatch: count(fixture.requests, "POST /abort-batch"),
      abortSingle: count(fixture.requests, "POST /abort"),
    }).toEqual({
      whileFull: {
        prepared: ["1:1.jpg", "2:2.jpg", "3:3.jpg", "4:4.jpg"],
        uploads: 2,
        snapshotMeta: [
          ["1", { id: "1" }],
          ["2", { id: "2" }],
        ],
      },
      error: "ABORTED",
      uploads: 2,
      abortBatch: 1,
      abortSingle: 0,
    });
  });

  it("falls back from POST /abort-batch 404 to individual POST /abort calls for 1.0 servers", async () => {
    const blockPut = gate((call) => call.label === "PUT object");
    const fault: Fault = (call) =>
      call.label === "POST /abort-batch"
        ? serverError(404, "NOT_FOUND", "There is no cloudrop endpoint at this path.")
        : blockPut.fault(call);
    const fixture = clientFixture({ photos }, { fault });
    const client = createCloudropClient({
      basePath: fixture.basePath,
      fetch: fixture.fetch,
      persist: false,
      batchComplete: true,
    });
    const seenIds: string[] = [];
    const job = client.start("photos", [photo(1), photo(2)], {
      beforeStart: ({ files }) => {
        seenIds.push(...files.map((f) => f.id));
        return files.map((f) => ({ metadata: { id: f.id } }));
      },
    });
    await vi.waitFor(() => expect(count(fixture.requests, "PUT object")).toBe(2));
    job.abort();
    blockPut.open();
    await job.done;
    expect({
      seenIds,
      abortBatch: count(fixture.requests, "POST /abort-batch"),
      abortSingle: count(fixture.requests, "POST /abort"),
    }).toEqual({
      seenIds: ["1", "2"],
      abortBatch: 1,
      abortSingle: 2,
    });
  });
});
