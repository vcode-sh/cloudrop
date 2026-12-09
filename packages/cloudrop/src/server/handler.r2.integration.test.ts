// The upload protocol against a real R2 bucket: cloudrop.handler signs, the test sends the bytes to R2 over real HTTP,
// as a browser would. Run it with `bun run test:live`, which loads the credentials and redacts them from the output.
// Everything is written under a fresh live-test/cloudrop-<32 hex>/ prefix and deleted by the contract teardown.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { putObject } from "../client/bucket.ts";
import type {
  CompleteResponse,
  DeferredMultipartTicket,
  ErrorResponse,
  MultipartTicket,
  SignedPart,
  SingleTicket,
  UploadResponse,
} from "../protocol/types.ts";
import { MiB, R2_RULES } from "../rules.ts";
import type { FetchLike, StorageDriver } from "../storage/driver.ts";
import { r2 } from "../storage/presets.ts";
import { createS3Driver } from "../storage/s3-driver.ts";
import { toHex } from "../storage/sigv4.ts";
import { memoryStore } from "../testing/memory-store.ts";
import { tokenPayload } from "../testing/server-fixture.ts";
import { offsetBytes, randomPrefix, tearDownRun } from "../testing/storage-contract.ts";
import { type Cloudrop, createCloudrop } from "./cloudrop.ts";
import { allowAnyone, route } from "./route.ts";

const SETTINGS = [
  "CLOUDROP_R2_ACCOUNT_ID",
  "CLOUDROP_R2_BUCKET",
  "CLOUDROP_R2_ACCESS_KEY_ID",
  "CLOUDROP_R2_SECRET_ACCESS_KEY",
] as const;
const ORIGIN = "https://app.example.com";

describe("upload protocol on live R2", () => {
  const prefix = randomPrefix("live-test/");
  const openUploads: { key: string; uploadId: string }[] = [];
  let storage: StorageDriver | undefined;
  let cloudrop: Cloudrop;

  beforeAll(() => {
    const missing = SETTINGS.filter((name) => !process.env[name]);
    if (missing.length > 0) {
      throw new Error(
        `Live R2 settings are missing: ${missing.join(", ")}. Run \`bun run test:live\` with CLOUDROP_R2_ENV_FILE naming a file that sets them, or export them.`,
      );
    }
    // Printed once, so a run stopped before its teardown can name what to delete.
    console.log(`Live R2 upload protocol: writing under ${prefix}`);
    storage = r2({ bucket: process.env.CLOUDROP_R2_BUCKET as string });
    cloudrop = createCloudrop({
      storage,
      // A fresh secret per run: no token from this run is valid anywhere else.
      secret: toHex(crypto.getRandomValues(new Uint8Array(32))),
      // Every key lands under the run prefix, which teardown deletes.
      routes: { live: route({ accept: "*/*", maxSize: "100MB", authorize: allowAnyone }, { prefix: () => prefix }) },
      multipartThreshold: "8MB",
    });
  });

  afterAll(() => tearDownRun(storage && { driver: storage, prefix, openUploads }, []));

  async function call<T>(
    endpoint: string,
    body: unknown,
    server: Pick<Cloudrop, "handler"> = cloudrop,
  ): Promise<{ status: number; body: T & Partial<ErrorResponse> }> {
    const response = await server.handler(
      new Request(`${ORIGIN}/api/cloudrop/${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: (await response.json()) as T & Partial<ErrorResponse> };
  }

  async function put(signed: { url: string; headers: Record<string, string> }, bytes: Uint8Array<ArrayBuffer>) {
    const response = await fetch(signed.url, { method: "PUT", headers: signed.headers, body: bytes });
    await response.arrayBuffer();
    return response.status;
  }

  it("uploads a single file with the signed headers R2 stores, and serves it through a signed download URL", async () => {
    const upload = await call<UploadResponse>("upload", {
      route: "live",
      files: [{ name: "zdjęcie 1.png", size: 1000, type: "image/png" }],
    });
    const ticket = upload.body.files[0] as SingleTicket;
    expect(await put(ticket.put, offsetBytes(1000))).toBe(200);
    expect((await call<CompleteResponse>("complete", { token: ticket.token })).status).toBe(200);
    expect((await cloudrop.api.headObject(ticket.key)).data).toMatchObject({
      size: 1000,
      type: "image/png",
      disposition: "inline; filename=\"zdj_cie 1.png\"; filename*=UTF-8''zdj%C4%99cie%201.png",
      metadata: { "cloudrop-id": ticket.id },
    });
    const link = await cloudrop.api.getUrl(ticket.key, { expiresIn: 300, download: "photo.png" });
    expect(link.error).toBeNull();
    const response = await fetch(link.data?.url ?? "");
    expect({
      status: response.status,
      disposition: response.headers.get("content-disposition"),
      bytes: new Uint8Array(await response.arrayBuffer()),
    }).toEqual({
      status: 200,
      disposition: "attachment; filename=\"photo.png\"; filename*=UTF-8''photo.png",
      bytes: offsetBytes(1000),
    });
  });

  // The longest Content-Disposition /upload can sign: 255 emoji, 12 percent-encoded bytes each in filename* and two
  // "_" each in the fallback, 3,612 bytes in all. R2 must take it as a signed header of the presigned PUT and of
  // CreateMultipartUpload, or /upload would have to refuse such a name itself (M11-R48).
  it("stores the longest file name, 255 emoji, on a single PUT and on a multipart upload", async () => {
    const name = "\u{1f600}".repeat(255);
    const disposition = `attachment; filename="${"_".repeat(510)}"; filename*=UTF-8''${"%F0%9F%98%80".repeat(255)}`;
    const upload = await call<UploadResponse>("upload", {
      route: "live",
      files: [
        { name, size: 1000, type: "application/octet-stream" },
        { name, size: 8 * MiB + 5, type: "application/octet-stream" },
      ],
    });
    const [single, multipart] = upload.body.files as [SingleTicket, MultipartTicket];
    // A refused CreateMultipartUpload gives a "rejected" ticket. Checked alone and first, so the upload is registered
    // for teardown before anything else can fail.
    expect(multipart.kind).toBe("multipart");
    openUploads.push({ key: multipart.key, uploadId: tokenPayload(multipart.token).uploadId as string });
    expect(single.kind).toBe("single");
    expect(await put(single.put, offsetBytes(1000))).toBe(200);
    expect((await call<CompleteResponse>("complete", { token: single.token })).status).toBe(200);
    expect((await cloudrop.api.headObject(single.key)).data?.disposition).toBe(disposition);
    const [first, last] = multipart.parts as [SignedPart, SignedPart];
    expect(await put(first, offsetBytes(8 * MiB))).toBe(200);
    expect(await put(last, offsetBytes(5))).toBe(200);
    expect((await call<CompleteResponse>("complete", { token: multipart.token })).status).toBe(200);
    expect((await cloudrop.api.headObject(multipart.key)).data?.disposition).toBe(disposition);
  });

  it("resumes a multipart upload: complete names the missing part, sign renews it, complete succeeds", async () => {
    const size = 8 * MiB + 5;
    const bytes = offsetBytes(size);
    const upload = await call<UploadResponse>("upload", {
      route: "live",
      files: [{ name: "video.bin", size, type: "application/octet-stream" }],
    });
    const ticket = upload.body.files[0] as MultipartTicket;
    const [, second] = ticket.parts as [SignedPart, SignedPart];
    openUploads.push({ key: ticket.key, uploadId: tokenPayload(ticket.token).uploadId as string });
    expect(await put(second, bytes.slice(8 * MiB))).toBe(200);
    const incomplete = await call<CompleteResponse>("complete", { token: ticket.token });
    expect({ status: incomplete.status, parts: incomplete.body.error?.parts }).toEqual({ status: 409, parts: [1] });
    const renewed = await call<{ parts: SignedPart[] }>("sign", { token: ticket.token, parts: [1] });
    const [first] = renewed.body.parts;
    expect(await put(first as SignedPart, bytes.slice(0, 8 * MiB))).toBe(200);
    const done = await call<CompleteResponse>("complete", { token: ticket.token });
    expect(done.status).toBe(200);
    expect((await cloudrop.api.headObject(ticket.key)).data?.size).toBe(size);
    // A retried completion after R2 forgot the upload succeeds by checking the stored object (spec §5.4).
    expect((await call<CompleteResponse>("complete", { token: ticket.token })).status).toBe(200);
  });

  it("aborts a multipart upload on R2, after which the client fails a part as NO_SUCH_UPLOAD", async () => {
    const upload = await call<UploadResponse>("upload", {
      route: "live",
      files: [{ name: "big.bin", size: 9 * MiB, type: "application/octet-stream" }],
    });
    const ticket = upload.body.files[0] as MultipartTicket;
    const uploadId = tokenPayload(ticket.token).uploadId as string;
    openUploads.push({ key: ticket.key, uploadId });
    expect((await call("abort", { token: ticket.token })).status).toBe(200);
    expect((await storage?.listParts(ticket.key, uploadId))?.error?.code).toBe("NO_SUCH_UPLOAD");
    // R2 answers the part with a readable 404 NoSuchUpload (M9-H4).
    const [last] = ticket.parts.slice(-1) as [SignedPart];
    const sent = await putObject(fetch, last, new Blob([offsetBytes(MiB)]), new AbortController().signal);
    expect(sent).toMatchObject({ kind: "rejected", error: { code: "NO_SUCH_UPLOAD", retryable: false } });
  });

  // M14-S12: /upload asks R2 for nothing, the first /sign creates the upload and a later /sign reuses it. The driver's
  // requests are counted through its fetch option, by method and the names of their query parameters, never their URL.
  it("creates a deferred multipart upload at the first /sign, reuses it at the next, and leaves none open", async () => {
    const calls: string[] = [];
    const recording: FetchLike = (input, init) => {
      const names = [...new URL(String(input)).searchParams.keys()].filter((name) => !name.startsWith("X-Amz-"));
      calls.push(`${init?.method ?? "GET"} ?${names.join("&")}`);
      return fetch(input, init);
    };
    const store = memoryStore();
    const deferring = createCloudrop({
      storage: r2({ bucket: process.env.CLOUDROP_R2_BUCKET as string, fetch: recording }),
      secret: toHex(crypto.getRandomValues(new Uint8Array(32))),
      store,
      multipartThreshold: "8MB",
      routes: {
        live: route(
          { accept: "*/*", maxSize: "100MB", deferMultipart: true, authorize: allowAnyone },
          { prefix: () => prefix },
        ),
      },
    });
    const size = 8 * MiB + 5;
    const bytes = offsetBytes(size);
    const upload = await call<UploadResponse>(
      "upload",
      { route: "live", files: [{ name: "later.bin", size, type: "application/octet-stream" }] },
      deferring,
    );
    const ticket = upload.body.files[0] as DeferredMultipartTicket;
    expect([ticket.kind, ticket.partCount, calls]).toEqual(["multipart-deferred", 2, []]);

    const first = await call<{ parts: SignedPart[] }>("sign", { token: ticket.token, parts: [1] }, deferring);
    const uploadId = (await store.get(ticket.id))?.uploadId ?? "";
    // Registered for teardown before anything else can fail.
    openUploads.push({ key: ticket.key, uploadId });
    const second = await call<{ parts: SignedPart[] }>("sign", { token: ticket.token, parts: [2] }, deferring);
    expect([first.status, second.status, calls]).toEqual([200, 200, ["POST ?uploads"]]);

    expect(await put(first.body.parts[0] as SignedPart, bytes.slice(0, 8 * MiB))).toBe(200);
    expect(await put(second.body.parts[0] as SignedPart, bytes.slice(8 * MiB))).toBe(200);
    const done = await call<CompleteResponse>("complete", { token: ticket.token }, deferring);
    expect([done.status, calls.filter((call) => call === "POST ?uploads")]).toEqual([200, ["POST ?uploads"]]);
    expect((await cloudrop.api.headObject(ticket.key)).data?.size).toBe(size);
    // The one upload R2 was asked to create is completed, so nothing of this file stays open.
    expect((await storage?.listParts(ticket.key, uploadId))?.error?.code).toBe("NO_SUCH_UPLOAD");
  });

  it("stores a type with parameters as its essence, which completion verifies (M9-H1)", async () => {
    const upload = await call<UploadResponse>("upload", {
      route: "live",
      files: [{ name: "export.csv", size: 7, type: "text/csv;charset=UTF-8" }],
    });
    const ticket = upload.body.files[0] as SingleTicket;
    expect(await put(ticket.put, offsetBytes(7))).toBe(200);
    expect((await call<CompleteResponse>("complete", { token: ticket.token })).body.file?.type).toBe("text/csv");
    expect((await cloudrop.api.headObject(ticket.key)).data?.type).toBe("text/csv");
  });

  it("reports a HEAD signed 20 minutes off R2's clock as the clock, not the credentials (M9-H2)", async () => {
    const env = process.env as Record<(typeof SETTINGS)[number], string>;
    const skewed = createS3Driver({
      endpoint: `https://${env.CLOUDROP_R2_ACCOUNT_ID.toLowerCase()}.r2.cloudflarestorage.com`,
      region: "auto",
      bucket: env.CLOUDROP_R2_BUCKET,
      credentials: { accessKeyId: env.CLOUDROP_R2_ACCESS_KEY_ID, secretAccessKey: env.CLOUDROP_R2_SECRET_ACCESS_KEY },
      rules: R2_RULES,
      now: () => new Date(Date.now() + 20 * 60_000),
    });
    expect((await skewed.head(`${prefix}missing.txt`)).error?.message).toBe(
      "This server's clock is more than 15 minutes off from the storage service's clock. Sync the clock (NTP), then retry.",
    );
  });

  it("erases a folder with deletePrefix and proves it empty", async () => {
    const folder = `${prefix}erase/`;
    const stored = await Promise.all(["a.txt", "b.txt"].map((name) => cloudrop.api.putObject(`${folder}${name}`, "x")));
    expect(stored.map((result) => result.error)).toEqual([null, null]);
    expect((await cloudrop.api.deletePrefix(folder)).data?.deleted).toBe(2);
    expect((await storage?.list(folder))?.data?.items).toEqual([]);
  });

  it("reports bucket settings an object token may not read as unknown", async () => {
    // Measured for CORS in the spike (Q8: GetBucketCors answers 403 to an Object Read & Write token).
    const report = await cloudrop.api.checkBucket({ origins: ["http://localhost:5173"] });
    expect([report.data?.cors.status, report.data?.lifecycle.status]).toEqual(["unknown", "unknown"]);
  });
});
