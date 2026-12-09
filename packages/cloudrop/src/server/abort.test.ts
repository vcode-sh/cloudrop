import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MiB } from "../rules.ts";
import { forgeToken, serverFixture } from "../testing/server-fixture.ts";
import type { AbortContext, CloudropPlugin } from "./plugins.ts";
import { allowAnyone, route } from "./route.ts";

const files = route({ accept: "*/*", maxSize: "1GB", authorize: () => ({ userId: "42" }) });
const TEXT = { name: "hello.txt", size: 5, type: "text/plain" };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-15T12:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

function recordingPlugin(calls: AbortContext[]): CloudropPlugin {
  return { id: "recorder", server: { onAbort: (context) => void calls.push(context) } };
}

describe("POST /abort", () => {
  it("aborts a multipart upload and tells the plugins, with the token's owner and file", async () => {
    const calls: AbortContext[] = [];
    const fixture = serverFixture({ files }, { multipartThreshold: 0, plugins: [recordingPlugin(calls)] });
    const ticket = await fixture.multipart("files", {
      name: "big.bin",
      size: 9 * MiB,
      type: "application/octet-stream",
    });
    const response = await fixture.post("abort", { token: ticket.token });
    expect({ status: response.status, body: await response.json(), pending: fixture.fake.pendingUploads() }).toEqual({
      status: 200,
      body: { id: ticket.id },
      pending: 0,
    });
    expect(calls).toEqual([
      {
        route: "files",
        file: { id: ticket.id, key: ticket.key, name: "big.bin", size: 9 * MiB, type: "application/octet-stream" },
        metadata: undefined,
        auth: { userId: "42" },
        reason: "aborted",
      },
    ]);
  });

  it("deletes a single PUT that already landed", async () => {
    const fixture = serverFixture({ files });
    const ticket = await fixture.single("files", TEXT);
    await fixture.send(ticket.put, new TextEncoder().encode("hello"));
    expect((await fixture.post("abort", { token: ticket.token })).status).toBe(200);
    expect((await fixture.storage.head(ticket.key)).data).toBeNull();
  });

  it("keeps an object another writer stored under the key", async () => {
    const fixture = serverFixture({ files });
    const ticket = await fixture.single("files", TEXT);
    await fixture.storage.put(ticket.key, "other", { metadata: { "cloudrop-id": "someone-else" } });
    expect((await fixture.post("abort", { token: ticket.token })).status).toBe(200);
    expect((await fixture.storage.head(ticket.key)).data?.size).toBe(5);
  });

  it("accepts an expired token, so a cancelled upload can always be cleaned up and its reservation released", async () => {
    const calls: AbortContext[] = [];
    const fixture = serverFixture({ files }, { multipartThreshold: 0, plugins: [recordingPlugin(calls)] });
    const ticket = await fixture.multipart("files", { name: "big.bin", size: 9 * MiB, type: "" });
    vi.setSystemTime(new Date("2026-11-20T12:00:00Z"));
    expect((await fixture.post("abort", { token: ticket.token })).status).toBe(200);
    expect([fixture.fake.pendingUploads(), calls.map((call) => call.reason)]).toEqual([0, ["aborted"]]);
  });

  it("keeps a stored file and tells no plugin when the token has expired", async () => {
    const calls: AbortContext[] = [];
    const fixture = serverFixture({ files }, { plugins: [recordingPlugin(calls)] });
    const ticket = await fixture.single("files", TEXT);
    await fixture.send(ticket.put, new TextEncoder().encode("hello"));
    // The token's exp second: expired from here on.
    vi.setSystemTime(new Date("2026-11-16T12:00:00Z"));
    expect((await fixture.post("abort", { token: ticket.token })).status).toBe(200);
    expect([(await fixture.storage.head(ticket.key)).data?.size, calls]).toEqual([5, []]);
  });

  describe("with keep (M3-U94)", () => {
    it("keeps a single PUT that landed while the token is valid, and tells no plugin", async () => {
      const calls: AbortContext[] = [];
      const fixture = serverFixture({ files }, { plugins: [recordingPlugin(calls)] });
      const ticket = await fixture.single("files", TEXT);
      await fixture.send(ticket.put, new TextEncoder().encode("hello"));
      const response = await fixture.post("abort", { token: ticket.token, keep: true });
      expect([response.status, (await fixture.storage.head(ticket.key)).data?.size, calls]).toEqual([200, 5, []]);
    });

    it("still aborts an unfinished multipart upload and tells the plugins", async () => {
      const calls: AbortContext[] = [];
      const fixture = serverFixture({ files }, { multipartThreshold: 0, plugins: [recordingPlugin(calls)] });
      const ticket = await fixture.multipart("files", { name: "big.bin", size: 9 * MiB, type: "" });
      const response = await fixture.post("abort", { token: ticket.token, keep: true });
      expect([response.status, fixture.fake.pendingUploads(), calls.map((call) => call.reason)]).toEqual([
        200,
        0,
        ["aborted"],
      ]);
    });

    it("refuses keep as a string with INVALID_INPUT and deletes nothing", async () => {
      const fixture = serverFixture({ files });
      const ticket = await fixture.single("files", TEXT);
      await fixture.send(ticket.put, new TextEncoder().encode("hello"));
      const response = await fixture.post("abort", { token: ticket.token, keep: "yes" });
      expect({
        status: response.status,
        body: await response.json(),
        size: (await fixture.storage.head(ticket.key)).data?.size,
      }).toEqual({
        status: 400,
        body: {
          error: {
            code: "INVALID_INPUT",
            message: 'keep must be true or false. Send { "token": "...", "keep": true }, or leave keep out.',
            retryable: false,
          },
        },
        size: 5,
      });
    });
  });

  it("refuses a token rebound to another key and deletes nothing", async () => {
    const fixture = serverFixture({ files: route({ accept: "*/*", maxSize: "1GB", authorize: allowAnyone }) });
    await fixture.storage.put("victim.txt", "keep me");
    const ticket = await fixture.single("files", TEXT);
    const response = await fixture.post("abort", { token: forgeToken(ticket.token, { key: "victim.txt" }) });
    expect([response.status, (await fixture.storage.head("victim.txt")).data?.size]).toEqual([400, 7]);
  });

  describe("POST /abort-batch", () => {
    it("aborts multiple uploads in one request, skips invalid tokens, and rejects empty or oversized lists", async () => {
      const fixture = serverFixture({ files }, { multipartThreshold: 0 });
      const first = await fixture.multipart("files", { name: "a.bin", size: 9 * MiB, type: "" });
      const second = await fixture.multipart("files", { name: "b.bin", size: 9 * MiB, type: "" });
      const batch = await fixture.post("abort-batch", {
        tokens: [first.token, "not-a-token", second.token, first.token],
      });
      const empty = await fixture.post("abort-batch", { tokens: [] });
      const tooMany = await fixture.post("abort-batch", { tokens: Array.from({ length: 101 }, () => first.token) });
      expect({
        status: batch.status,
        ids: ((await batch.json()) as { ids: string[] }).ids.toSorted(),
        pending: fixture.fake.pendingUploads(),
        rejected: [empty.status, tooMany.status],
      }).toEqual({
        status: 200,
        ids: [first.id, second.id].toSorted(),
        pending: 0,
        rejected: [400, 400],
      });
    });
  });
});
