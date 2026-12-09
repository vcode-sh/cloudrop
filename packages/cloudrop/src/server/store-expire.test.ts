// Contract: M14-S10 and M14-S11. A file's first failed completion starts the route's `confirmationRetryWindowMs`; once
// it has passed, a /complete, a /complete-batch or the sweep ends the upload as expired without waiting for its token,
// and `api.expireUpload` does the same on demand. Only a pending row ends, and only its own object is removed.
// Oracle: the row's status and deadline, the owner's reserved bytes, the bucket, and what the plugins and onEvent heard.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { complete, completeBatch } from "../testing/complete-fixture.ts";
import { gate, hello, leaseStore, NOW, storeFixture, TEXT } from "../testing/store-fixture.ts";
import type { CloudropServerEvent } from "./events.ts";
import type { CloudropPlugin } from "./plugins.ts";
import { route } from "./route.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const WINDOW = 60_000;
const later = (ms: number) => new Date(NOW.getTime() + ms);
const cancelled = {
  code: "UPLOAD_EXPIRED",
  message: "This upload was cancelled or has expired. Start it again.",
  retryable: false,
};

/** A lease-mode server whose "files" route has a one-minute retry window and an onComplete that runs `hook`. */
function windowed(hook: () => unknown = () => null) {
  const heard: unknown[] = [];
  const witness: CloudropPlugin = {
    id: "witness",
    server: { onAbort: ({ reason, file, auth }) => void heard.push([reason, file.name, auth]) },
  };
  const files = route(
    { accept: "*/*", maxSize: "1GB", confirmationRetryWindowMs: WINDOW, authorize: () => ({ userId: "u1" }) },
    { owner: ({ userId }) => userId, onComplete: hook },
  );
  const events: CloudropServerEvent[] = [];
  const fixture = storeFixture(
    { files },
    { store: leaseStore(), plugins: [witness], multipartThreshold: 1024, onEvent: (event) => void events.push(event) },
  );
  const row = async (id: string) => {
    const file = (await fixture.store.raw.files()).find((one) => one.id === id);
    return [file?.status, file?.confirmRetryUntil];
  };
  const aborted = () => events.filter((event) => event.type === "upload.aborted");
  return { fixture, heard, row, aborted };
}

const failing = () => {
  throw new Error("database down");
};

describe("confirmationRetryWindowMs", () => {
  it("starts at a file's first failed completion and is not moved by the next one", async () => {
    const { fixture, row } = windowed(failing);
    const ticket = await fixture.single("files", TEXT);
    // Not uploaded yet: a failed completion all the same.
    await complete(fixture, ticket.token);
    expect(await row(ticket.id)).toEqual(["pending", later(WINDOW)]);
    await fixture.send(ticket.put, hello);
    vi.setSystemTime(later(30_000));
    expect((await complete(fixture, ticket.token)).status).toBe(500);
    expect(await row(ticket.id)).toEqual(["pending", later(WINDOW)]);
  });

  it("is not started by a request that loses the claim to another one completing the file", async () => {
    const verifying = gate();
    const completing = gate();
    let checks = 0;
    // The first request stops after it read the row and verified the file, so the second one takes the claim first.
    const slow: CloudropPlugin = {
      id: "slow",
      server: {
        afterVerify: async () => {
          if (++checks === 1) await verifying.pass();
          return undefined;
        },
      },
    };
    const files = route(
      { accept: "*/*", maxSize: "1GB", confirmationRetryWindowMs: WINDOW, authorize: () => ({ userId: "u1" }) },
      { owner: ({ userId }) => userId, onComplete: () => completing.pass() },
    );
    const fixture = storeFixture({ files }, { store: leaseStore(), plugins: [slow] });
    const ticket = await fixture.single("files", TEXT);
    await fixture.send(ticket.put, hello);
    const late = complete(fixture, ticket.token);
    await verifying.arrived;
    const winner = complete(fixture, ticket.token);
    await completing.arrived;
    verifying.open();
    expect((await late).body.error).toEqual({
      code: "SERVER_ERROR",
      message: "Another request is completing this upload. Try again in a moment.",
      retryable: true,
    });
    expect((await fixture.store.raw.files())[0]?.confirmRetryUntil).toBeNull();
    completing.open();
    expect((await winner).status).toBe(200);
  });

  it.for([
    { name: "/complete", batch: false },
    { name: "/complete-batch", batch: true },
  ])("ends the upload as expired at the next $name once it has passed, and removes its object", async ({ batch }) => {
    const { fixture, heard, row, aborted } = windowed(failing);
    const ticket = await fixture.single("files", TEXT);
    await fixture.send(ticket.put, hello);
    await complete(fixture, ticket.token);
    // Exactly at the deadline the file may still be tried; one millisecond later it may not.
    vi.setSystemTime(later(WINDOW));
    expect((await complete(fixture, ticket.token)).status).toBe(500);
    vi.setSystemTime(later(WINDOW + 1));
    const error = batch
      ? (await completeBatch(fixture, [ticket.token])).results?.[0]
      : (await complete(fixture, ticket.token)).body.error;
    expect(error).toEqual(batch ? { kind: "failed", error: cancelled } : cancelled);
    expect({
      row: await row(ticket.id),
      reserved: (await fixture.store.usage("u1")).reservedBytes,
      stored: fixture.fake.keys(),
      heard,
      aborted: aborted(),
    }).toEqual({
      row: ["expired", later(WINDOW)],
      reserved: 0,
      stored: [],
      // The token is at hand, so the plugins get its authorize snapshot.
      heard: [["expired", "hello.txt", { userId: "u1" }]],
      aborted: [{ type: "upload.aborted", route: "files", fileId: ticket.id, reason: "expired" }],
    });
  });

  it("is ended by the sweep too, before its token expires, and the plugins are told without a token", async () => {
    const { fixture, heard, row } = windowed(failing);
    const ticket = await fixture.single("files", TEXT);
    await fixture.send(ticket.put, hello);
    await complete(fixture, ticket.token);
    const idle = await fixture.single("files", TEXT);
    // An hour, the sweep's grace, after the deadline: 23 hours before either token expires.
    vi.setSystemTime(later(WINDOW + 3_600_001));
    const swept = await fixture.cloudrop.api.sweep();
    expect([swept.data?.expired, await row(ticket.id), fixture.fake.keys(), heard]).toEqual([
      1,
      ["expired", later(WINDOW)],
      [],
      [["expired", "hello.txt", null]],
    ]);
    // An upload whose completion never failed is left to its token.
    expect((await fixture.cloudrop.api.file(idle.id)).data?.status).toBe("pending");
  });
});

describe("api.expireUpload", () => {
  it("ends a pending upload now: its bytes are released and its open multipart upload aborted", async () => {
    const { fixture, heard, aborted } = windowed();
    const ticket = await fixture.multipart("files", { name: "big.bin", size: 4096, type: "application/octet-stream" });
    expect(fixture.fake.pendingUploads()).toBe(1);
    const first = await fixture.cloudrop.api.expireUpload(ticket.id);
    const again = await fixture.cloudrop.api.expireUpload(ticket.id);
    expect([first.data, again.data]).toEqual([
      { id: ticket.id, expired: true },
      { id: ticket.id, expired: false },
    ]);
    expect({
      status: (await fixture.cloudrop.api.file(ticket.id)).data?.status,
      reserved: (await fixture.store.usage("u1")).reservedBytes,
      open: fixture.fake.pendingUploads(),
      heard,
      aborted: aborted(),
      complete: (await complete(fixture, ticket.token)).body.error,
    }).toEqual({
      status: "expired",
      reserved: 0,
      open: 0,
      heard: [["expired", "big.bin", null]],
      aborted: [{ type: "upload.aborted", route: "files", fileId: ticket.id, reason: "expired" }],
      complete: cancelled,
    });
  });

  it("leaves a completed file alone, and an id without a row", async () => {
    const { fixture, heard } = windowed();
    const ticket = await fixture.single("files", TEXT);
    await fixture.send(ticket.put, hello);
    await complete(fixture, ticket.token);
    const kept = await fixture.cloudrop.api.expireUpload(ticket.id);
    const unknown = await fixture.cloudrop.api.expireUpload("01JD0000000000000000000000");
    expect([kept.data?.expired, unknown.data?.expired, fixture.fake.keys().length, heard]).toEqual([
      false,
      false,
      1,
      [],
    ]);
  });
});
