import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SignedPart, SignedRequest } from "../protocol/types.ts";
import { MiB } from "../rules.ts";
import { serverFixture } from "../testing/server-fixture.ts";
import { allowAnyone, route } from "./route.ts";

const NOW = new Date("2026-11-15T12:00:00Z");
const files = route({ accept: "*/*", maxSize: "1GB", authorize: allowAnyone });
// 3 parts of the 8 MiB plan: 8 MiB, 8 MiB and 5 bytes.
const BIG = { name: "big.bin", size: 16 * MiB + 5, type: "application/octet-stream" };
const SMALL = { name: "a.txt", size: 5, type: "text/plain" };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

async function sign(fixture: ReturnType<typeof serverFixture>, body: unknown) {
  const response = await fixture.post("sign", body);
  return {
    status: response.status,
    body: (await response.json()) as {
      parts?: SignedPart[];
      put?: SignedRequest;
      error?: { code: string; message: string; retryable: boolean };
    },
  };
}

describe("POST /sign: multipart", () => {
  it("signs the requested parts at their planned sizes, which the bucket then accepts", async () => {
    const fixture = serverFixture({ files }, { multipartThreshold: 0 });
    const ticket = await fixture.multipart("files", BIG);
    const { body } = await sign(fixture, { token: ticket.token, parts: [3, 1] });
    const [last, first] = body.parts ?? [];
    expect([last?.partNumber, first?.partNumber]).toEqual([3, 1]);
    // The last part is signed for 5 bytes, the first for a full 8 MiB: R2 enforces the signed length.
    expect((await fixture.send(last as SignedPart, new Uint8Array(5))).status).toBe(200);
    expect((await fixture.send(last as SignedPart, new Uint8Array(6))).status).toBe(403);
    expect((await fixture.send(first as SignedPart, new Uint8Array(8 * MiB))).status).toBe(200);
  });

  it("takes the key from the token, whatever else the body says", async () => {
    const fixture = serverFixture({ files }, { multipartThreshold: 0 });
    const ticket = await fixture.multipart("files", BIG);
    const { body } = await sign(fixture, {
      token: ticket.token,
      parts: [1],
      key: "victim/file.bin",
      uploadId: "other",
    });
    const url = new URL(body.parts?.[0]?.url ?? "");
    expect({ path: url.pathname, uploadId: url.searchParams.get("uploadId") }).toEqual({
      path: `/uploads/${ticket.key}`,
      uploadId: "fake/upload+1==",
    });
  });

  it("signs nothing for a multipart upload in its token's last 15 minutes (M9-H3)", async () => {
    const fixture = serverFixture({ files }, { multipartThreshold: 16 * MiB });
    const { token } = await fixture.multipart("files", BIG);
    // R2 checks a URL's expiry when the request starts, not when its body ends (r2-spike-findings.md, "Upload protocol
    // edge cases"): a URL signed now could still be uploading after /complete stops taking the token.
    vi.setSystemTime(new Date("2026-11-16T11:45:00Z"));
    expect(await sign(fixture, { token, parts: [1] })).toEqual({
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

  const rule = "Ask for 1 to 20 different part numbers, each from 1 to 3.";
  it.for<{ name: string; parts: unknown }>([
    { name: "a part past the plan", parts: [4] },
    { name: "a repeated part", parts: [1, 1] },
  ])("refuses $name", async ({ parts }) => {
    const fixture = serverFixture({ files }, { multipartThreshold: 0 });
    const ticket = await fixture.multipart("files", BIG);
    expect((await sign(fixture, { token: ticket.token, parts })).body.error).toEqual({
      code: "INVALID_INPUT",
      message: rule,
      retryable: false,
    });
  });

  it("signs 20 parts in one call and refuses 21", async () => {
    const fixture = serverFixture({ files }, { multipartThreshold: 0 });
    const ticket = await fixture.multipart("files", { ...BIG, size: 21 * 8 * MiB });
    const twenty = Array.from({ length: 20 }, (_, index) => index + 1);
    const ok = await sign(fixture, { token: ticket.token, parts: twenty });
    const tooMany = await sign(fixture, { token: ticket.token, parts: [...twenty, 21] });
    expect([ok.body.parts?.length, tooMany.body.error?.code]).toEqual([20, "INVALID_INPUT"]);
  });
});

describe("POST /sign: single PUT", () => {
  it("renews the URL with the same signed headers", async () => {
    const fixture = serverFixture({ files });
    const ticket = await fixture.single("files", SMALL);
    vi.setSystemTime(new Date("2026-11-15T12:20:00Z"));
    const { body } = await sign(fixture, { token: ticket.token });
    expect({ headers: body.put?.headers, expiresAt: body.put?.expiresAt }).toEqual({
      headers: ticket.put.headers,
      expiresAt: "2026-11-15T12:35:00.000Z",
    });
    expect((await fixture.send(body.put as SignedRequest, new TextEncoder().encode("hello"))).status).toBe(200);
  });
});

describe("POST /sign: tokens", () => {
  it("answers an expired token with 410 UPLOAD_EXPIRED", async () => {
    const fixture = serverFixture({ files });
    const ticket = await fixture.single("files", SMALL);
    vi.setSystemTime(new Date("2026-11-16T12:00:00Z"));
    const response = await fixture.post("sign", { token: ticket.token });
    expect({
      status: response.status,
      code: ((await response.json()) as { error: { code: string } }).error.code,
    }).toEqual({
      status: 410,
      code: "UPLOAD_EXPIRED",
    });
  });

  it("refuses a token whose route was removed", async () => {
    const ticket = await serverFixture({ files }).single("files", SMALL);
    const redeployed = serverFixture({ other: files });
    const { status, body } = await sign(redeployed, { token: ticket.token });
    expect({ status, error: body.error }).toEqual({
      status: 404,
      error: {
        code: "UNKNOWN_ROUTE",
        message: "The upload route of this token no longer exists. Start a new upload.",
        retryable: false,
      },
    });
  });
});

// Contract: M14-S9. A route's `tokenTtlSeconds` is its tokens' life and `urlTtlSeconds` its URLs'; the last URL ends
// one URL's life before the token, or half the token's life when that is shorter.
describe("POST /sign: a route's own lifetimes", () => {
  const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

  it("signs URLs of urlTtlSeconds, cuts the last one to the signing time, then refuses the token", async () => {
    const quick = route({
      accept: "*/*",
      maxSize: "1GB",
      tokenTtlSeconds: 600,
      urlTtlSeconds: 120,
      authorize: allowAnyone,
    });
    const fixture = serverFixture({ quick });
    const ticket = await fixture.single("quick", SMALL);
    expect([ticket.expiresAt, ticket.put.expiresAt]).toEqual([at(600).toISOString(), at(120).toISOString()]);
    // The signing time ends 120 seconds before the token: a URL asked for 80 seconds before that lives 80 seconds.
    vi.setSystemTime(at(400));
    expect((await sign(fixture, { token: ticket.token })).body.put?.expiresAt).toBe(at(480).toISOString());
    vi.setSystemTime(at(480));
    expect((await sign(fixture, { token: ticket.token })).body.error?.code).toBe("UPLOAD_EXPIRED");
    // The token itself still completes until its own deadline, and not one second longer.
    await fixture.storage.put(ticket.key, "hello", { type: "text/plain", metadata: { "cloudrop-id": ticket.id } });
    vi.setSystemTime(at(600));
    expect((await fixture.post("complete", { token: ticket.token })).status).toBe(410);
    vi.setSystemTime(at(599));
    expect((await fixture.post("complete", { token: ticket.token })).status).toBe(200);
  });

  it("ends the last URL at half the token's life when the token is shorter than two URLs", async () => {
    const brief = route({ accept: "*/*", maxSize: "1GB", tokenTtlSeconds: 300, authorize: allowAnyone });
    const ticket = await serverFixture({ brief }).single("brief", SMALL);
    expect([ticket.expiresAt, ticket.put.expiresAt]).toEqual([at(300).toISOString(), at(150).toISOString()]);
  });
});
