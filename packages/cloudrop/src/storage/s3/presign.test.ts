import { describe, expect, it } from "vitest";
import { R2_RULES } from "../../rules.ts";
import { credentials, driverWith, endpoint, neverCalled } from "../../testing/driver-fixture.ts";
import { createS3Driver } from "../s3-driver.ts";

describe("createS3Driver", () => {
  it("presigns a PUT of exactly the single-PUT limit and rejects one byte more", async () => {
    const driver = driverWith(neverCalled);
    const options = { type: "video/mp4", expiresIn: 60 };
    const atLimit = await driver.presignPut("movie.mp4", { ...options, size: R2_RULES.maxSinglePutSize });
    expect(atLimit.data).toEqual({
      method: "PUT",
      url: expect.any(String),
      // Content-Length is signed but not returned: browsers refuse to set it.
      headers: { "content-type": "video/mp4" },
      expiresAt: new Date("2026-11-15T12:01:00Z"),
    });
    const overLimit = await driver.presignPut("movie.mp4", { ...options, size: R2_RULES.maxSinglePutSize + 1 });
    expect(overLimit.error?.code).toBe("INVALID_INPUT");
  });

  // X-Amz-Date has whole seconds, so the URL expires counting from the second the clock was in.
  it("reports the expiry of a URL signed mid-second from the start of that second", async () => {
    const midSecond = new Date("2026-11-15T12:00:00.750Z");
    const driver = createS3Driver({
      endpoint,
      region: "auto",
      bucket: "test",
      credentials,
      rules: R2_RULES,
      fetch: neverCalled,
      now: () => midSecond,
    });
    const put = await driver.presignPut("a.txt", { type: "text/plain", size: 1, expiresIn: 60 });
    const get = await driver.presignGet("a.txt", { expiresIn: 60, signedAt: midSecond });
    expect([put.data?.expiresAt, get.data?.expiresAt]).toEqual([
      new Date("2026-11-15T12:01:00Z"),
      new Date("2026-11-15T12:01:00Z"),
    ]);
  });
});

describe("presignGet", () => {
  it.each<[string, { expiresIn: number; signedAt: Date }]>([
    ["an invalid signing time", { expiresIn: 60, signedAt: new Date(Number.NaN) }],
    ["an expiry that ends in the year 10000", { expiresIn: 3600, signedAt: new Date("9999-12-31T23:30:00Z") }],
  ])("refuses %s without signing", async (_name, options) => {
    expect((await driverWith(neverCalled).presignGet("a.txt", options)).error).toMatchObject({
      code: "INVALID_INPUT",
      message:
        "signedAt must be a valid Date from 1970 on, and the URL must expire before the year 10000. Pass a Date, or omit it to sign at the current time.",
    });
  });
});
