import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudropError } from "../errors.ts";
import { MiB } from "../rules.ts";
import { serverFixture } from "../testing/server-fixture.ts";
import { albumSchema, NOW, png, upload } from "../testing/upload-fixture.ts";
import type { CloudropPlugin } from "./plugins.ts";
import { allowAnyone, forbidden, rateLimited, route, unauthorized } from "./route.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("POST /upload: authorization comes first", () => {
  it.for([
    { name: "unauthorized()", refusal: unauthorized("Log in first."), status: 401, code: "UNAUTHORIZED" },
    // Signed in, but not allowed: quota, plan or role.
    { name: "forbidden()", refusal: forbidden("Your plan stores 1 GB."), status: 403, code: "FORBIDDEN" },
  ])("refuses with $name's status and message and starts nothing", async ({ refusal, status, code }) => {
    const fixture = serverFixture(
      { files: route({ accept: "*/*", maxSize: "1GB", authorize: () => refusal }) },
      { multipartThreshold: 0 },
    );
    const answer = await upload(fixture, { route: "files", files: [{ name: "a.bin", size: 9 * MiB, type: "" }] });
    expect({ status: answer.status, error: answer.body.error }).toEqual({
      status,
      error: { code, message: refusal.message, retryable: false },
    });
    expect(fixture.storageCalls).toEqual([]);
  });

  it.for([
    { name: "unauthorized()", refuse: unauthorized, status: 401 },
    { name: "forbidden()", refuse: forbidden, status: 403 },
  ])("sends the details $name was given", async ({ refuse, status }) => {
    const refusal = refuse("This album is locked.", { details: { reason: "album_locked:exported" } });
    const fixture = serverFixture({ files: route({ accept: "*/*", maxSize: "1GB", authorize: () => refusal }) });
    const answer = await upload(fixture, { route: "files", files: [png()] });
    expect([answer.status, answer.body.error]).toEqual([
      status,
      expect.objectContaining({ details: { reason: "album_locked:exported" } }),
    ]);
  });

  // The guide and the hooks' JSDoc say so (M11-R43): a hook reads the request's headers and url, never its body.
  it("gives authorize the request with its headers and url, and its body already read", async () => {
    const seen: unknown[] = [];
    const reading = route({
      accept: "*/*",
      maxSize: "1GB",
      authorize: ({ request }) => {
        seen.push({ user: request.headers.get("x-user"), url: request.url, bodyUsed: request.bodyUsed });
        return {};
      },
    });
    await upload(serverFixture({ files: reading }), { route: "files", files: [png()] });
    expect(seen).toEqual([{ user: "42", url: "https://app.example.com/api/cloudrop/upload", bodyUsed: true }]);
  });

  // The authorize result rides in every token, which the browser can read: it must be a small JSON object.
  it("answers 500 when authorize returns more than 2 KiB of JSON, and logs why", async () => {
    const fixture = serverFixture({
      files: route({ accept: "*/*", maxSize: "1GB", authorize: () => ({ record: "x".repeat(2048) }) }),
    });
    const { status, body } = await upload(fixture, { route: "files", files: [png()] });
    expect({ status, code: body.error?.code, logged: String(fixture.logger.errors[0]?.error) }).toEqual({
      status: 500,
      code: "SERVER_ERROR",
      logged: 'TypeError: Route "files": authorize returned more than 2 KiB of JSON. Return ids, not records.',
    });
  });

  it("validates metadata before authorize sees it", async () => {
    const authorize = vi.fn(allowAnyone);
    const fixture = serverFixture({
      avatar: route({ accept: "image/png", maxSize: "1MB", metadata: albumSchema, authorize }),
    });
    const { status, body } = await upload(fixture, { route: "avatar", files: [png()], metadata: { albumId: 7 } });
    expect({ status, code: body.error?.code, calls: authorize.mock.calls.length }).toEqual({
      status: 400,
      code: "INVALID_METADATA",
      calls: 0,
    });
  });
});

// Spec 1.0 §2a (M12-E1 to M12-E3): authorize and beforeUpload refuse with a CloudropError of the codes /upload may send.
// Oracle: the spec's status table and rateLimited's wording; the body is what the client reads.
describe("POST /upload: authorize and beforeUpload refuse with a CloudropError", () => {
  const OTHER_ORIGIN = "https://admin.example.com";
  const refusing = (refusal: () => object) => route({ accept: "*/*", maxSize: "1GB", authorize: refusal });

  async function answer(fixture: ReturnType<typeof serverFixture>, headers: Record<string, string> = {}) {
    const response = await fixture.post("upload", { route: "files", files: [png()] }, headers);
    return {
      status: response.status,
      retryAfter: response.headers.get("retry-after"),
      exposed: response.headers.get("access-control-expose-headers"),
      body: await response.json(),
    };
  }

  it("answers rateLimited(30) with 429 and a Retry-After a cross-origin page can read, logging nothing", async () => {
    const fixture = serverFixture({ files: refusing(() => rateLimited(30)) }, { trustedOrigins: [OTHER_ORIGIN] });
    expect({ ...(await answer(fixture, { origin: OTHER_ORIGIN })), logged: fixture.logger.errors }).toEqual({
      status: 429,
      retryAfter: "30",
      exposed: "Retry-After",
      body: {
        error: {
          code: "RATE_LIMITED",
          message: "Too many upload requests. Try again in 30 seconds.",
          retryable: true,
        },
      },
      logged: [],
    });
  });

  it.for([
    // Rebuilt from code, message and retryable: part numbers belong to PARTS_MISSING and never leave with another code.
    {
      name: "QUOTA_EXCEEDED with 403, without the parts it carried",
      refusal: new CloudropError("QUOTA_EXCEEDED", "Your 1 GB is full.", { parts: [1] }),
      status: 403,
      error: { code: "QUOTA_EXCEEDED", message: "Your 1 GB is full.", retryable: false },
    },
    {
      name: "SERVER_ERROR with 500, keeping the app's retryable",
      refusal: new CloudropError("SERVER_ERROR", "Uploads are paused.", { retryable: true }),
      status: 500,
      error: { code: "SERVER_ERROR", message: "Uploads are paused.", retryable: true },
    },
  ])("answers a returned $name", async ({ refusal, status, error }) => {
    const fixture = serverFixture({ files: refusing(() => refusal) });
    const answered = await answer(fixture);
    expect({ status: answered.status, body: answered.body, logged: fixture.logger.errors }).toEqual({
      status,
      body: { error },
      logged: [],
    });
  });

  it("answers a code /upload cannot send as the generic 500, without its parts, and logs the allowed codes", async () => {
    const fixture = serverFixture({
      files: refusing(() => new CloudropError("PARTS_MISSING", "x", { parts: [1] })),
    });
    const { status, body } = await answer(fixture);
    expect({ status, body, logged: fixture.logger.errors.map(({ message }) => message) }).toEqual({
      status: 500,
      body: {
        error: {
          code: "SERVER_ERROR",
          message: "The server could not handle the upload. Contact the site owner if this keeps happening.",
          retryable: false,
        },
      },
      logged: [
        "cloudrop: authorize returned PARTS_MISSING, which /upload cannot send. Return one of UNAUTHORIZED, FORBIDDEN, QUOTA_EXCEEDED, RATE_LIMITED, FILE_TOO_LARGE, FILE_TYPE_NOT_ALLOWED, TOO_MANY_FILES, INVALID_METADATA, INVALID_INPUT, SERVER_ERROR.",
      ],
    });
  });

  it("answers a plugin's rateLimited(5) with 429 and Retry-After: 5, releasing the plugins before it", async () => {
    const released: string[] = [];
    const plugins: CloudropPlugin[] = [
      { id: "quota", server: { onAbort: ({ reason, file }) => void released.push(`${reason} ${file.name}`) } },
      { id: "limits", server: { beforeUpload: () => rateLimited(5) } },
    ];
    const fixture = serverFixture(
      { files: route({ accept: "*/*", maxSize: "1GB", authorize: allowAnyone }) },
      { plugins },
    );
    const { status, retryAfter, body } = await answer(fixture);
    expect({ status, retryAfter, code: body.error.code, released }).toEqual({
      status: 429,
      retryAfter: "5",
      code: "RATE_LIMITED",
      released: ["rejected me.png"],
    });
  });
});

// M12-E3: one status per code, and a 503 can make a load balancer eject a healthy app server. Oracle: R2's throttle
// answer (503 SlowDown, spike Q9) and the spec's table.
describe("RATE_LIMITED from storage", () => {
  it("answers a throttled /complete with 429 and the bucket's Retry-After", async () => {
    const fixture = serverFixture({ files: route({ accept: "*/*", maxSize: "1GB", authorize: allowAnyone }) });
    const ticket = await fixture.single("files", png());
    fixture.fake.fetch = async () =>
      new Response("<Error><Code>SlowDown</Code></Error>", { status: 503, headers: { "retry-after": "4" } });
    const response = await fixture.post("complete", { token: ticket.token });
    expect([response.status, response.headers.get("retry-after"), await response.json()]).toEqual([
      429,
      "4",
      {
        error: {
          code: "RATE_LIMITED",
          message: "The storage service is busy. Try again in a moment.",
          retryable: true,
        },
      },
    ]);
  });
});
