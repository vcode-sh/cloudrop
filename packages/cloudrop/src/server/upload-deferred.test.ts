// Contract: M14-S12. On a route with `deferMultipart`, /upload creates no multipart upload: the first /sign does, and
// records its id on the file's row, from which every later call reads it. Two first /signs at once leave one upload.
// Oracle: the bucket's open uploads and keys, the row's upload id, the token's payload and the upload id each signed
// URL names.

import { describe, expect, it } from "vitest";
import type { DeferredMultipartTicket, SignedPart } from "../protocol/types.ts";
import { MiB } from "../rules.ts";
import { complete, completeBatch } from "../testing/complete-fixture.ts";
import { tokenPayload } from "../testing/server-fixture.ts";
import { type StoreFixture, storeFixture, TEXT } from "../testing/store-fixture.ts";
import { route } from "./route.ts";

const queued = route(
  { accept: "*/*", maxSize: "1GB", deferMultipart: true, authorize: () => ({ userId: "u1" }) },
  { owner: ({ userId }) => userId },
);
// Two parts of the 8 MiB plan: 8 MiB and 1 byte.
const BIG = { name: "big.bin", size: 8 * MiB + 1, type: "application/octet-stream" };

async function deferred(fixture: StoreFixture) {
  const response = await fixture.post("upload", { route: "queued", files: [BIG] });
  const [ticket] = ((await response.json()) as { files: DeferredMultipartTicket[] }).files;
  if (ticket?.kind !== "multipart-deferred")
    throw new Error(`Expected a deferred ticket, got ${JSON.stringify(ticket)}`);
  return ticket;
}

async function sign(fixture: StoreFixture, token: string, parts: number[]) {
  const response = await fixture.post("sign", { token, parts });
  return ((await response.json()) as { parts: SignedPart[] }).parts;
}

const uploadIdOf = (part: SignedPart | undefined) => new URL(part?.url ?? "").searchParams.get("uploadId");
const rowUpload = async (fixture: StoreFixture) => (await fixture.store.raw.files())[0]?.uploadId;

describe("deferMultipart", () => {
  it("answers a ticket without part URLs and leaves the bucket without an open upload", async () => {
    const fixture = storeFixture({ queued }, { multipartThreshold: 1024 });
    const ticket = await deferred(fixture);
    const { id, key, expiresAt, token, ...rest } = ticket;
    expect(rest).toEqual({ kind: "multipart-deferred", partSize: 8 * MiB, partCount: 2 });
    const payload = tokenPayload(token);
    expect([payload.deferred, payload.partSize, "uploadId" in payload]).toEqual([true, 8 * MiB, false]);
    expect([fixture.fake.pendingUploads(), await rowUpload(fixture), fixture.storageCalls]).toEqual([0, null, []]);
    // A small file on the same route is a single PUT, as on any route.
    expect((await fixture.single("queued", TEXT)).kind).toBe("single");
  });

  it("answers NOT_UPLOADED, without asking the storage, to a /complete before any /sign", async () => {
    const fixture = storeFixture({ queued }, { multipartThreshold: 1024 });
    const ticket = await deferred(fixture);
    const answer = await complete(fixture, ticket.token);
    expect([answer.status, answer.body.error?.code, fixture.storageCalls]).toEqual([409, "NOT_UPLOADED", []]);
  });

  it("creates the upload at the first /sign, signs for the same one afterwards, and completes it", async () => {
    const fixture = storeFixture({ queued }, { multipartThreshold: 1024 });
    const ticket = await deferred(fixture);
    const [first] = await sign(fixture, ticket.token, [1]);
    const created = await rowUpload(fixture);
    const [second] = await sign(fixture, ticket.token, [2]);
    expect([fixture.fake.pendingUploads(), uploadIdOf(first), uploadIdOf(second)]).toEqual([1, created, created]);
    await fixture.send(first as SignedPart, new Uint8Array(8 * MiB));
    await fixture.send(second as SignedPart, new Uint8Array(1));
    // The token never changed: the row tells /complete-batch which upload to finish.
    const answer = await completeBatch(fixture, [ticket.token]);
    expect([
      answer.results?.[0]?.kind,
      fixture.fake.pendingUploads(),
      fixture.fake.object(ticket.key)?.body.length,
    ]).toEqual(["completed", 0, BIG.size]);
  });

  it("leaves one open upload after two first /signs at once, and both sign for it", async () => {
    const fixture = storeFixture({ queued }, { multipartThreshold: 1024 });
    const ticket = await deferred(fixture);
    const [one, two] = await Promise.all([sign(fixture, ticket.token, [1]), sign(fixture, ticket.token, [1])]);
    const kept = await rowUpload(fixture);
    expect(kept).toEqual(expect.any(String));
    expect([fixture.fake.pendingUploads(), uploadIdOf(one[0]), uploadIdOf(two[0])]).toEqual([1, kept, kept]);
  });

  it("aborts the upload a /sign created when the client cancels, with the id the row holds", async () => {
    const fixture = storeFixture({ queued }, { multipartThreshold: 1024 });
    const ticket = await deferred(fixture);
    await sign(fixture, ticket.token, [1]);
    const aborted = await fixture.post("abort", { token: ticket.token });
    expect([aborted.status, fixture.fake.pendingUploads(), (await fixture.store.raw.files())[0]?.status]).toEqual([
      200,
      0,
      "aborted",
    ]);
  });
});
