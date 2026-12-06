import { describe, expect, it } from "vitest";
import { CloudropError } from "../errors.ts";
import { avatar, outcome, setup, uploadBody } from "../testing/handler-fixture.ts";
import { APP_ORIGIN, serverFixture } from "../testing/server-fixture.ts";
import type { CloudropPlugin } from "./plugins.ts";
import { route } from "./route.ts";

describe("cloudrop.handler failures", () => {
  it("answers a throwing callback with a generic 500 and logs the error itself", async () => {
    const secretDetail = new Error("db password=hunter2 at /srv/app/auth.ts:12");
    const failing = route({
      accept: "image/png",
      maxSize: "1MB",
      authorize: () => {
        throw secretDetail;
      },
    });
    const fixture = serverFixture({ avatar: failing });
    const response = await fixture.post("upload", uploadBody);
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 500,
      body: {
        error: {
          code: "SERVER_ERROR",
          message: "The server could not handle the upload. Contact the site owner if this keeps happening.",
          retryable: false,
        },
      },
    });
    expect(fixture.logger.errors).toEqual([
      { message: "cloudrop: /upload failed on the server.", error: secretDetail },
    ]);
  });

  // A logger is the application's code: if it fails while reporting, the handler must still answer.
  it("still answers a generic 500 when the logger throws", async () => {
    const failing = route({
      accept: "image/png",
      maxSize: "1MB",
      authorize: () => {
        throw new Error("authorize failed");
      },
    });
    const log = () => {
      throw new Error("log sink down");
    };
    const fixture = serverFixture({ avatar: failing }, { logger: { error: log, warn: log } });
    expect(await outcome(await fixture.post("upload", uploadBody))).toEqual({ status: 500, code: "SERVER_ERROR" });
  });

  // Adapters written in plain JavaScript may pass anything; the promise still resolves to a Response.
  it("answers null instead of a Request with a generic 500 and logs it", async () => {
    const fixture = setup();
    const response = await fixture.cloudrop.handler(null as unknown as Request);
    expect({ ...(await outcome(response)), logged: fixture.logger.errors.map(({ message }) => message) }).toEqual({
      status: 500,
      code: "SERVER_ERROR",
      logged: ["cloudrop: the handler failed before any endpoint ran. Pass it a Fetch API Request."],
    });
  });

  // M12-R31: /complete rebuilds an afterVerify refusal as /upload does. A code it cannot send (such as a storage
  // driver's error returned directly) is the plugin's bug, not a verdict on the file: the client gets the generic 500,
  // the log names the allowed codes, and the object stays for the retry once the plugin is fixed.
  const ALLOWED_AT_COMPLETE =
    "UNAUTHORIZED, FORBIDDEN, QUOTA_EXCEEDED, RATE_LIMITED, FILE_TOO_LARGE, FILE_TYPE_NOT_ALLOWED, INVALID_METADATA, VERIFICATION_FAILED, SERVER_ERROR";
  it("answers an afterVerify refusal with STORAGE_DENIED, which /complete cannot send, as a generic 500", async () => {
    const message =
      "The storage service refused the request. Check the access key, its permissions and the bucket name.";
    const aborted: string[] = [];
    const plugin: CloudropPlugin = {
      id: "quota",
      server: {
        afterVerify: () => new CloudropError("STORAGE_DENIED", message),
        onAbort: ({ reason }) => void aborted.push(reason),
      },
    };
    const fixture = serverFixture({ avatar }, { plugins: [plugin] });
    const ticket = await fixture.single("avatar", { name: "a.png", size: 10, type: "image/png" });
    const stored = { type: "image/png", metadata: { "cloudrop-id": ticket.id } };
    await fixture.storage.put(ticket.key, new Uint8Array(10), stored);
    const response = await fixture.post("complete", { token: ticket.token });
    expect({
      status: response.status,
      body: await response.json(),
      logged: fixture.logger.errors,
      kept: (await fixture.storage.head(ticket.key)).data?.size,
      aborted,
    }).toEqual({
      status: 500,
      body: {
        error: {
          code: "SERVER_ERROR",
          message: "The server could not handle the upload. Contact the site owner if this keeps happening.",
          retryable: false,
        },
      },
      logged: [
        {
          message: `cloudrop: a plugin's afterVerify returned STORAGE_DENIED, which /complete cannot send. Return one of ${ALLOWED_AT_COMPLETE}.`,
          error: expect.objectContaining({ code: "STORAGE_DENIED", message }),
        },
      ],
      kept: 10,
      aborted: [],
    });
  });

  // M12-R31: part numbers belong to PARTS_MISSING, which only cloudrop's own check sends.
  it("sends an afterVerify refusal without the parts it carried, and deletes the object", async () => {
    const leak = ["https://bucket.example.com/secret?X-Amz-Signature=abc"];
    const refusal = new CloudropError("FORBIDDEN", "Not on your plan.", { parts: leak as never });
    const fixture = serverFixture({ avatar }, { plugins: [{ id: "plan", server: { afterVerify: () => refusal } }] });
    const ticket = await fixture.single("avatar", { name: "a.png", size: 10, type: "image/png" });
    await fixture.storage.put(ticket.key, new Uint8Array(10), {
      type: "image/png",
      metadata: { "cloudrop-id": ticket.id },
    });
    const response = await fixture.post("complete", { token: ticket.token });
    expect({
      status: response.status,
      body: await response.json(),
      kept: (await fixture.storage.head(ticket.key)).data,
    }).toStrictEqual({
      status: 403,
      body: { error: { code: "FORBIDDEN", message: "Not on your plan.", retryable: false } },
      kept: null,
    });
  });

  // M11-K3. `content` is typed, but a plugin may pass a wider object or come from plain JavaScript: only the three
  // fields are sent, and only with the code they explain.
  const found = { declared: "image/png", detected: "image/jpeg", reason: "mismatch" } as const;
  it.for([
    {
      name: "sends a type refusal's content field by field",
      code: "FILE_TYPE_NOT_ALLOWED",
      expected: {
        status: 400,
        error: { code: "FILE_TYPE_NOT_ALLOWED", message: "Not this file.", retryable: false, content: found },
      },
    },
    {
      name: "sends no content with another code",
      code: "QUOTA_EXCEEDED",
      expected: { status: 403, error: { code: "QUOTA_EXCEEDED", message: "Not this file.", retryable: false } },
    },
  ] as const)("$name", async ({ code, expected }) => {
    const content = { ...found, key: "uploads/a.png", name: "a.png", bytes: [0xff, 0xd8] };
    const plugin: CloudropPlugin = {
      id: "types",
      server: { beforeUpload: () => new CloudropError(code, "Not this file.", { content }) },
    };
    const response = await serverFixture({ avatar }, { plugins: [plugin] }).post("upload", uploadBody);
    expect({ status: response.status, ...(await response.json()) }).toStrictEqual(expected);
  });

  // M11-R137. A plugin in plain JavaScript may put anything in `content`; a value that is not a refusal's is not sent.
  it("sends no content when a plugin gives it an invalid content shape", async () => {
    const content = { declared: { key: "uploads/a", name: "a.png" }, reason: "refused" };
    const refusal = new CloudropError("FILE_TYPE_NOT_ALLOWED", "Not this file.", { content: content as never });
    const plugin: CloudropPlugin = { id: "types", server: { beforeUpload: () => refusal } };
    const response = await serverFixture({ avatar }, { plugins: [plugin] }).post("upload", uploadBody);
    expect({ status: response.status, ...(await response.json()) }).toStrictEqual({
      status: 400,
      error: { code: "FILE_TYPE_NOT_ALLOWED", message: "Not this file.", retryable: false },
    });
  });

  it("marks every answer as not cacheable, since it carries tokens and signed URLs", async () => {
    const response = await setup().post("upload", uploadBody);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  // 30,000 arrays deep fits under the 64 KiB body cap. JSON.parse reads it in a loop, and nothing outside the
  // metadata check walks what it returns, so depth alone can neither overflow the stack nor fill the error log (M11-R42).
  it("answers 400 without an error log when the body is nested 30,000 deep", async () => {
    const fixture = setup();
    const response = await fixture.cloudrop.handler(
      new Request(`${APP_ORIGIN}/api/cloudrop/upload`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: `${"[".repeat(30_000)}${"]".repeat(30_000)}`,
      }),
    );
    expect({ ...(await outcome(response)), logged: fixture.logger.errors }).toEqual({
      status: 400,
      code: "INVALID_INPUT",
      logged: [],
    });
  });
});
