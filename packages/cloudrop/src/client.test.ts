// Contract: decisions S17 (a base path the handler cannot be mounted at, a concurrency outside spec §4.4's values, or
// a namespace outside ruling M3-U79's is a configuration error; client/persist.test.ts shows a namespace of exactly
// 256 characters accepted) and S18 (the default fetch is looked up on each request and never called as a method of
// another object). Oracle: S17's messages and spec §4.4.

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
