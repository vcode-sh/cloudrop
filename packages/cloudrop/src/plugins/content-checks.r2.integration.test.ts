// contentChecks() on a real R2 bucket: the handler reads the first bytes of each stored file with a ranged GET and
// deletes a refused one, for one file through /complete and for several through /complete-batch. Run it with
// `bun run test:live`, which loads the credentials and redacts them from the output.
// Everything is written under a fresh live-test/cloudrop-<32 hex>/ prefix and deleted by the teardown.

import { afterAll, beforeAll, expect, it } from "vitest";
import type {
  CompleteBatchResponse,
  CompleteResponse,
  ErrorResponse,
  SingleTicket,
  UploadResponse,
} from "../protocol/types.ts";
import { type Cloudrop, createCloudrop } from "../server/cloudrop.ts";
import { allowAnyone, route } from "../server/route.ts";
import type { StandardSchema } from "../server/schema.ts";
import type { FetchLike, StorageDriver } from "../storage/driver.ts";
import { r2 } from "../storage/presets.ts";
import { toHex } from "../storage/sigv4.ts";
import { bytes, HTML, PNG } from "../testing/file-samples.ts";
import { randomPrefix, tearDownRun } from "../testing/storage-contract.ts";
import { contentChecks } from "./content-checks.ts";

const ORIGIN = "https://app.example.com";
const prefix = randomPrefix("live-test/");
let storage: StorageDriver | undefined;
let cloudrop: Cloudrop;

/** Each request the server's driver sent to R2: its method, with the range it asked for. Never its URL. */
const storageCalls: string[] = [];
const recording: FetchLike = (input, init) => {
  const range = new Headers(init?.headers).get("range");
  storageCalls.push(`${init?.method ?? "GET"}${range ? ` ${range}` : ""}`);
  return fetch(input, init);
};

const captioned: StandardSchema<{ caption: string }> = {
  "~standard": { version: 1, vendor: "test", validate: (value) => ({ value: value as { caption: string } }) },
};

beforeAll(() => {
  const bucket = process.env.CLOUDROP_R2_BUCKET;
  if (!bucket) {
    throw new Error(
      "Live R2 settings are missing. Run `bun run test:live` with CLOUDROP_R2_ENV_FILE naming a file that sets them.",
    );
  }
  // Printed once, so a run stopped before its teardown can name what to delete.
  console.log(`Live R2 content checks: writing under ${prefix}`);
  storage = r2({ bucket, fetch: recording });
  cloudrop = createCloudrop({
    storage,
    secret: toHex(crypto.getRandomValues(new Uint8Array(32))),
    routes: {
      live: route({ accept: "*/*", maxSize: "1MB", authorize: allowAnyone }, { prefix: () => prefix }),
      // Each file carries a caption of its own; the batch callback answers it beside what the check read.
      album: route(
        { accept: "*/*", maxSize: "1MB", fileMetadata: captioned, authorize: allowAnyone },
        {
          prefix: () => prefix,
          onCompleteBatch: ({ items }) =>
            items.map(({ fileMetadata, verifiedAttributes }) => ({
              ok: true as const,
              data: { caption: fileMetadata.caption, detected: verifiedAttributes?.detectedType ?? null },
            })),
        },
      ),
    },
    // reportType: what the check read of a file reaches the batch callback as verifiedAttributes.detectedType.
    plugins: [contentChecks({ reportType: true })],
  });
});

afterAll(() => tearDownRun(storage && { driver: storage, prefix, openUploads: [] }, []));

async function call<T>(endpoint: string, body: unknown): Promise<{ status: number; body: T & Partial<ErrorResponse> }> {
  const response = await cloudrop.handler(
    new Request(`${ORIGIN}/api/cloudrop/${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, body: (await response.json()) as T & Partial<ErrorResponse> };
}

/** Uploads `body` as `file` straight to R2, completes it, and says what /complete answered and what R2 kept. */
async function uploadAndComplete(file: { name: string; type: string }, body: Uint8Array<ArrayBuffer>) {
  const upload = await call<UploadResponse>("upload", { route: "live", files: [{ ...file, size: body.length }] });
  const ticket = upload.body.files[0] as SingleTicket;
  const put = await fetch(ticket.put.url, { method: "PUT", headers: ticket.put.headers, body });
  await put.arrayBuffer();
  expect(put.status).toBe(200);
  const completed = await call<CompleteResponse>("complete", { token: ticket.token });
  const kept = (await cloudrop.api.headObject(ticket.key)).data?.size ?? null;
  const { code = null, content = null } = completed.body.error ?? {};
  return { status: completed.status, code, content, kept };
}

it.for([
  // R2 answers any range of an empty object with 416, so nothing is read (measured 2026-11-21).
  { name: "an empty file", file: { name: "empty.txt", type: "text/plain" }, body: bytes() },
  { name: "a one-byte file", file: { name: "one.txt", type: "text/plain" }, body: bytes("a") },
  // Larger than the 4 KiB read: R2 answers the range with its first 4,096 bytes.
  { name: "a PNG over 4 KiB", file: { name: "big.png", type: "image/png" }, body: bytes(PNG, new Uint8Array(5000)) },
])("keeps $name whose content agrees with its type", async ({ file, body }) => {
  expect(await uploadAndComplete(file, body)).toEqual({ status: 200, code: null, content: null, kept: body.length });
});

it("refuses a web page sent as a PNG, says what it found and deletes it from the bucket", async () => {
  expect(await uploadAndComplete({ name: "photo.png", type: "image/png" }, HTML)).toEqual({
    status: 400,
    code: "FILE_TYPE_NOT_ALLOWED",
    // Read from the bytes R2 served for the ranged GET (M11-K1).
    content: { declared: "image/png", detected: "text/html", reason: "refused", kind: "web-page" },
    kept: null,
  });
});

// M14-S4, M14-S6: a batch verifies and sniffs each single PUT with one ranged GET where a HEAD and a read would be
// two, and a refused file's object is deleted while the batch's other files complete.
it("a /complete-batch reads each single PUT once, hands onCompleteBatch each file's own metadata, and refuses a web page alone", async () => {
  // 5,020 bytes, over the 4 KiB the check reads; 40 bytes; 5 bytes.
  const bodies = [bytes(PNG, new Uint8Array(5000)), HTML, bytes("hello")];
  const files = [
    { name: "first.png", type: "image/png", metadata: { caption: "first" } },
    { name: "page.png", type: "image/png", metadata: { caption: "second" } },
    { name: "third.txt", type: "text/plain", metadata: { caption: "third" } },
  ].map((file, index) => ({ ...file, size: bodies[index]?.length }));
  const upload = await call<UploadResponse>("upload", { route: "album", files });
  const tickets = upload.body.files as SingleTicket[];
  expect(tickets.map(({ kind }) => kind)).toEqual(["single", "single", "single"]);
  for (const [index, { put }] of tickets.entries()) {
    const sent = await fetch(put.url, { method: "PUT", headers: put.headers, body: bodies[index] });
    await sent.arrayBuffer();
    expect(sent.status).toBe(200);
  }
  storageCalls.length = 0;

  const batch = await call<CompleteBatchResponse>("complete-batch", { tokens: tickets.map(({ token }) => token) });
  const calls = storageCalls.toSorted();

  expect(batch.status).toBe(200);
  expect(
    batch.body.results.map((result) =>
      result.kind === "completed" ? result.data : { code: result.error.code, content: result.error.content },
    ),
  ).toEqual([
    { caption: "first", detected: "image/png" },
    {
      code: "FILE_TYPE_NOT_ALLOWED",
      content: { declared: "image/png", detected: "text/html", reason: "refused", kind: "web-page" },
    },
    { caption: "third", detected: null },
  ]);
  // One ranged GET per file, as long as the file when it is shorter than 4 KiB, no HEAD, and the refused object's
  // deletion.
  expect(calls).toEqual(["DELETE", "GET bytes=0-39", "GET bytes=0-4", "GET bytes=0-4095"]);
  const kept = await Promise.all(
    tickets.map(async ({ key }) => (await cloudrop.api.headObject(key)).data?.size ?? null),
  );
  expect(kept).toEqual([5020, null, 5]);
});
