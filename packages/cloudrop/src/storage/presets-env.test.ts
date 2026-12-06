// The presets' environment settings (M4-F16, M4-F17): read on first use, so a build without secrets can import the
// server; explicit options are still checked at construction, and development still checks everything at start.

import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeR2 } from "../testing/fake-r2.ts";
import { ACCOUNT, firstUseError, thrownBy } from "../testing/presets-fixture.ts";
import { r2, s3 } from "./presets.ts";

const credentials = { accessKeyId: "key", secretAccessKey: "secret" };

afterEach(() => vi.unstubAllEnvs());

function stubR2Env(values: Record<string, string>): void {
  for (const setting of ["BUCKET", "ACCOUNT_ID", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"]) {
    vi.stubEnv(`CLOUDROP_R2_${setting}`, values[setting] ?? "");
  }
}

describe("storage presets and the environment", () => {
  it("s3() takes every setting from the environment, and an empty option counts as unset", async () => {
    vi.stubEnv("CLOUDROP_S3_ENDPOINT", "http://127.0.0.1:19000");
    vi.stubEnv("CLOUDROP_S3_REGION", "eu-west-1");
    vi.stubEnv("CLOUDROP_S3_BUCKET", "media");
    vi.stubEnv("CLOUDROP_S3_ACCESS_KEY_ID", "key");
    vi.stubEnv("CLOUDROP_S3_SECRET_ACCESS_KEY", "secret");
    const requests: Request[] = [];
    const driver = s3({
      endpoint: "",
      fetch: async (input, init) => {
        requests.push(new Request(input, init));
        return new Response(null, { status: 404 });
      },
    });
    await driver.head("a");
    expect(requests[0]?.url).toBe("http://127.0.0.1:19000/media/a");
    expect(requests[0]?.headers.get("authorization")).toContain("Credential=key/");
    expect(requests[0]?.headers.get("authorization")).toContain("/eu-west-1/s3/aws4_request");
  });

  // Nothing in the app's code passed the value, so the message must say which variable holds it.
  it("names CLOUDROP_R2_ACCOUNT_ID when it holds an invalid value", async () => {
    stubR2Env({ BUCKET: "media", ACCOUNT_ID: "abc123", ACCESS_KEY_ID: "key", SECRET_ACCESS_KEY: "secret" });
    expect(await firstUseError(r2())).toMatchObject({
      code: "INVALID_CONFIG",
      message:
        "The R2 account ID must be 32 hexadecimal characters (0-9, a-f); this one has 6 characters. Copy it from the R2 overview page in the Cloudflare dashboard. Environment variables with an invalid value: CLOUDROP_R2_ACCOUNT_ID.",
    });
  });

  it("reads the environment again until the settings are complete, then keeps them", async () => {
    stubR2Env({ BUCKET: "media" });
    const fake = createFakeR2({ bucket: "media", credentials });
    const driver = r2({ fetch: fake.fetch });
    expect((await firstUseError(driver))?.code).toBe("INVALID_CONFIG");
    stubR2Env({ BUCKET: "media", ACCOUNT_ID: ACCOUNT, ACCESS_KEY_ID: "key", SECRET_ACCESS_KEY: "secret" });
    expect(await driver.head("a.txt")).toEqual({ data: null, error: null });
    stubR2Env({});
    expect(await driver.head("a.txt")).toEqual({ data: null, error: null });
  });

  it("checks the environment at construction in development, so a dev server fails at start", () => {
    vi.stubEnv("NODE_ENV", "development");
    stubR2Env({ BUCKET: "media" });
    expect(thrownBy(() => r2())).toMatchObject({
      code: "INVALID_CONFIG",
      message: expect.stringContaining("Missing R2 settings: accountId (CLOUDROP_R2_ACCOUNT_ID)"),
    });
  });
});
