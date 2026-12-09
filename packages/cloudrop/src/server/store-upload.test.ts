import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudropError, fail } from "../errors.ts";
import type { FileTicket, UploadResponse } from "../protocol/types.ts";
import { MiB } from "../rules.ts";
import { memoryStore } from "../testing/memory-store.ts";
import { tokenPayload } from "../testing/server-fixture.ts";
import { DEADLINE, NOW, owned, storeFixture } from "../testing/store-fixture.ts";
import type { AbortContext, CloudropPlugin } from "./plugins.ts";
import { route } from "./route.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const png = (size: number, name = "a.png") => ({ name, size, type: "image/png" });

function recorder(calls: AbortContext[]): CloudropPlugin {
  return { id: "recorder", server: { onAbort: (context) => void calls.push(context) } };
}

async function upload(
  fixture: ReturnType<typeof storeFixture>,
  files: unknown[],
  idempotencyKey?: string,
): Promise<FileTicket[]> {
  const response = await fixture.post("upload", { route: "owned", files, idempotencyKey });
  expect(response.status).toBe(200);
  return ((await response.json()) as UploadResponse).files;
}

/** A row as /upload writes it, before anything else touches it. */
function pendingRow(ticket: FileTicket & { id: string; key: string }, file: { name: string; size: number }) {
  return {
    id: ticket.id,
    route: "owned",
    key: ticket.key,
    owner: "u1",
    status: "pending",
    name: file.name,
    type: "image/png",
    size: file.size,
    uploadId: null,
    metadata: null,
    fileMetadata: null,
    result: null,
    claim: null,
    claimedAt: null,
    expiresAt: DEADLINE,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: null,
    endedAt: null,
    cleanedAt: null,
    confirmRetryUntil: null,
    requestKey: null,
  };
}

/** The refusal of a file of `size` bytes under a quota of `limit`: the details let an app word it (M14-F1). */
const quotaReached = (limit: number, size: number) => ({
  kind: "rejected",
  error: {
    code: "QUOTA_EXCEEDED",
    message: "Your storage limit is reached. Delete some files or ask for more space, then try again.",
    retryable: false,
    details: { reason: "quota_exceeded", limit, actual: size, unit: "bytes", scope: "account" },
  },
});

describe("POST /upload with a store", () => {
  it("writes a pending row per accepted file, reserves its bytes for the owner and marks the token stored", async () => {
    const fixture = storeFixture({ owned });
    const [first, refused, second] = await upload(fixture, [png(10), { name: "x", size: 1, type: "bad" }, png(20)]);
    if (first?.kind !== "single" || second?.kind !== "single") throw new Error("expected two single tickets");
    expect(refused?.kind).toBe("rejected");
    expect(await fixture.store.raw.files()).toEqual(
      [pendingRow(first, png(10)), pendingRow(second, png(20))].toSorted((a, b) => (a.id < b.id ? -1 : 1)),
    );
    expect(await fixture.store.raw.usage()).toEqual([
      {
        owner: "u1",
        reservedBytes: 30,
        activeBytes: 0,
        files: 0,
        eraseRequestedAt: null,
        erasedAt: null,
        updatedAt: NOW,
      },
    ]);
    expect(tokenPayload(first.token).stored).toBe(true);
  });

  it("lets a retry with the same idempotencyKey replace an attempt whose answer was lost, near the quota", async () => {
    const fixture = storeFixture({ owned }, { quota: () => 15 * MiB, multipartThreshold: 0 });
    const key = "0f8e3c2a-5b7d-4e1f-9a6c-2d4b8e0f1a3c";
    // The client never read this answer: its deadline passed, or the connection dropped on the way back.
    const [lost] = await upload(fixture, [png(9 * MiB, "big.png")], key);
    const [retried] = await upload(fixture, [png(9 * MiB, "big.png")], key);
    const [other] = await upload(fixture, [png(9 * MiB, "big.png")], "another-key-0000000000");
    if (lost?.kind !== "multipart" || retried?.kind !== "multipart") throw new Error("expected two multipart tickets");
    expect(other).toEqual(quotaReached(15 * MiB, 9 * MiB));
    expect(
      (await fixture.store.raw.files()).map(({ id, status, endedAt, cleanedAt, requestKey }) => ({
        id,
        status,
        endedAt,
        cleanedAt,
        requestKey,
      })),
    ).toEqual(
      [
        { id: lost.id, status: "aborted", endedAt: NOW, cleanedAt: null, requestKey: key },
        { id: retried.id, status: "pending", endedAt: null, cleanedAt: null, requestKey: key },
      ].toSorted((a, b) => (a.id < b.id ? -1 : 1)),
    );
    expect((await fixture.cloudrop.api.usage("u1")).data).toEqual({
      reservedBytes: 9 * MiB,
      activeBytes: 0,
      files: 0,
      erasure: null,
    });
  });

  it("refuses each file over the owner's quota, exact to the byte, and tells only the plugins of refused files", async () => {
    const calls: AbortContext[] = [];
    const asked: string[] = [];
    const fixture = storeFixture(
      { owned },
      {
        plugins: [recorder(calls)],
        quota: (owner) => {
          asked.push(owner);
          return 1500;
        },
      },
    );
    const [first, second, third] = await upload(fixture, [png(1000), png(501), png(500)]);
    expect([first?.kind, second, third?.kind]).toEqual(["single", quotaReached(1500, 501), "single"]);
    expect(asked).toEqual(["u1"]);
    expect((await fixture.store.raw.files()).map((row) => row.size).toSorted()).toEqual([1000, 500]);
    expect(await fixture.cloudrop.api.usage("u1")).toEqual({
      data: { reservedBytes: 1500, activeBytes: 0, files: 0, erasure: null },
      error: null,
    });
    expect(calls.map(({ file, reason }) => ({ size: file.size, reason }))).toEqual([{ size: 501, reason: "rejected" }]);
  });

  it("refuses every file, retryably, signs nothing and logs why when the quota lookup throws", async () => {
    const calls: AbortContext[] = [];
    const logged = new Error("plans service down");
    const fixture = storeFixture(
      { owned },
      { plugins: [recorder(calls)], quota: () => Promise.reject(logged), multipartThreshold: 0 },
    );
    const tickets = await upload(fixture, [png(10), png(9 * MiB)]);
    const message = "The server could not check your storage limit. Try again in a moment.";
    const refusal = { kind: "rejected", error: { code: "SERVER_ERROR", message, retryable: true } };
    expect(tickets).toEqual([refusal, refusal]);
    expect([await fixture.store.raw.files(), fixture.fake.pendingUploads()]).toEqual([[], 0]);
    expect(calls.map((call) => call.reason)).toEqual(["failed", "failed"]);
    expect(fixture.logger.errors).toEqual([
      { message: 'cloudrop: the quota lookup failed for an upload on route "owned".', error: logged },
    ]);
  });

  it("refuses every file, retryably, and creates no upload when the store cannot write the rows", async () => {
    const calls: AbortContext[] = [];
    const store = memoryStore();
    const fixture = storeFixture({ owned }, { store, plugins: [recorder(calls)], multipartThreshold: 0 });
    store.injectFailure("reserve", 1);
    const tickets = await upload(fixture, [png(9 * MiB), png(10)]);
    const refusal = {
      kind: "rejected",
      error: {
        code: "SERVER_ERROR",
        message: "The server could not reach its upload records. Try again in a moment.",
        retryable: true,
      },
    };
    expect(tickets).toEqual([refusal, refusal]);
    expect([await store.raw.files(), await store.raw.usage(), fixture.fake.pendingUploads()]).toEqual([[], [], 0]);
    expect(calls.map((call) => call.reason)).toEqual(["failed", "failed"]);
    expect(fixture.logger.errors.map((entry) => entry.message)).toEqual([
      'cloudrop: the store failed to reserve the files of an upload on route "owned".',
    ]);
  });

  it("writes rows without an owner, counts no usage and asks no quota when the route defines no owner", async () => {
    const anyone = route({ accept: "*/*", maxSize: "1GB", authorize: () => ({}) });
    const quota = vi.fn(() => 0);
    const fixture = storeFixture({ anyone }, { quota });
    const response = await fixture.post("upload", { route: "anyone", files: [png(10)] });
    expect(((await response.json()) as UploadResponse).files[0]?.kind).toBe("single");
    expect([(await fixture.store.raw.files())[0]?.owner, await fixture.store.raw.usage(), quota.mock.calls]).toEqual([
      null,
      [],
      [],
    ]);
  });

  it("leaves the first attempt pending when /upload reuses its idempotencyKey on a route without owner", async () => {
    const anyone = route({ accept: "*/*", maxSize: "1GB", authorize: () => ({}) });
    const fixture = storeFixture({ anyone });
    // On such a route every row is owner-less, so a reused key could otherwise end other users' uploads.
    const ask = { route: "anyone", files: [png(10)], idempotencyKey: "app-upload-request" };
    await fixture.post("upload", ask);
    await fixture.post("upload", ask);
    expect((await fixture.store.raw.files()).map(({ status }) => status)).toEqual(["pending", "pending"]);
  });
});

describe("POST /upload with a store: files that cannot start", () => {
  it("ends the row failed and releases its bytes when the storage cannot start the upload", async () => {
    const { storage } = storeFixture({ owned });
    const store = memoryStore();
    const fixture = storeFixture(
      { owned },
      {
        store,
        multipartThreshold: 0,
        storage: {
          ...storage,
          createMultipart: async () =>
            fail(new CloudropError("STORAGE_ERROR", "R2 answered 500.", { retryable: true })),
        },
      },
    );
    const [ticket] = await upload(fixture, [png(9 * MiB)]);
    expect(ticket?.kind).toBe("rejected");
    expect((await store.raw.files()).map((row) => row.status)).toEqual(["failed"]);
    expect(await store.usage("u1")).toEqual({ reservedBytes: 0, activeBytes: 0, files: 0, erasure: null });
  });
});
