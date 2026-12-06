import { describe, expect, it } from "vitest";
import type { Result } from "../errors.ts";
import { R2_RULES } from "../rules.ts";
import { credentials, driverWith, endpoint, lastModified, neverCalled, now, setup } from "../testing/driver-fixture.ts";
import type { StorageDriver } from "./driver.ts";
import { createS3Driver } from "./s3-driver.ts";

describe("createS3Driver", () => {
  it("accepts missing or null options from plain JavaScript", async () => {
    const { fake, driver } = setup();
    expect((await driver.put("a.txt", "x", null as never)).error).toBeNull();
    const created = await driver.createMultipart("b.bin", undefined as never);
    if (created.error) throw created.error;
    const { uploadId } = created.data;
    const signed = await driver.presignPart("b.bin", uploadId, 1, { size: 1, expiresIn: 60 });
    if (signed.error) throw signed.error;
    await fake.fetch(signed.data.url, { method: "PUT", headers: signed.data.headers, body: new Uint8Array(1) });
    const parts = await driver.listParts("b.bin", uploadId);
    if (parts.error) throw parts.error;
    expect((await driver.completeMultipart("b.bin", uploadId, parts.data, null as never)).error).toBeNull();
    expect((await driver.list("", null as never)).data?.items.map((item) => item.key)).toEqual(["a.txt", "b.bin"]);
  });

  const keyMessage = "The object key contains a '.' or '..' segment. Use plain path segments.";
  const checksumMessage =
    'The CRC32C checksum must be the base64 of 4 bytes, such as "4waSgw==". Compute it from the exact bytes you send.';
  const bufferMessage =
    "The body's buffer is detached or shared (a SharedArrayBuffer). Copy the bytes into a new Uint8Array first.";
  const detachedBuffer = () => {
    const buffer = new ArrayBuffer(4);
    buffer.transfer();
    return buffer;
  };
  it.each<[string, (driver: StorageDriver) => Promise<Result<unknown>>, string]>([
    ["a '..' key segment", (driver) => driver.head("a/../b"), keyMessage],
    // Hashing either one would throw a TypeError out of put.
    [
      "a body over a SharedArrayBuffer",
      (driver) => driver.put("a.txt", new Uint8Array(new SharedArrayBuffer(4)) as never),
      bufferMessage,
    ],
    ["a detached ArrayBuffer body", (driver) => driver.put("a.txt", detachedBuffer()), bufferMessage],
    [
      "a part over the part size limit",
      (driver) => driver.presignPart("a.txt", "u", 1, { size: R2_RULES.maxPartSize + 1, expiresIn: 60 }),
      "The part is over the part size limit of 4.995 GiB. Use smaller parts.",
    ],
    [
      "a malformed checksum on put",
      (driver) => driver.put("a.txt", "x", { checksumCrc32c: "4waSgw==x" }),
      checksumMessage,
    ],
  ])("rejects %s before any request", async (_name, call, message) => {
    const result = await call(driverWith(neverCalled));
    expect(result.error).toMatchObject({ code: "INVALID_INPUT", retryable: false, message });
  });

  it.each([
    [
      "a query",
      `${endpoint}?x-id=1`,
      "The storage endpoint must be an http or https URL with no query or fragment, such as https://<account ID>.r2.cloudflarestorage.com.",
    ],
    [
      "user info",
      "https://user:pass@account.r2.cloudflarestorage.com",
      "The storage endpoint contains a user name or password. Remove it; cloudrop takes credentials only as accessKeyId and secretAccessKey.",
    ],
    [
      "a malformed escape inside the path",
      `${endpoint}/a%zz/b`,
      "The storage endpoint's path contains a malformed percent escape, or one that is not valid UTF-8 (such as %zz or %FF). Write a literal percent sign as %25.",
    ],
  ])("rejects an endpoint with %s when it is created, naming the problem", (_name, badEndpoint, message) => {
    expect(() =>
      createS3Driver({ endpoint: badEndpoint, region: "auto", bucket: "test", credentials, rules: R2_RULES }),
    ).toThrow(expect.objectContaining({ code: "INVALID_CONFIG", message }));
  });

  it("accepts an escaped slash in the endpoint's path and signs the path as sent", async () => {
    const paths: string[] = [];
    const driver = createS3Driver({
      endpoint: `${endpoint}/a%2Fb`,
      region: "auto",
      bucket: "test",
      credentials,
      rules: R2_RULES,
      now,
      fetch: async (input) => {
        paths.push(new URL(input.toString()).pathname);
        return new Response(null, { status: 404 });
      },
    });
    expect((await driver.head("k")).error).toBeNull();
    expect(paths).toEqual(["/a%2Fb/test/k"]);
  });

  it("signs and sends every request under the endpoint's path prefix, but names a copy source without it", async () => {
    const requests: (string | null)[][] = [];
    const driver = createS3Driver({
      endpoint: `${endpoint}/cdn-cgi/s3/`,
      region: "auto",
      bucket: "test",
      credentials,
      rules: R2_RULES,
      now,
      fetch: async (input, init) => {
        const method = init?.method ?? "GET";
        requests.push([
          method,
          new URL(input.toString()).pathname,
          new Headers(init?.headers).get("x-amz-copy-source"),
        ]);
        const body = new Headers(init?.headers).has("x-amz-copy-source")
          ? "<CopyObjectResult><ETag>&quot;e&quot;</ETag></CopyObjectResult>"
          : null;
        return new Response(body, {
          headers: { etag: '"e"', "content-length": "1", "last-modified": lastModified },
        });
      },
    });
    expect((await driver.put("a b.txt", "x")).error).toBeNull();
    expect((await driver.copy("a b.txt", "c.txt")).error).toBeNull();
    expect(requests).toEqual([
      ["PUT", "/cdn-cgi/s3/test/a%20b.txt", null],
      ["HEAD", "/cdn-cgi/s3/test/a%20b.txt", null],
      ["PUT", "/cdn-cgi/s3/test/c.txt", "/test/a%20b.txt"],
    ]);
  });
});
