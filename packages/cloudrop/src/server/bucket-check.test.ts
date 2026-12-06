import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudropError, fail } from "../errors.ts";
import type { StorageDriver } from "../storage/driver.ts";
import { serverFixture } from "../testing/server-fixture.ts";
import { allowAnyone, route } from "./route.ts";

const files = route({ accept: "*/*", maxSize: "1MB", authorize: allowAnyone });
const uploadRule = (expose: string, origin = "https://app.example.com") =>
  `<CORSRule><AllowedOrigin>${origin}</AllowedOrigin><AllowedMethod>PUT</AllowedMethod><AllowedHeader>content-type</AllowedHeader><AllowedHeader>content-disposition</AllowedHeader><AllowedHeader>if-none-match</AllowedHeader><AllowedHeader>x-amz-meta-*</AllowedHeader>${expose}</CORSRule>`;
const abortRule =
  "<Rule><ID>abort</ID><Status>Enabled</Status><Filter><Prefix></Prefix></Filter><AbortIncompleteMultipartUpload><DaysAfterInitiation>7</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule>";

/** A server whose storage is the fake with some methods replaced. */
function withStorage(changes: Partial<StorageDriver>) {
  return serverFixture({ files }, { storage: { ...serverFixture({ files }).storage, ...changes } });
}

describe("api.checkBucket", () => {
  it("reports a bucket that is ready for browser uploads", async () => {
    const fixture = serverFixture(
      { files },
      {
        trustedOrigins: ["https://app.example.com"],
        bucketConfig: {
          cors: `<CORSConfiguration>${uploadRule("<ExposeHeader>ETag</ExposeHeader><ExposeHeader>Retry-After</ExposeHeader>")}</CORSConfiguration>`,
          lifecycle: `<LifecycleConfiguration>${abortRule}</LifecycleConfiguration>`,
        },
      },
    );
    expect((await fixture.cloudrop.api.checkBucket()).data).toEqual({
      cors: { status: "ok", message: "Browsers on https://app.example.com can upload and read Retry-After." },
      lifecycle: { status: "ok", message: "Incomplete multipart uploads are aborted after 7 days." },
      publicAccess: { status: "ok", message: "No private route stores files on a public bucket." },
    });
  });

  it("finds CORS rules that block an origin, a missing abort rule and a private route on a public bucket", async () => {
    const privateFiles = route({ accept: "*/*", maxSize: "1MB", authorize: allowAnyone, visibility: "private" });
    const fixture = serverFixture(
      { privateFiles },
      {
        publicUrl: true,
        bucketConfig: {
          // The rule lacks one of the four signed headers, so a browser's preflight fails.
          cors: `<CORSConfiguration>${uploadRule("").replace("<AllowedHeader>if-none-match</AllowedHeader>", "")}</CORSConfiguration>`,
          lifecycle: "<LifecycleConfiguration></LifecycleConfiguration>",
        },
      },
    );
    expect((await fixture.cloudrop.api.checkBucket({ origins: ["https://app.example.com"] })).data).toEqual({
      cors: {
        status: "problem",
        message:
          "The bucket's CORS rules do not let https://app.example.com upload: a browser there blocks every upload. Add a rule that allows PUT from there with the headers content-type, content-disposition, if-none-match, x-amz-meta-cloudrop-id, and expose Retry-After in it.",
      },
      lifecycle: {
        status: "problem",
        message:
          "No enabled lifecycle rule aborts incomplete multipart uploads across the bucket, so abandoned uploads keep their parts stored. Add one (R2 creates a 7-day rule by default).",
      },
      publicAccess: {
        status: "problem",
        message:
          "Private routes (privateFiles) store files on a bucket with a public URL: anyone who learns a key can read the file.",
      },
    });
  });

  // Measured on R2, 2026-11-21: the first rule that matches the whole request answers it, never a later one
  // (r2-spike-findings.md, "Which CORS rule answers when several match").
  it("names the earlier rule that answers uploads in place of the one that exposes Retry-After", async () => {
    const anyOrigin =
      "<CORSRule><AllowedOrigin>*</AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedMethod>PUT</AllowedMethod><AllowedHeader>*</AllowedHeader></CORSRule>";
    const ours = uploadRule(
      "<ID>cloudrop-uploads</ID><ExposeHeader>ETag</ExposeHeader><ExposeHeader>Retry-After</ExposeHeader>",
    );
    const check = async (cors: string) => {
      const fixture = serverFixture(
        { files },
        { bucketConfig: { cors: `<CORSConfiguration>${cors}</CORSConfiguration>` } },
      );
      return (await fixture.cloudrop.api.checkBucket({ origins: ["https://app.example.com"] })).data?.cors;
    };
    const advice =
      'Rule 1 (no ID) answers uploads from https://app.example.com and does not expose Retry-After, so after a 429 or 503 a page cannot wait as long as the bucket asks. It stands before rule "cloudrop-uploads", which exposes it: the storage service answers a request with the first rule that matches it, never a later one. Add Retry-After to its exposed headers, or put a rule that exposes it before it.';
    expect(await check(anyOrigin + ours)).toEqual({
      status: "ok",
      message: `Browsers on https://app.example.com can upload. ${advice}`,
      advice,
    });
    expect(await check(ours + anyOrigin)).toEqual({
      status: "ok",
      message: "Browsers on https://app.example.com can upload and read Retry-After.",
    });
  });

  it("reports unknown, never missing, when the credentials may not read the settings", async () => {
    const { cloudrop } = serverFixture({ files });
    const report = await cloudrop.api.checkBucket({ origins: ["https://app.example.com"] });
    expect([report.data?.cors.status, report.data?.lifecycle.status]).toEqual(["unknown", "unknown"]);
  });

  it("fails, instead of reporting unknown, when the storage is unreachable", async () => {
    const error = new CloudropError("STORAGE_UNREACHABLE", "Could not reach the storage service.", { retryable: true });
    const fixture = withStorage({ getBucketCors: async () => fail(error) });
    expect(await fixture.cloudrop.api.checkBucket({ origins: ["https://app.example.com"] })).toEqual({
      data: null,
      error,
    });
  });

  // Origins are echoed in the report, so only exact origins may reach it: no credentials or wildcard patterns.
  it.for<{ name: string; options: { origins: string[] }; message: string }>([
    // What stands before "@" may be a password, and the message goes to a log: it is never repeated (M11-R115).
    {
      name: "an origin with credentials",
      options: { origins: ["https://user:secret@app.example.com"] },
      message:
        "checkBucket: An origin holds no user name or password, so this one is not repeated here. Use https://app.example.com: an origin is the scheme, host and port, with no path.",
    },
    // A bucket rule may hold a pattern, but a page's origin never is one, so a check for it would match no page.
    {
      name: "a pattern",
      options: { origins: ["https://*.example.org"] },
      message:
        'checkBucket: "https://*.example.org" is a pattern, not an origin. Name each origin your pages upload from, such as https://app.example.com.',
    },
  ])("refuses $name", async ({ options, message }) => {
    const { cloudrop } = serverFixture({ files }, { bucketConfig: {} });
    expect(await cloudrop.api.checkBucket(options)).toMatchObject({
      data: null,
      error: { code: "INVALID_INPUT", message },
    });
  });
});

describe("development start-up warnings", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("checks the bucket once, on the first request in development, and logs each problem", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const fixture = serverFixture(
      { files },
      {
        trustedOrigins: ["https://app.example.com"],
        bucketConfig: { cors: "<CORSConfiguration></CORSConfiguration>" },
      },
    );
    // A check starts both reads before its first await, so a second check would have called them by the time the
    // second request is answered: counting the calls needs no wait.
    const corsReads = vi.spyOn(fixture.storage, "getBucketCors");
    const lifecycleReads = vi.spyOn(fixture.storage, "getBucketLifecycle");
    await fixture.post("upload", { route: "files", files: [{ name: "a.txt", size: 1, type: "text/plain" }] });
    await fixture.post("upload", { route: "files", files: [{ name: "b.txt", size: 1, type: "text/plain" }] });
    expect([corsReads.mock.calls.length, lifecycleReads.mock.calls.length]).toEqual([1, 1]);
    await vi.waitFor(() =>
      expect(fixture.logger.warnings).toEqual([
        "cloudrop: The bucket's CORS rules do not let https://app.example.com upload: a browser there blocks every upload. Add a rule that allows PUT from there with the headers content-type, content-disposition, if-none-match, x-amz-meta-cloudrop-id, and expose Retry-After in it.",
        "cloudrop: No enabled lifecycle rule aborts incomplete multipart uploads across the bucket, so abandoned uploads keep their parts stored. Add one (R2 creates a 7-day rule by default).",
      ]),
    );
  });

  it("does not warn for the server's internal URL or unused trustedOrigins when a browser uploads cross-origin", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const fixture = serverFixture(
      { files },
      {
        trustedOrigins: ["https://web.example.com", "myapp://app"],
        // Lifecycle is left out so its warning proves the check finished: cors runs before lifecycle in report.data.
        bucketConfig: {
          cors: `<CORSConfiguration>${uploadRule("<ExposeHeader>Retry-After</ExposeHeader>", "https://web.example.com")}</CORSConfiguration>`,
        },
      },
    );
    await fixture.cloudrop.handler(
      new Request("http://api.example.com/api/cloudrop/upload", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://web.example.com" },
        body: JSON.stringify({ route: "files", files: [{ name: "a.txt", size: 1, type: "text/plain" }] }),
      }),
    );
    await vi.waitFor(() => expect(fixture.logger.warnings.length).toBeGreaterThan(0));
    expect(fixture.logger.warnings).toEqual([
      "cloudrop: No enabled lifecycle rule aborts incomplete multipart uploads across the bucket, so abandoned uploads keep their parts stored. Add one (R2 creates a 7-day rule by default).",
    ]);
  });

  it("checks CORS once per allowed browser origin without repeating lifecycle warnings", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const fixture = serverFixture(
      { files },
      {
        trustedOrigins: ["https://web.example.com", "https://admin.example.com"],
        bucketConfig: {
          cors: `<CORSConfiguration>${uploadRule("<ExposeHeader>Retry-After</ExposeHeader>", "https://web.example.com")}</CORSConfiguration>`,
        },
      },
    );
    const corsReads = vi.spyOn(fixture.storage, "getBucketCors");
    const lifecycleReads = vi.spyOn(fixture.storage, "getBucketLifecycle");
    const send = (origin?: string) =>
      fixture.cloudrop.handler(
        new Request("http://api.example.com/api/cloudrop/upload", {
          method: "POST",
          headers: origin ? { "content-type": "application/json", origin } : { "content-type": "application/json" },
          body: JSON.stringify({ route: "files", files: [{ name: "a.txt", size: 1, type: "text/plain" }] }),
        }),
      );
    // An originless (native/server) first request checks lifecycle, not the API URL's CORS.
    await send();
    await send("https://web.example.com");
    await send("https://admin.example.com");
    await send("https://admin.example.com");
    await vi.waitFor(() => expect(fixture.logger.warnings).toHaveLength(2));
    expect([corsReads.mock.calls.length, lifecycleReads.mock.calls.length]).toEqual([3, 1]);
    expect(fixture.logger.warnings).toEqual([
      "cloudrop: No enabled lifecycle rule aborts incomplete multipart uploads across the bucket, so abandoned uploads keep their parts stored. Add one (R2 creates a 7-day rule by default).",
      "cloudrop: The bucket's CORS rules do not let https://admin.example.com upload: a browser there blocks every upload. Add a rule that allows PUT from there with the headers content-type, content-disposition, if-none-match, x-amz-meta-cloudrop-id, and expose Retry-After in it.",
    ]);
  });

  it("does not check the bucket outside development", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const fixture = serverFixture({ files });
    await fixture.post("upload", { route: "files", files: [{ name: "a.txt", size: 1, type: "text/plain" }] });
    expect(fixture.storageCalls).toEqual([]);
  });
});
