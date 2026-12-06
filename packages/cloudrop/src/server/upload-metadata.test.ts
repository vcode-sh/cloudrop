import { describe, expect, it, vi } from "vitest";
import { APP_ORIGIN, serverFixture } from "../testing/server-fixture.ts";
import { files, png, upload } from "../testing/upload-fixture.ts";
import { allowAnyone, route } from "./route.ts";
import type { StandardSchema } from "./schema.ts";

describe("POST /upload: metadata", () => {
  // JSON has no undefined: null is metadata the client sent, and a route without a schema takes none.
  it("refuses metadata: null on a route without a schema", async () => {
    const { status, body } = await upload(serverFixture({ files }), { route: "files", files: [png()], metadata: null });
    expect({ status, error: body.error }).toEqual({
      status: 400,
      error: { code: "INVALID_METADATA", message: "This upload takes no metadata. Remove it.", retryable: false },
    });
  });

  // JSON.parse reads any depth, but JSON.stringify and a schema's own walk recurse: 5,000 levels in a 10 KB body
  // overflowed the stack before authorize ran, an error log line for any anonymous caller (M11-R42).
  it("refuses 5000 levels before authorize runs, without an error log", async () => {
    const passThrough = {
      "~standard": { version: 1, vendor: "test", validate: (value: unknown) => ({ value }) },
    } as StandardSchema;
    const authorize = vi.fn(allowAnyone);
    const fixture = serverFixture({
      files: route({ accept: "*/*", maxSize: "1GB", metadata: passThrough, authorize }),
    });
    const depth = 5000;
    const response = await fixture.cloudrop.handler(
      new Request(`${APP_ORIGIN}/api/cloudrop/upload`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: `{"route":"files","files":[${JSON.stringify(png())}],"metadata":${"[".repeat(depth)}1${"]".repeat(depth)}}`,
      }),
    );
    const { error } = (await response.json()) as { error?: unknown };
    expect({
      status: response.status,
      error,
      authorized: authorize.mock.calls.length,
      logged: fixture.logger.errors,
    }).toEqual({
      status: 400,
      error: {
        code: "INVALID_METADATA",
        message: "The metadata is nested more than 32 levels deep. Send a flatter value.",
        retryable: false,
      },
      authorized: 0,
      logged: [],
    });
  });
});
