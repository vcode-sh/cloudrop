// Contract: decisions S17 (a base path the handler cannot be mounted at, a concurrency outside spec §4.4's values, or
// a namespace outside ruling M3-U79's is a configuration error; client/persist.test.ts shows a namespace of exactly
// 256 characters accepted) and S18 (the default fetch is looked up on each request and never called as a method of
// another object); M14-C8 (a batch delay is 0 to 60,000 ms) and M14-C13 (a source store needs a namespace or an account
// that is a string). Oracle: S17's messages, spec §4.4 and those rulings.

import { afterEach, describe, expect, it, vi } from "vitest";
import { createCloudropClient } from "./client.ts";

const basePathMessage =
  'basePath must be where the cloudrop handler is mounted, such as "/api/cloudrop" or "https://api.example.com/api/cloudrop": no trailing slash, query or fragment.';

const note = () => new File(["hi"], "note.txt", { type: "text/plain" });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("createCloudropClient", () => {
  it.each([
    { basePath: "/api/cloudrop", url: "/api/cloudrop/upload" },
    { basePath: "https://api.example.com/api/cloudrop", url: "https://api.example.com/api/cloudrop/upload" },
  ])("sends /upload under a path or an absolute URL: $basePath", async ({ basePath, url }) => {
    const urls: string[] = [];
    const client = createCloudropClient({
      basePath,
      fetch: (requested) => {
        urls.push(requested);
        return Promise.resolve(Response.json({ files: [] }));
      },
    });
    await client.upload("notes", note());
    expect(urls).toEqual([url]);
  });

  it.each([{ basePath: "api/cloudrop" }, { basePath: "/api?x=1" }])(
    "refuses a base path the handler cannot be at: '$basePath'",
    ({ basePath }) => {
      expect(() => createCloudropClient({ basePath, fetch: vi.fn() })).toThrow(
        expect.objectContaining({ name: "CloudropError", code: "INVALID_CONFIG", message: basePathMessage }),
      );
    },
  );

  it.each([
    { name: "0", concurrency: 0 },
    { name: "33", concurrency: 33 },
    { name: "a start above its max", concurrency: { start: 5, max: 4 } },
    { name: "a max of 33", concurrency: { max: 33 } },
  ])('refuses a concurrency that is not "auto", 1 to 32 or bounds within them: $name', ({ concurrency }) => {
    expect(() => createCloudropClient({ concurrency, fetch: vi.fn() })).toThrow(
      expect.objectContaining({ name: "CloudropError", code: "INVALID_CONFIG" }),
    );
  });

  it("refuses a namespace of 257 characters (ruling M3-U79)", () => {
    expect(() => createCloudropClient({ namespace: "u".repeat(257), fetch: vi.fn() })).toThrow(
      expect.objectContaining({
        name: "CloudropError",
        code: "INVALID_CONFIG",
        message: "namespace must be a string of at most 256 characters, such as the signed-in user's id.",
      }),
    );
  });

  it.each([
    { name: "a flushDelayMs of 60,001", batchComplete: { flushDelayMs: 60_001 } },
    // 25 days: past what setTimeout takes, where the wait would end at once.
    { name: "a firstFlushDelayMs of 25 days", batchComplete: { firstFlushDelayMs: 25 * 86_400_000 } },
    { name: "a flushDelayMs below 0", batchComplete: { flushDelayMs: -1 } },
  ])("refuses a batch delay outside 0 to 60,000 ms: $name", ({ batchComplete }) => {
    expect(() => createCloudropClient({ batchComplete, fetch: vi.fn() })).toThrow(
      expect.objectContaining({ name: "CloudropError", code: "INVALID_CONFIG" }),
    );
  });

  it.each([
    { name: "no namespace and no account", whose: {} },
    // Its value is known only at /upload, after the kept files were listed.
    { name: "an account that is a function", whose: { account: () => "user-1" } },
  ])("refuses a source store on a client that names nobody's namespace: $name", ({ whose }) => {
    const sources = { put: vi.fn(), get: vi.fn(), remove: vi.fn(), clear: vi.fn() };
    expect(() => createCloudropClient({ persist: { sources }, fetch: vi.fn(), ...whose })).toThrow(
      expect.objectContaining({ name: "CloudropError", code: "INVALID_CONFIG" }),
    );
  });

  it("calls the global fetch at request time, not as a method", async () => {
    // A fetch captured at creation would fail on the relative URL and retry; no backoff makes that a failed assertion.
    vi.spyOn(Math, "random").mockReturnValue(0);
    const client = createCloudropClient();
    const calls: { self: unknown; url: string }[] = [];
    vi.stubGlobal("fetch", function (this: unknown, url: string) {
      calls.push({ self: this, url });
      return Promise.resolve(Response.json({ files: [] }));
    });
    await client.upload("notes", note());
    expect(calls).toEqual([{ self: globalThis, url: "/api/cloudrop/upload" }]);
  });
});
