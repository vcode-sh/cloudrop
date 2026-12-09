// Contract: M14-F11 and M14-S8. `onEvent` is told what the server did, with exactly the fields of `CloudropServerEvent`,
// and can never change an answer.
// Oracle: the events one upload's life emits, each compared whole; the clock is fixed, so every duration is 0.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { complete, completeBatch } from "../testing/complete-fixture.ts";
import { forgeToken } from "../testing/server-fixture.ts";
import { gate, hello, leaseStore, NOW, storeFixture, TEXT } from "../testing/store-fixture.ts";
import type { CloudropServerEvent } from "./events.ts";
import { route } from "./route.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const policy = { accept: "text/plain", maxSize: "1MB", authorize: () => ({ userId: "u1" }) } as const;
const owner = ({ userId }: { userId: string }) => userId;

/** A lease-mode server that records every event, with a route whose onComplete runs `hook`. */
function observed(hook: () => unknown = () => null) {
  const events: CloudropServerEvent[] = [];
  const files = route(policy, { owner, onComplete: hook });
  const fixture = storeFixture({ files }, { store: leaseStore(), onEvent: (event) => void events.push(event) });
  /** The events since the last call. */
  const told = () => events.splice(0);
  return { fixture, told };
}

describe("onEvent", () => {
  it("is told an /upload, a completion, its replay and a cancelled upload, each with its fields", async () => {
    const { fixture, told } = observed();
    const response = await fixture.post("upload", {
      route: "files",
      files: [TEXT, { name: "big.txt", size: 2_000_000, type: "text/plain" }, TEXT],
    });
    const [first, , second] = ((await response.json()) as { files: { id: string; key: string; token: string }[] })
      .files;
    if (!(first && second)) throw new Error("expected tickets for the first and the third file");
    const started = { type: "upload.started", route: "files", owner: "u1", acceptedCount: 2, rejectedCount: 1 };
    expect(told()).toEqual([{ ...started, durationMs: 0 }]);
    await fixture.storage.put(first.key, hello, { type: "text/plain", metadata: { "cloudrop-id": first.id } });
    await complete(fixture, first.token);
    await complete(fixture, first.token);
    await fixture.post("abort", { token: second.token });
    const completed = {
      type: "upload.completed",
      route: "files",
      fileId: first.id,
      key: first.key,
      size: 5,
      owner: "u1",
    };
    expect(told()).toEqual([
      { ...completed, replayed: false, durationMs: 0 },
      { ...completed, replayed: true, durationMs: 0 },
      { type: "upload.aborted", route: "files", fileId: second.id, reason: "aborted" },
    ]);
  });

  it("is told where a completion failed: the token, the bucket, onComplete with what it threw, another request", async () => {
    const thrown = new Error("database down");
    const paused = gate();
    let run = 0;
    const { fixture, told } = observed(async () => {
      run += 1;
      if (run === 1) throw thrown;
      await paused.pass();
      return null;
    });
    const ticket = await fixture.single("files", TEXT);
    told();
    const failed = { type: "upload.complete_failed", route: "files", fileId: ticket.id, owner: "u1", durationMs: 0 };
    await complete(fixture, forgeToken(ticket.token, { size: 6 }));
    await complete(fixture, ticket.token);
    await fixture.send(ticket.put, hello);
    await complete(fixture, ticket.token);
    const running = complete(fixture, ticket.token);
    await paused.arrived;
    await complete(fixture, ticket.token);
    paused.open();
    await running;
    expect(told().slice(0, 4)).toEqual([
      // A token that did not verify names nothing that can be trusted, its route included.
      {
        ...failed,
        route: "",
        fileId: null,
        owner: null,
        stage: "token",
        code: "INVALID_TOKEN",
        retryable: false,
        busy: false,
      },
      { ...failed, stage: "verify", code: "NOT_UPLOADED", retryable: false, busy: false },
      { ...failed, stage: "on_complete", code: "SERVER_ERROR", retryable: true, busy: false, cause: thrown },
      { ...failed, stage: "row", code: "SERVER_ERROR", retryable: true, busy: true },
    ]);
  });

  it("is told each file of a batch and then the batch, counting a token sent twice once", async () => {
    const { fixture, told } = observed();
    const done = await fixture.single("files", TEXT);
    const fresh = await fixture.single("files", TEXT);
    const absent = await fixture.single("files", TEXT);
    await fixture.send(done.put, hello);
    await fixture.send(fresh.put, hello);
    await complete(fixture, done.token);
    told();
    await completeBatch(fixture, [done.token, fresh.token, absent.token, fresh.token]);
    expect(told().map((event) => (event.type === "batch_complete.finished" ? event : event.type))).toEqual([
      "upload.completed",
      "upload.completed",
      "upload.complete_failed",
      {
        type: "batch_complete.finished",
        route: "files",
        completedCount: 1,
        replayedCount: 1,
        failedCount: 1,
        durationMs: 0,
      },
    ]);
  });

  it.for([
    {
      name: "throws",
      onEvent: () => {
        throw new Error("metrics down");
      },
    },
    { name: "returns a rejected promise", onEvent: () => Promise.reject(new Error("metrics down")) },
  ])("changes no answer when it $name, and the failure is logged", async ({ onEvent }) => {
    const files = route(policy, { owner });
    const fixture = storeFixture({ files }, { onEvent });
    const ticket = await fixture.single("files", TEXT);
    await fixture.send(ticket.put, hello);
    const completed = await complete(fixture, ticket.token);
    await Promise.resolve();
    expect([completed.status, completed.body.file.id]).toEqual([200, ticket.id]);
    expect(fixture.logger.errors.map((entry) => entry.message)).toEqual([
      expect.stringMatching(/onEvent.*upload\.started/),
      expect.stringMatching(/onEvent.*upload\.completed/),
    ]);
  });

  it("emits request.refused for handler and endpoint refusals, and sign.completed for /sign", async () => {
    const events: CloudropServerEvent[] = [];
    const deferred = route(
      {
        accept: "application/octet-stream",
        maxSize: "20MB",
        deferMultipart: true,
        authorize: () => ({ userId: "u1" }),
      },
      { owner },
    );
    const fixture = storeFixture(
      { files: route(policy, { owner }), deferred },
      { store: leaseStore(), multipartThreshold: 5 * 1024 * 1024, onEvent: (event) => void events.push(event) },
    );
    const told = () => events.splice(0);
    // Handler-level refusal (disallowed origin) and /upload refusals (known vs unknown route).
    await fixture.cloudrop.handler(
      new Request("https://app.example.com/api/cloudrop/upload", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: "{}",
      }),
    );
    await fixture.post("upload", { route: "files", files: Array.from({ length: 11 }, () => TEXT) });
    await fixture.post("upload", { route: "missing", files: [TEXT] });
    await fixture.post("complete-batch", { tokens: [] });
    expect(told()).toEqual([
      {
        type: "request.refused",
        endpoint: "upload",
        route: null,
        code: "ORIGIN_NOT_ALLOWED",
        status: 403,
        retryable: false,
        durationMs: 0,
      },
      {
        type: "request.refused",
        endpoint: "upload",
        route: "files",
        code: "TOO_MANY_FILES",
        status: 400,
        retryable: false,
        durationMs: 0,
      },
      {
        type: "request.refused",
        endpoint: "upload",
        route: null,
        code: "UNKNOWN_ROUTE",
        status: 404,
        retryable: false,
        durationMs: 0,
      },
      {
        type: "request.refused",
        endpoint: "complete-batch",
        route: null,
        code: "INVALID_INPUT",
        status: 400,
        retryable: false,
        durationMs: 0,
      },
    ]);
    // /sign events: single renewal + deferred multipart first open vs subsequent part sign.
    const single = await fixture.single("files", TEXT);
    const bigRes = await fixture.post("upload", {
      route: "deferred",
      files: [{ name: "a.bin", size: 9 * 1024 * 1024, type: "application/octet-stream" }],
    });
    const [big] = ((await bigRes.json()) as { files: { id: string; token: string }[] }).files;
    if (!big) throw new Error("expected deferred ticket");
    told();
    await fixture.post("sign", { token: single.token });
    await fixture.post("sign", { token: big.token, parts: [1] });
    await fixture.post("sign", { token: big.token, parts: [2] });
    expect(told()).toEqual([
      {
        type: "sign.completed",
        route: "files",
        fileId: single.id,
        kind: "single",
        partCount: 1,
        deferredCreated: false,
        durationMs: 0,
      },
      {
        type: "sign.completed",
        route: "deferred",
        fileId: big.id,
        kind: "parts",
        partCount: 1,
        deferredCreated: true,
        durationMs: 0,
      },
      {
        type: "sign.completed",
        route: "deferred",
        fileId: big.id,
        kind: "parts",
        partCount: 1,
        deferredCreated: false,
        durationMs: 0,
      },
    ]);
  });
});
