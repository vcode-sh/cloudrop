// Contract: M14-S12. On a route with `deferMultipart`, /upload creates no multipart upload: the first /sign does, and
// records its id on the file's row, from which every later call reads it. Two first /signs at once leave one upload.
// Oracle: the bucket's open uploads and keys, the row's upload id, the token's payload and the upload id each signed
// URL names.

import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { DeferredMultipartTicket, SignedPart } from "../protocol/types.ts";
import { MiB } from "../rules.ts";
import { complete, completeBatch } from "../testing/complete-fixture.ts";
import { type MemoryStore, memoryStore } from "../testing/memory-store.ts";
import { tokenPayload } from "../testing/server-fixture.ts";
import { NOW, type StoreFixture, storeFixture, TEXT } from "../testing/store-fixture.ts";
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

  it("creates no upload for a /sign that comes after the token's signing time", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    onTestFinished(() => void vi.useRealTimers());
    const brief = route(
      {
        accept: "*/*",
        maxSize: "1GB",
        deferMultipart: true,
        tokenTtlSeconds: 600,
        urlTtlSeconds: 120,
        authorize: () => ({}),
      },
      { owner: () => "u1" },
    );
    const fixture = storeFixture({ queued: brief }, { multipartThreshold: 1024 });
    const ticket = await deferred(fixture);
    // The signing time ends one URL's life, 120 seconds, before the token's 600.
    vi.setSystemTime(NOW.getTime() + 480_000);
    const response = await fixture.post("sign", { token: ticket.token, parts: [1] });
    const body = (await response.json()) as { error?: { code: string } };
    expect([body.error?.code, fixture.fake.pendingUploads(), await rowUpload(fixture), fixture.storageCalls]).toEqual([
      "UPLOAD_EXPIRED",
      0,
      null,
      [],
    ]);
  });
});

// The first /sign has created the upload when `attach` runs, so what `attach` does decides whether the bucket keeps it.
describe("deferMultipart: the first /sign's attach does not record the upload", () => {
  type Attach = Parameters<MemoryStore["attach"]>;
  const lost = () => Promise.reject(new Error("connection lost"));

  /** A first /sign on a store whose `attach` runs `instead`; `cutOff` makes every later read of a row fail. */
  async function signing(instead: (base: MemoryStore, args: Attach, cutOff: () => void) => Promise<boolean>) {
    const base = memoryStore();
    let connected = true;
    const cutOff = () => {
      connected = false;
    };
    const store: MemoryStore = {
      ...base,
      attach: (...args) => instead(base, args, cutOff),
      get: (id) => (connected ? base.get(id) : lost()),
    };
    const fixture = storeFixture({ queued }, { store, multipartThreshold: 1024 });
    const ticket = await deferred(fixture);
    const response = await fixture.post("sign", { token: ticket.token, parts: [1] });
    const body = (await response.json()) as { parts?: SignedPart[]; error?: { code: string; retryable: boolean } };
    return {
      signedFor: body.parts ? uploadIdOf(body.parts[0]) : null,
      refused: body.error ? [body.error.code, body.error.retryable] : null,
      open: fixture.fake.pendingUploads(),
      row: (await base.raw.files())[0],
    };
  }

  it("keeps the upload and signs for it when attach threw after its write landed", async () => {
    const { signedFor, open, row } = await signing(async (base, args) => {
      await base.attach(...args);
      return lost();
    });
    expect(row?.uploadId).toEqual(expect.any(String));
    expect([open, signedFor]).toEqual([1, row?.uploadId]);
  });

  it("aborts the upload and asks for a retry when attach threw before writing", async () => {
    const { refused, open, row } = await signing(lost);
    expect([refused, open, row?.uploadId]).toEqual([["SERVER_ERROR", true], 0, null]);
  });

  it("keeps the upload for the sweep when attach threw and the row cannot be read either", async () => {
    const { refused, open } = await signing(async (base, args, cutOff) => {
      await base.attach(...args);
      cutOff();
      return lost();
    });
    expect([refused, open]).toEqual([["SERVER_ERROR", true], 1]);
  });

  it("aborts the upload and answers the cancelled upload when an /abort ended the row meanwhile", async () => {
    const { refused, open, row } = await signing(async (base, args) => {
      await base.end(args[0], "pending", "aborted", args[2]);
      return base.attach(...args);
    });
    expect([refused, open, row?.status]).toEqual([["UPLOAD_EXPIRED", false], 0, "aborted"]);
  });

  it("ends a deferred upload on /abort before any /sign with zero storage calls and frees reserved bytes", async () => {
    const store = memoryStore();
    const fixture = storeFixture({ queued }, { store, multipartThreshold: 1024 });
    const ticket = await deferred(fixture);
    const callsBefore = fixture.storageCalls.length;
    const aborted = await fixture.post("abort", { token: ticket.token });
    const row = (await store.raw.files())[0];

    expect({
      status: aborted.status,
      storageCalls: fixture.storageCalls.length - callsBefore,
      rowStatus: row?.status,
      uploadId: row?.uploadId,
      reserved: (await store.usage("u1")).reservedBytes,
    }).toEqual({ status: 200, storageCalls: 0, rowStatus: "aborted", uploadId: null, reserved: 0 });
  });
});
