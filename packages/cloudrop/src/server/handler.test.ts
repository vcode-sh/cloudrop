import { describe, expect, it } from "vitest";
import type { ErrorResponse } from "../protocol/types.ts";
import { avatar, outcome, request, setup, uploadBody } from "../testing/handler-fixture.ts";
import { serverFixture } from "../testing/server-fixture.ts";
import { allowAnyone, type Route, route } from "./route.ts";

describe("cloudrop.handler routing and request checks", () => {
  it.for<{
    name: string;
    path: string;
    init?: RequestInit & { headers?: Record<string, string> };
    status: number;
    code: string;
  }>([
    { name: "a path outside basePath", path: "/api/other/upload", status: 404, code: "NOT_FOUND" },
    // "/api/cloudropupload" starts with the base path's characters but is not under it.
    {
      name: "a path that only shares the base path's prefix",
      path: "/api/cloudropupload",
      status: 404,
      code: "NOT_FOUND",
    },
    {
      name: "an inherited property name as endpoint",
      path: "/api/cloudrop/constructor",
      status: 404,
      code: "NOT_FOUND",
    },
    {
      name: "GET",
      path: "/api/cloudrop/upload",
      init: { method: "GET", body: null },
      status: 405,
      code: "METHOD_NOT_ALLOWED",
    },
    // text/plain is CORS-safelisted: accepting it would let any site post here without a preflight.
    {
      name: "a text/plain body",
      path: "/api/cloudrop/upload",
      init: { headers: { "content-type": "text/plain" } },
      status: 415,
      code: "UNSUPPORTED_MEDIA_TYPE",
    },
    {
      name: "a body that is not JSON",
      path: "/api/cloudrop/upload",
      init: { body: "{route:" },
      status: 400,
      code: "INVALID_INPUT",
    },
    // A lenient decoder reads 0xFF as U+FFFD and the body parses (an unknown route, 404); only a fatal one answers 400.
    {
      name: "a body that is not UTF-8",
      path: "/api/cloudrop/upload",
      init: {
        body: new Uint8Array([
          ...new TextEncoder().encode('{"route":"avatar'),
          0xff,
          ...new TextEncoder().encode('","files":[]}'),
        ]),
      },
      status: 400,
      code: "INVALID_INPUT",
    },
  ])("answers $name with $status $code", async ({ path, init, status, code }) => {
    expect(await outcome(await setup().cloudrop.handler(request(path, init)))).toEqual({ status, code });
  });

  it("names the allowed methods on 405", async () => {
    const response = await setup().cloudrop.handler(request("/api/cloudrop/upload", { method: "GET", body: null }));
    expect(response.headers.get("allow")).toBe("POST, OPTIONS");
  });

  it("accepts application/json with a charset", async () => {
    const response = await setup().cloudrop.handler(
      request("/api/cloudrop/upload", { headers: { "content-type": "application/json; charset=utf-8" } }),
    );
    expect(response.status).toBe(200);
  });
});

describe("cloudrop.handler request body", () => {
  const encoder = new TextEncoder();
  const inChunks = (...chunks: Uint8Array[]) =>
    request("/api/cloudrop/upload", { body: new Blob(chunks as BlobPart[]).stream(), duplex: "half" } as RequestInit & {
      headers?: Record<string, string>;
    });

  it("reads a character whose bytes arrive in two chunks", async () => {
    const [start = "", end = ""] = JSON.stringify({ ...uploadBody, pad: "é" }).split("é");
    const [first = 0, second = 0] = encoder.encode("é");
    const body = inChunks(
      new Uint8Array([...encoder.encode(start), first]),
      new Uint8Array([second, ...encoder.encode(end)]),
    );

    expect((await setup().cloudrop.handler(body)).status).toBe(200);
  });

  // Without the last byte of "é" the text before it is whole JSON: only a decoder that checks the end refuses it.
  it("answers a body that ends inside a character with 400 INVALID_INPUT", async () => {
    const body = inChunks(encoder.encode(JSON.stringify(uploadBody)), new Uint8Array([0xc3]));

    expect(await outcome(await setup().cloudrop.handler(body))).toEqual({ status: 400, code: "INVALID_INPUT" });
  });
});

describe("cloudrop.handler body cap (64 KiB)", () => {
  // Valid JSON of exactly `length` ASCII bytes, so only its size decides the answer. Unknown fields are ignored.
  const empty = JSON.stringify({ ...uploadBody, pad: "" });
  const sized = (length: number) => JSON.stringify({ ...uploadBody, pad: "x".repeat(length - empty.length) });

  it("reads a body of exactly 65,536 bytes", async () => {
    const response = await setup().cloudrop.handler(request("/api/cloudrop/upload", { body: sized(65_536) }));
    expect(response.status).toBe(200);
  });

  it("refuses 65,537 bytes", async () => {
    const response = await setup().cloudrop.handler(request("/api/cloudrop/upload", { body: sized(65_537) }));
    expect(await outcome(response)).toEqual({ status: 413, code: "BODY_TOO_LARGE" });
  });

  // Contract: M14-F4. Only /upload and /complete-batch read more than 64 KiB, and each refusal names its own limit.
  it.for<{ name: string; fileMetadata?: true; maxBodyBytes?: number; path: string; limit: number }>([
    { name: "by default", path: "/api/cloudrop/upload", limit: 65_536 },
    // 64 KiB and room for the route's 10 files of 2 KiB of metadata each.
    { name: "for a route with fileMetadata", fileMetadata: true, path: "/api/cloudrop/upload", limit: 86_016 },
    { name: "with maxBodyBytes", maxBodyBytes: 131_072, path: "/api/cloudrop/upload", limit: 131_072 },
    { name: "at /complete-batch", path: "/api/cloudrop/complete-batch", limit: 262_144 },
    {
      name: "at /complete-batch with maxBodyBytes",
      maxBodyBytes: 1_048_576,
      path: "/api/cloudrop/complete-batch",
      limit: 1_048_576,
    },
    {
      name: "at /complete, whatever maxBodyBytes",
      maxBodyBytes: 131_072,
      path: "/api/cloudrop/complete",
      limit: 65_536,
    },
  ])("reads $limit bytes and not one more $name", async ({ fileMetadata, maxBodyBytes, path, limit }) => {
    const schema = { "~standard": { version: 1 as const, vendor: "test", validate: (value: unknown) => ({ value }) } };
    const tagged = route({ accept: "image/png", maxSize: "1MB", fileMetadata: schema, authorize: allowAnyone });
    const routes: Record<string, Route> = fileMetadata ? { avatar, tagged } : { avatar };
    const { cloudrop } = serverFixture(routes, { maxBodyBytes });
    const fits = await cloudrop.handler(request(path, { body: sized(limit) }));
    const over = await cloudrop.handler(request(path, { body: sized(limit + 1) }));
    // What fits is read and judged by its endpoint: /complete finds no token in it.
    expect(fits.status).toBe(path.endsWith("/upload") ? 200 : 400);
    expect([over.status, ((await over.json()) as ErrorResponse).error]).toEqual([
      413,
      expect.objectContaining({ code: "BODY_TOO_LARGE", details: { limit, unit: "bytes" } }),
    ]);
  });

  it("stops reading a stream without a declared length once it passes the cap, and cancels it", async () => {
    let pulled = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = await setup().cloudrop.handler(
      request("/api/cloudrop/upload", { body: endless, duplex: "half" } as RequestInit & {
        headers?: Record<string, string>;
      }),
    );
    expect(await outcome(response)).toEqual({ status: 413, code: "BODY_TOO_LARGE" });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(70);
  });
});
