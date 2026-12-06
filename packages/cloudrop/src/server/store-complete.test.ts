import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MiB } from "../rules.ts";
import { complete } from "../testing/complete-fixture.ts";
import { memoryStore } from "../testing/memory-store.ts";
import { gate, hello, leaseStore, NOW, storeFixture, TEXT } from "../testing/store-fixture.ts";
import type { CloudropPlugin } from "./plugins.ts";
import { route } from "./route.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const authorize = () => ({ userId: "u1" });
const owner = ({ userId }: { userId: string }) => userId;

/** A route whose onComplete counts its runs and returns the count; `hook` replaces its body. */
function counted(hook?: (run: number) => unknown) {
  const runs = { count: 0 };
  const definition = route(
    { accept: "*/*", maxSize: "1GB", authorize },
    {
      owner,
      onComplete: () => {
        runs.count += 1;
        return hook ? hook(runs.count) : { run: runs.count };
      },
    },
  );
  return { definition, runs };
}

/** A lease-mode server with one uploaded single-PUT file, ready to complete. */
async function uploaded(definition: ReturnType<typeof counted>["definition"], options = {}) {
  const fixture = storeFixture({ files: definition }, { store: leaseStore(), ...options });
  const ticket = await fixture.single("files", TEXT);
  await fixture.send(ticket.put, hello);
  return { fixture, ticket };
}

const busy = {
  code: "SERVER_ERROR",
  message: "Another request is completing this upload. Try again in a moment.",
  retryable: true,
};
const unfinished = {
  code: "SERVER_ERROR",
  message: "The file was uploaded, but the server could not finish processing it. Try again in a moment.",
  retryable: true,
};
const cancelled = {
  code: "UPLOAD_EXPIRED",
  message: "This upload was cancelled or has expired. Start it again.",
  retryable: false,
};

describe("POST /complete with a store: once", () => {
  it("runs onComplete once, completes the row and moves the owner's bytes from reserved to active", async () => {
    const { definition, runs } = counted();
    const { fixture, ticket } = await uploaded(definition);
    const first = await complete(fixture, ticket.token);
    expect(first).toEqual({
      status: 200,
      body: {
        file: { id: ticket.id, key: ticket.key, name: "hello.txt", size: 5, type: "text/plain", url: null },
        data: { run: 1 },
      },
    });
    const [row] = await fixture.store.raw.files();
    expect([row?.status, row?.result, row?.completedAt]).toEqual(["completed", '{"run":1}', NOW]);
    expect(await fixture.store.usage("u1")).toEqual({ reservedBytes: 0, activeBytes: 5, files: 1, erasure: null });
    expect(runs.count).toBe(1);
  });

  it("replays the stored answer to a retry without touching storage or running any hook again", async () => {
    let verified = 0;
    const counter: CloudropPlugin = { id: "counter", server: { afterVerify: () => void verified++ } };
    const { definition, runs } = counted();
    const { fixture, ticket } = await uploaded(definition, { plugins: [counter] });
    const first = await complete(fixture, ticket.token);
    const callsBefore = fixture.storageCalls.length;
    expect(await complete(fixture, ticket.token)).toEqual(first);
    expect([fixture.storageCalls.length - callsBefore, runs.count, verified]).toEqual([0, 1, 1]);
  });

  it("replays the stored answer after the token has expired, but refuses an expired upload that never completed", async () => {
    const { definition } = counted();
    const { fixture, ticket } = await uploaded(definition);
    const unfinishedTicket = await fixture.single("files", TEXT);
    const first = await complete(fixture, ticket.token);
    vi.setSystemTime(new Date("2026-11-18T12:00:00Z"));
    expect(await complete(fixture, ticket.token)).toEqual(first);
    expect(await complete(fixture, unfinishedTicket.token)).toEqual({
      status: 410,
      body: {
        error: {
          code: "UPLOAD_EXPIRED",
          message: "This upload expired. Start it again to upload the file.",
          retryable: false,
        },
      },
    });
  });

  it("refuses a revoked upload and one whose row is missing, without touching storage", async () => {
    const { definition, runs } = counted();
    const { fixture, ticket } = await uploaded(definition);
    await fixture.cloudrop.api.revokeUploads("u1");
    // A server with the same secret but another database: the token verifies, the row is not there.
    const elsewhere = storeFixture({ files: definition }, { store: leaseStore() });
    const callsBefore = fixture.storageCalls.length;
    expect((await complete(fixture, ticket.token)).body.error).toEqual(cancelled);
    expect((await complete(elsewhere, ticket.token)).body.error).toEqual(cancelled);
    expect([fixture.storageCalls.length - callsBefore, elsewhere.storageCalls, runs.count]).toEqual([0, [], 0]);
  });
});

describe("POST /complete with a store: failures in onComplete", () => {
  it("hands the row back at once when onComplete throws, so the retry runs it again", async () => {
    const { definition, runs } = counted((run) => {
      if (run === 1) throw new Error("database down");
      return { run };
    });
    const { fixture, ticket } = await uploaded(definition);
    expect((await complete(fixture, ticket.token)).body.error).toEqual(unfinished);
    const [row] = await fixture.store.raw.files();
    expect([row?.status, row?.claim, fixture.logger.errors.map((entry) => entry.message)]).toEqual([
      "pending",
      null,
      ['cloudrop: onComplete failed for route "files".'],
    ]);
    expect((await complete(fixture, ticket.token)).body.data).toEqual({ run: 2 });
    expect(runs.count).toBe(2);
  });

  it("answers a retryable error and logs it when the store fails in claim", async () => {
    const store = memoryStore();
    const { definition } = counted();
    const { fixture, ticket } = await uploaded(definition, { store: leaseStore(store) });
    store.injectFailure("claim", 0);
    expect((await complete(fixture, ticket.token)).body.error).toEqual({
      code: "SERVER_ERROR",
      message: "The server could not reach its upload records. Try again in a moment.",
      retryable: true,
    });
    expect(fixture.logger.errors.map((entry) => entry.message)).toEqual([
      `cloudrop: the store failed to claim file ${ticket.id} on route "files".`,
    ]);
  });
});

describe("POST /complete with a store: overlapping requests", () => {
  it("runs onComplete once when two completions of a multipart upload overlap (M4-F12)", async () => {
    const { definition, runs } = counted();
    const fixture = storeFixture({ files: definition }, { store: leaseStore(), multipartThreshold: 0 });
    const ticket = await fixture.multipart("files", { name: "big.bin", size: 9 * MiB, type: "" });
    for (const part of ticket.parts) {
      const size = part.partNumber === 1 ? ticket.partSize : 9 * MiB - ticket.partSize;
      await fixture.send(part, new Uint8Array(size));
    }
    const answers = await Promise.all([complete(fixture, ticket.token), complete(fixture, ticket.token)]);
    // Depending on how the two interleave, the second is busy or replays the first one's answer (M5-T22).
    const outcomes = answers.map(({ body }) => body.error ?? body.data);
    const either = expect.toBeOneOf([{ run: 1 }, busy]);
    expect(outcomes).toEqual([either, either]);
    expect(outcomes).toContainEqual({ run: 1 });
    expect((await complete(fixture, ticket.token)).body.data).toEqual({ run: 1 });
    expect([runs.count, fixture.logger.errors]).toEqual([1, []]);
  });

  it("answers busy with Retry-After while another request runs onComplete, and logs no error", async () => {
    const paused = gate();
    const { definition, runs } = counted(async (run) => {
      await paused.pass();
      return { run };
    });
    const { fixture, ticket } = await uploaded(definition);
    const first = complete(fixture, ticket.token);
    await paused.arrived;
    const callsBefore = fixture.storageCalls.length;
    const second = await fixture.post("complete", { token: ticket.token });
    expect([second.status, second.headers.get("retry-after"), await second.json()]).toEqual([
      500,
      "2",
      { error: busy },
    ]);
    // The live claim answers before any storage call.
    expect(fixture.storageCalls.length).toBe(callsBefore);
    paused.open();
    expect((await first).body.data).toEqual({ run: 1 });
    expect([runs.count, fixture.logger.errors]).toEqual([1, []]);
  });
});

describe("POST /complete with a store: afterComplete", () => {
  it("runs afterComplete once, after the completion, with the answer's data; a throw is logged and the answer stands", async () => {
    const seen: unknown[] = [];
    const failure = new Error("mail server down");
    const store = memoryStore();
    const notified = route(
      { accept: "*/*", maxSize: "1GB", authorize },
      {
        owner,
        onComplete: () => ({ id: 7 }),
        afterComplete: async ({ userId, file, data }) => {
          seen.push({ userId, size: file.size, data, status: (await store.raw.files())[0]?.status });
          throw failure;
        },
      },
    );
    const fixture = storeFixture({ notified }, { store: leaseStore(store) });
    const ticket = await fixture.single("notified", TEXT);
    await fixture.send(ticket.put, hello);
    expect((await complete(fixture, ticket.token)).body.data).toEqual({ id: 7 });
    expect((await complete(fixture, ticket.token)).body.data).toEqual({ id: 7 });
    expect(seen).toEqual([{ userId: "u1", size: 5, data: { id: 7 }, status: "completed" }]);
    expect(fixture.logger.errors).toEqual([
      { message: 'cloudrop: afterComplete failed for route "notified".', error: failure },
    ]);
  });
});
