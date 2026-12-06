import { describe, expect, it } from "vitest";
import { bucket, ENV, ORIGIN, run } from "./command-fixture.ts";

// A rule that lets ORIGIN upload and read what the client reads, and R2's default 7-day multipart rule.
const READY = {
  cors: `<CORSConfiguration><CORSRule><AllowedOrigin>${ORIGIN}</AllowedOrigin><AllowedMethod>PUT</AllowedMethod><AllowedHeader>content-type</AllowedHeader><AllowedHeader>content-disposition</AllowedHeader><AllowedHeader>if-none-match</AllowedHeader><AllowedHeader>x-amz-meta-cloudrop-id</AllowedHeader><ExposeHeader>ETag</ExposeHeader><ExposeHeader>Retry-After</ExposeHeader></CORSRule></CORSConfiguration>`,
  lifecycle:
    "<LifecycleConfiguration><Rule><ID>Default Multipart Abort Rule</ID><Status>Enabled</Status><Filter><Prefix></Prefix></Filter><AbortIncompleteMultipartUpload><DaysAfterInitiation>7</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule></LifecycleConfiguration>",
};

const doctor = (options?: Parameters<typeof run>[1]) => run(["doctor", "--origin", ORIGIN], options);
const without = (name: keyof typeof ENV) => ({ ...ENV, [name]: undefined });

describe("cloudrop doctor", () => {
  it("reports every check as ok and exits 0 for a ready setup", async () => {
    const result = await doctor({ fetch: bucket(READY).fetch });
    expect(result.lines).toEqual([
      `cloudrop doctor: checking R2 settings, the bucket and its rules for ${ORIGIN}.`,
      "ok           R2 settings are present and valid (CLOUDROP_R2_*).",
      "ok           CLOUDROP_SECRET is set.",
      "ok           The bucket answers, and these credentials may list it.",
      `ok           CORS: Browsers on ${ORIGIN} can upload and read Retry-After.`,
      "ok           Lifecycle: Incomplete multipart uploads are aborted after 7 days.",
      "No problems found.",
    ]);
    expect([result.code, result.stderr]).toEqual([0, ""]);
  });

  it("names a missing variable, checks no bucket and exits 1", async () => {
    const result = await doctor({ env: without("CLOUDROP_R2_BUCKET") });
    expect(result.code).toBe(1);
    expect(result.lines).toContain("PROBLEM      CLOUDROP_R2_BUCKET is not set. Set it to the bucket's name.");
    expect(result.lines).toContain("NOT CHECKED  The bucket and its rules: fix the settings above first.");
    expect(result.lines.at(-1)).toBe("1 problem found. Fix it, then run doctor again.");
  });

  it("reports a short secret as a problem", async () => {
    const result = await doctor({ env: { ...ENV, CLOUDROP_SECRET: "too-short-secret" }, fetch: bucket(READY).fetch });
    expect([result.code, result.lines[2]]).toEqual([
      1,
      "PROBLEM      CLOUDROP_SECRET has fewer than 32 characters. Generate one with `openssl rand -base64 32`.",
    ]);
  });

  // A HEAD of a missing key answers 404 with no body whether or not the bucket exists, so it cannot prove the bucket.
  it("reports a bucket that does not exist", async () => {
    const result = await doctor({
      env: { ...ENV, CLOUDROP_R2_BUCKET: "another-bucket-name" },
      fetch: bucket(READY).fetch,
    });
    expect(result.code).toBe(1);
    expect(result.lines[3]).toBe(
      "PROBLEM      Bucket: The bucket does not exist. Check CLOUDROP_R2_BUCKET, the bucket's name. A bucket in a jurisdiction also needs --jurisdiction.",
    );
    expect(result.lines[4]).toBe("NOT CHECKED  CORS and lifecycle rules: the bucket did not answer.");
  });

  const unreachable = () => Promise.reject(new TypeError("fetch failed"));
  const answers = (status: number) => () => Promise.resolve(new Response("", { status }));
  // A wrong account ID gives R2 an endpoint that does not answer; a wrong key gets 401 from R2.
  it.each([
    {
      name: "an unreachable R2 endpoint",
      fetch: unreachable,
      line: "PROBLEM      Bucket: Could not reach the storage service. Check the endpoint and the network connection, then retry. The R2 endpoint is built from CLOUDROP_R2_ACCOUNT_ID: check that it is your account ID.",
    },
    {
      name: "an access key the service does not know",
      fetch: answers(401),
      line: "PROBLEM      Bucket: The storage service refused these credentials (HTTP 401). Check CLOUDROP_R2_ACCESS_KEY_ID and CLOUDROP_R2_SECRET_ACCESS_KEY, that the token may read and write objects in the bucket named by CLOUDROP_R2_BUCKET, and that the bucket exists. A bucket in a jurisdiction also needs --jurisdiction.",
    },
  ])("names the settings to check for $name", async ({ fetch, line }) => {
    const result = await doctor({ fetch });
    expect([result.code, result.lines[3]]).toEqual([1, line]);
  });

  it("keeps the storage's own advice for a refusal that is not about the credentials", async () => {
    const skewed = () =>
      Promise.resolve(new Response("<Error><Code>RequestTimeTooSkewed</Code></Error>", { status: 403 }));
    const result = await doctor({ fetch: skewed });
    expect(result.lines[3]).toBe(
      "PROBLEM      Bucket: This server's clock is more than 15 minutes off from the storage service's clock. Sync the clock (NTP), then retry.",
    );
  });

  it("reports rules an object token cannot read as not checked, with how to check them, and exits 0", async () => {
    const result = await doctor({ fetch: bucket().fetch });
    expect(result.code).toBe(0);
    expect(result.lines.slice(4)).toEqual([
      "NOT CHECKED  CORS: These storage credentials may not read the bucket's CORS rules (R2 object tokens cannot). Check it with an admin read token or in the dashboard. By hand, with Wrangler's own sign-in: npx wrangler r2 bucket cors list acme-uploads-7f3",
      "NOT CHECKED  Lifecycle: These storage credentials may not read the bucket's lifecycle rules (R2 object tokens cannot). Check it with an admin read token or in the dashboard. By hand, with Wrangler's own sign-in: npx wrangler r2 bucket lifecycle list acme-uploads-7f3",
      "No problems found. 2 checks could not run; see above.",
    ]);
  });

  it("reports a CORS rule that blocks an origin, with the setup command that fixes it", async () => {
    const result = await run(["doctor", "--origin", ORIGIN, "--origin", "http://localhost:5173"], {
      fetch: bucket(READY).fetch,
    });
    expect(result.code).toBe(1);
    expect(result.lines[4]).toBe(
      "PROBLEM      CORS: The bucket's CORS rules do not let http://localhost:5173 upload: a browser there blocks every upload. Add a rule that allows PUT from there with the headers content-type, content-disposition, if-none-match, x-amz-meta-cloudrop-id, and expose Retry-After in it. Run: npx cloudrop setup --origin https://app.example.com --origin http://localhost:5173 --apply",
    );
  });
});
