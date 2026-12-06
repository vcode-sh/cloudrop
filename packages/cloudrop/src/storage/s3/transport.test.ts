import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { MiB, R2_RULES } from "../../rules.ts";
import { credentials, driverWith, endpoint, stubbed, timesOut } from "../../testing/driver-fixture.ts";
import { createS3Driver } from "../s3-driver.ts";

describe("createS3Driver", () => {
  it("never passes on a platform error that quotes the Authorization header", async () => {
    const changing = { ...credentials };
    const driver = createS3Driver({ endpoint, region: "auto", bucket: "test", credentials: changing, rules: R2_RULES });
    // Construction refuses a line break, so only a value changed afterwards reaches fetch, which refuses the header and
    // (on Node) quotes it, access key ID and signature included.
    changing.accessKeyId = "AKIDEXAMPLE\n";
    expect((await driver.head("a.txt")).error).toMatchObject({ code: "STORAGE_UNREACHABLE", cause: undefined });
  });

  const quote = "Invalid header value: AWS4-HMAC-SHA256 Credential=AKID/...";
  // Ten wrappers around a harmless error: past the inspected depth, so its contents are unknown.
  const deepChain = Array.from({ length: 10 }).reduce<Error>(
    (cause) => new Error("wrapped", { cause }),
    new Error("getaddrinfo ENOTFOUND"),
  );
  it.each([
    ["an Error quoting credentials", new Error(quote)],
    ["more links than it inspects", deepChain],
  ])("drops a platform error whose cause chain holds %s", async (_name, cause) => {
    const quoting = stubbed(() => Promise.reject(new TypeError("fetch failed", { cause })));
    expect((await driverWith(quoting).head("a.txt")).error).toMatchObject({
      code: "STORAGE_UNREACHABLE",
      cause: undefined,
    });
  });

  it("keeps a platform error's cause when nothing in its chain quotes credentials", async () => {
    const plain = new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND") });
    const result = await driverWith(stubbed(() => Promise.reject(plain))).head("a.txt");
    expect(result.error?.cause).toBe(plain);
  });

  it("drops a getter cause it cannot inspect without throwing", async () => {
    const unreadableCause = {
      get message(): string {
        throw new Error("The message cannot be read.");
      },
    };
    const result = await driverWith(stubbed(() => Promise.reject(unreadableCause))).head("a.txt");
    expect(result.error).toMatchObject({ code: "STORAGE_UNREACHABLE", retryable: true, cause: undefined });
  });

  it("reports a timed-out HEAD as retryable and says how long it waited", async () => {
    const result = await driverWith(timesOut).head("a.txt");
    expect(result.error).toMatchObject({
      code: "STORAGE_UNREACHABLE",
      retryable: true,
      message: "The storage service did not answer within 30 seconds. Retry the request.",
    });
  });

  it("treats a 200 response with an Error body from completeMultipart as a retryable failure", async () => {
    const hidden = stubbed(async () => new Response("<Error><Code>InternalError</Code></Error>", { status: 200 }));
    expect((await driverWith(hidden).completeMultipart("a", "u", [{ partNumber: 1, etag: "e" }])).error).toMatchObject({
      code: "STORAGE_ERROR",
      retryable: true,
      storageCode: "InternalError",
    });
  });

  it("refuses a full body when the storage ignored the byte range", async () => {
    const result = await driverWith(stubbed(async () => new Response("whole object", { status: 200 }))).getRange(
      "a.txt",
      0,
      3,
    );
    expect(result.error).toMatchObject({
      code: "STORAGE_ERROR",
      status: 200,
      message: "The storage service ignored the byte range. Check that the endpoint supports ranged GET.",
    });
  });

  /** An answer whose body is 32 chunks of 1 MiB, the first starting with `start`, and what the driver did with it. */
  function megabytes(status: number, start = "") {
    const read = { chunks: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>(
      {
        pull(controller) {
          if (read.chunks === 32) return controller.close();
          const chunk = new Uint8Array(MiB);
          if (read.chunks === 0) chunk.set(new TextEncoder().encode(start));
          read.chunks += 1;
          controller.enqueue(chunk);
        },
        cancel() {
          read.cancelled = true;
        },
      },
      // Nothing is produced ahead of a read, so the count is what the driver asked for.
      { highWaterMark: 0 },
    );
    return { fetch: stubbed(async () => new Response(body, { status })), read };
  }
  const tooLarge = "The storage endpoint sent more data than an S3 answer holds. Check the endpoint setting.";

  it("reads only the start of an error body, where S3 names its code", async () => {
    const { fetch, read } = megabytes(403, "<Error><Code>AccessDenied</Code>");
    expect((await driverWith(fetch).list("")).error).toMatchObject({
      code: "STORAGE_DENIED",
      storageCode: "AccessDenied",
    });
    expect(read).toEqual({ chunks: 1, cancelled: true });
  });

  it("stops reading a listing larger than any S3 listing of 1,000 keys", async () => {
    const { fetch, read } = megabytes(200, "<ListBucketResult>");
    expect((await driverWith(fetch).list("")).error).toMatchObject({
      code: "STORAGE_ERROR",
      retryable: false,
      message: tooLarge,
    });
    // 8 MiB is the limit, so the ninth chunk is the first one past it.
    expect(read).toEqual({ chunks: 9, cancelled: true });
  });

  it("cuts off a ranged answer that carries more bytes than the range", async () => {
    const { fetch, read } = megabytes(206);
    expect((await driverWith(fetch).getRange("a.txt", 0, 4095)).error).toMatchObject({
      code: "STORAGE_ERROR",
      message: tooLarge,
    });
    expect(read).toEqual({ chunks: 1, cancelled: true });
  });

  /** An answer as node-fetch and cross-fetch give it: the body is a Node stream, which has no reader (M11-R251). */
  function nodeStreamAnswer(status: number, text: string) {
    const bytes = new TextEncoder().encode(text);
    const body = Readable.from([bytes]);
    const answer = {
      ok: status < 300,
      status,
      redirected: false,
      headers: new Headers(),
      body,
      arrayBuffer: async () => bytes.buffer,
    };
    return { fetch: stubbed(async () => answer as unknown as Response), body };
  }

  it("reads an answer whose body is a Node stream", async () => {
    const result = await driverWith(nodeStreamAnswer(206, "abcd").fetch).getRange("a.txt", 0, 3);
    expect(result.data).toEqual(new Uint8Array([97, 98, 99, 100]));
  });

  it("destroys an unread Node stream and says the byte range was ignored", async () => {
    const { fetch, body } = nodeStreamAnswer(200, "whole object");
    expect((await driverWith(fetch).getRange("a.txt", 0, 3)).error).toMatchObject({
      code: "STORAGE_ERROR",
      message: "The storage service ignored the byte range. Check that the endpoint supports ranged GET.",
    });
    expect(body.destroyed).toBe(true);
  });
});
