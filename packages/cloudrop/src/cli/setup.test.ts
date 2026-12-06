import { describe, expect, it } from "vitest";
import type { BucketLifecycleRule, FetchLike } from "../storage/driver.ts";
import { bucket, ORIGIN, run } from "./command-fixture.ts";

// Rules the bucket's owner made: setup must keep them as they are.
const PUBLIC_READS =
  "<CORSRule><ID>public-reads</ID><AllowedOrigin>*</AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedMethod>HEAD</AllowedMethod></CORSRule>";
const EXPIRE_LOGS =
  "<ID>expire-logs</ID><Filter><And><Prefix>logs/</Prefix><Tag><Key>tier</Key><Value>cold</Value></Tag></And></Filter><Status>Enabled</Status><Expiration><Days>30</Days></Expiration>";
const FOREIGN = {
  cors: `<CORSConfiguration>${PUBLIC_READS}</CORSConfiguration>`,
  lifecycle: `<LifecycleConfiguration><Rule>${EXPIRE_LOGS}</Rule></LifecycleConfiguration>`,
};

const publicReads = {
  id: "public-reads",
  allowedOrigins: ["*"],
  allowedMethods: ["GET", "HEAD"],
  allowedHeaders: [],
  exposeHeaders: [],
};
const uploadsFor = (...origins: string[]) => ({
  id: "cloudrop-uploads",
  allowedOrigins: origins,
  allowedMethods: ["PUT", "GET", "HEAD"],
  allowedHeaders: ["content-type", "content-disposition", "if-none-match", "x-amz-meta-cloudrop-id"],
  exposeHeaders: ["ETag", "Retry-After"],
  maxAgeSeconds: 3600,
});
const abortRule = { id: "cloudrop-abort-incomplete", enabled: true, prefix: "", abortIncompleteMultipartUploadDays: 1 };
const fields = (rules: BucketLifecycleRule[] | null) => rules?.map(({ sourceXml: _, ...rule }) => rule);

const apply = (...extra: string[]) => ["setup", "--origin", ORIGIN, "--apply", ...extra];

describe("cloudrop setup without --apply", () => {
  it("prints both rules in R2 and S3 formats and the commands for both services when no settings name one", async () => {
    const result = await run(["setup", "--origin", ORIGIN], { env: {} });
    expect(result.code).toBe(0);
    const r2Rule = {
      id: "cloudrop-uploads",
      allowed: {
        origins: [ORIGIN],
        methods: ["PUT", "GET", "HEAD"],
        headers: ["content-type", "content-disposition", "if-none-match", "x-amz-meta-cloudrop-id"],
      },
      exposeHeaders: ["ETag", "Retry-After"],
      maxAgeSeconds: 3600,
    };
    expect(result.stdout).toContain(JSON.stringify({ rules: [r2Rule] }, null, 2));
    const { id: _, ...s3Fields } = uploadsFor(ORIGIN);
    expect(result.stdout).toContain(
      JSON.stringify(
        {
          CORSRules: [
            {
              ID: "cloudrop-uploads",
              AllowedOrigins: s3Fields.allowedOrigins,
              AllowedMethods: s3Fields.allowedMethods,
              AllowedHeaders: s3Fields.allowedHeaders,
              ExposeHeaders: s3Fields.exposeHeaders,
              MaxAgeSeconds: 3600,
            },
          ],
        },
        null,
        2,
      ),
    );
    expect(result.lines).toEqual(
      expect.arrayContaining([
        "  npx wrangler r2 bucket cors set <bucket> --file cors.json",
        "  npx wrangler r2 bucket lifecycle add <bucket> cloudrop-abort-incomplete --abort-multipart-days 1",
        "  aws s3api put-bucket-cors --bucket <bucket> --cors-configuration file://cors-s3.json --endpoint-url <endpoint>",
        "Replace <bucket> with the bucket's name and <endpoint> with the service's S3 endpoint: the command prints them only once the storage settings are all set and valid.",
      ]),
    );
  });
});

describe("cloudrop setup --apply", () => {
  it("adds cloudrop's rules and keeps a foreign CORS rule and a foreign lifecycle rule", async () => {
    const storage = bucket(FOREIGN);
    const result = await run(apply(), { fetch: storage.fetch });
    expect(result.code).toBe(0);
    expect(await storage.cors()).toEqual([publicReads, uploadsFor(ORIGIN)]);
    const lifecycle = await storage.lifecycle();
    expect(fields(lifecycle)).toEqual([{ id: "expire-logs", enabled: true, prefix: "logs/" }, abortRule]);
    expect(lifecycle?.[0]?.sourceXml).toBe(EXPIRE_LOGS);
    expect(result.lines.slice(1, 3)).toEqual([
      `ok           CORS: added rule "cloudrop-uploads" for ${ORIGIN} and kept 1 other rule ("public-reads").`,
      'ok           Lifecycle: added rule "cloudrop-abort-incomplete" (aborts incomplete multipart uploads after 1 day, whole bucket) and kept 1 other rule ("expire-logs").',
    ]);
  });

  it("only adds to its own rule: origins and headers someone added to it stay", async () => {
    const staging = "https://staging.example.com";
    const edited = `<CORSRule><ID>cloudrop-uploads</ID><AllowedOrigin>${ORIGIN}</AllowedOrigin><AllowedOrigin>${staging}</AllowedOrigin><AllowedMethod>PUT</AllowedMethod><AllowedHeader>Content-Type</AllowedHeader><AllowedHeader>x-amz-checksum-crc32c</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>600</MaxAgeSeconds></CORSRule>`;
    const storage = bucket({ cors: `<CORSConfiguration>${edited}</CORSConfiguration>`, lifecycle: FOREIGN.lifecycle });
    const dryRun = await run(apply("--dry-run"), { fetch: storage.fetch });
    expect(dryRun.lines[1]).toBe(
      'dry run      CORS: would add methods GET, HEAD; headers content-disposition, if-none-match, x-amz-meta-cloudrop-id; exposed headers Retry-After to rule "cloudrop-uploads".',
    );
    expect((await run(apply(), { fetch: storage.fetch })).code).toBe(0);
    expect(await storage.cors()).toEqual([
      {
        id: "cloudrop-uploads",
        allowedOrigins: [ORIGIN, staging],
        allowedMethods: ["PUT", "GET", "HEAD"],
        allowedHeaders: [
          "Content-Type",
          "x-amz-checksum-crc32c",
          "content-disposition",
          "if-none-match",
          "x-amz-meta-cloudrop-id",
        ],
        exposeHeaders: ["ETag", "Retry-After"],
        maxAgeSeconds: 600,
      },
    ]);
  });

  it("will not touch its own lifecycle rule once someone disabled it, and still writes CORS", async () => {
    const disabled =
      "<LifecycleConfiguration><Rule><ID>cloudrop-abort-incomplete</ID><Filter><Prefix></Prefix></Filter><Status>Disabled</Status><AbortIncompleteMultipartUpload><DaysAfterInitiation>1</DaysAfterInitiation></AbortIncompleteMultipartUpload><Expiration><Days>90</Days></Expiration></Rule></LifecycleConfiguration>";
    const storage = bucket({ cors: FOREIGN.cors, lifecycle: disabled });
    const result = await run(apply(), { fetch: storage.fetch });
    expect([result.code, storage.writes]).toEqual([1, ["PUT ?cors="]]);
    expect(result.lines.at(-1)).toBe("Some rules were not written; see above.");
    expect(result.lines[2]).toBe(
      'PROBLEM      Lifecycle: rule "cloudrop-abort-incomplete" exists but does not abort incomplete multipart uploads across the whole bucket, so someone changed it (disabled it, or gave it a prefix). setup does not change an edited rule: fix or delete it by hand, then run setup again.',
    );
  });

  it("leaves lifecycle rules alone when another rule already aborts uploads across the bucket", async () => {
    const r2Default =
      "<LifecycleConfiguration><Rule><ID>Default Multipart Abort Rule</ID><Status>Enabled</Status><Filter><Prefix></Prefix></Filter><AbortIncompleteMultipartUpload><DaysAfterInitiation>7</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule></LifecycleConfiguration>";
    const storage = bucket({ cors: FOREIGN.cors, lifecycle: r2Default });
    const result = await run(apply(), { fetch: storage.fetch });
    expect(storage.writes).toEqual(["PUT ?cors="]);
    expect(result.lines[2]).toBe(
      'ok           Lifecycle: rule "Default Multipart Abort Rule" already aborts incomplete multipart uploads after 7 days; nothing to change.',
    );
  });

  it("refuses to write anything when the current rules cannot be read", async () => {
    // An object token: reads and writes are both refused, so only the refusal of the read can be seen.
    const storage = bucket();
    const result = await run(apply(), { fetch: storage.fetch });
    expect([result.code, storage.writes]).toEqual([1, []]);
    expect(result.lines.slice(1)).toEqual([
      "PROBLEM      CORS: these credentials may not read the bucket's CORS rules (R2 object tokens cannot), and a write replaces every rule, so none was written. Use credentials that may read and change bucket settings for this step, such as an R2 Admin Read & Write token, or pass --replace to replace every rule with cloudrop's alone.",
      "PROBLEM      Lifecycle: these credentials may not read the bucket's lifecycle rules (R2 object tokens cannot), and a write replaces every rule, so none was written. Use credentials that may read and change bucket settings for this step, such as an R2 Admin Read & Write token, or pass --replace to replace every rule with cloudrop's alone.",
      "Nothing was written.",
    ]);
  });

  it("with --replace, writes cloudrop's rules alone when the current rules cannot be read", async () => {
    const storage = bucket(FOREIGN);
    // The bucket refuses reads of its settings but accepts writes.
    const readsRefused: FetchLike = (input, init) => {
      const request = new Request(input, init);
      const { search } = new URL(request.url);
      const isSettingsRead = request.method === "GET" && (search === "?cors=" || search === "?lifecycle=");
      return isSettingsRead
        ? Promise.resolve(new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }))
        : storage.fetch(request);
    };
    const result = await run(apply("--replace"), { fetch: readsRefused });
    expect(result.code).toBe(0);
    expect(await storage.cors()).toEqual([uploadsFor(ORIGIN)]);
    expect(fields(await storage.lifecycle())).toEqual([abortRule]);
  });

  it("with --replace, still refuses when the read failed for a reason that may pass", async () => {
    const storage = bucket(FOREIGN);
    const readsFail: FetchLike = (input, init) =>
      /\?(cors|lifecycle)=$/.test(String(input)) && (init?.method ?? "GET") === "GET"
        ? Promise.resolve(new Response("<Error><Code>InternalError</Code></Error>", { status: 500 }))
        : storage.fetch(input, init);
    const [replacing, plain] = [
      await run(apply("--replace"), { fetch: readsFail }),
      await run(apply(), { fetch: readsFail }),
    ];
    expect([replacing.code, plain.code, storage.writes]).toEqual([1, 1, []]);
    expect([replacing.lines[1], plain.lines[1]]).toEqual([
      "PROBLEM      CORS: could not read the current rules: The storage service failed. Retry the request. A write replaces every rule, so none was written. --replace applies only when the credentials refuse the read.",
      "PROBLEM      CORS: could not read the current rules: The storage service failed. Retry the request. A write replaces every rule, so none was written.",
    ]);
  });

  it("keeps the CORS rule it wrote when the lifecycle write then fails, and exits 1", async () => {
    const storage = bucket(FOREIGN);
    const lifecycleWriteFails: FetchLike = (input, init) =>
      init?.method === "PUT" && String(input).endsWith("?lifecycle=")
        ? Promise.resolve(new Response("<Error><Code>InternalError</Code></Error>", { status: 500 }))
        : storage.fetch(input, init);
    const result = await run(apply(), { fetch: lifecycleWriteFails });
    expect([result.code, result.lines.slice(1)]).toEqual([
      1,
      [
        `ok           CORS: added rule "cloudrop-uploads" for ${ORIGIN} and kept 1 other rule ("public-reads").`,
        "PROBLEM      Lifecycle: the write failed. The storage service failed. Retry the request.",
        "Some rules were not written; see above.",
      ],
    ]);
    expect(await storage.cors()).toEqual([publicReads, uploadsFor(ORIGIN)]);
    expect(fields(await storage.lifecycle())).toEqual([{ id: "expire-logs", enabled: true, prefix: "logs/" }]);
  });
});
