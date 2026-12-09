// Contract: M10-K1, M10-K6 and M14-S4. What contentChecks() reads from the bucket at /complete: the first 4 KiB at most,
// in the request that verifies a single PUT, nothing of an empty file, a multipart upload once it is completed; and a
// read that fails keeps the object for a retry.
// Oracle: the Range header of each GET the fake bucket saw, and what it holds afterwards.

import { describe, expect, it } from "vitest";
import type { SignedPart } from "../protocol/types.ts";
import { allowAnyone, route } from "../server/route.ts";
import { complete } from "../testing/complete-fixture.ts";
import { HTML, PNG, TEXT } from "../testing/file-samples.ts";
import { type ServerFixture, serverFixture } from "../testing/server-fixture.ts";
import { contentChecks } from "./content-checks.ts";

/** A server with contentChecks holding `body`, uploaded as text to a route that takes any file, not completed. */
async function uploaded(body: Uint8Array<ArrayBuffer>) {
  const files = route({ accept: "*/*", maxSize: "1MB", authorize: allowAnyone });
  const fixture = serverFixture({ files }, { plugins: [contentChecks()] });
  const ticket = await fixture.single("files", { name: "a.txt", type: "text/plain", size: body.length });
  expect((await fixture.send(ticket.put, body)).status).toBe(200);
  return { fixture, ticket };
}

describe("contentChecks: reading the bucket", () => {
  /** The Range header of each GET the server sends from now on. */
  function recordRanges(fixture: ServerFixture): (string | null)[] {
    const ranges: (string | null)[] = [];
    const { fetch } = fixture.fake;
    fixture.fake.fetch = (input, init) => {
      if ((init?.method ?? "GET") === "GET") ranges.push(new Headers(init?.headers).get("range"));
      return fetch(input, init);
    };
    return ranges;
  }

  // One ranged GET verifies a single PUT and hands the plugin its first bytes (M14-S4): no HEAD beside it.
  it.for([
    { name: "the first 4 KiB of a larger file", size: 10_000, ranges: ["bytes=0-4095"], requests: ["GET"] },
    { name: "a file of exactly 4 KiB whole", size: 4096, ranges: ["bytes=0-4095"], requests: ["GET"] },
    { name: "a one-byte file whole", size: 1, ranges: ["bytes=0-0"], requests: ["GET"] },
    // R2 answers any range of an empty object with 416 InvalidRange (measured 2026-11-21).
    { name: "nothing of an empty file", size: 0, ranges: [], requests: ["HEAD"] },
  ])("reads $name, in one storage request", async ({ size, ranges, requests }) => {
    const { fixture, ticket } = await uploaded(new Uint8Array(size).fill(0x41));
    const sent = recordRanges(fixture);
    const before = fixture.storageCalls.length;
    expect((await complete(fixture, ticket.token)).status).toBe(200);
    expect([sent, fixture.storageCalls.slice(before)]).toEqual([
      ranges,
      requests.map((method) => `${method} /uploads/${ticket.key}`),
    ]);
  });

  it("verifies with HEAD and reads the bytes itself on a storage driver without peek", async () => {
    const files = route({ accept: "image/*", maxSize: "1MB", authorize: allowAnyone });
    // A second server on the first one's bucket, through its driver without `peek`.
    const bucket = serverFixture({ files });
    const { peek: _peek, ...storage } = bucket.storage;
    const fixture = serverFixture({ files }, { plugins: [contentChecks()], storage });
    const ticket = await fixture.single("files", { name: "a.png", type: "image/png", size: HTML.length });
    await bucket.send(ticket.put, HTML);
    bucket.storageCalls.length = 0;
    // The check still judges the content: a web page sent as a picture is refused and deleted.
    expect((await complete(fixture, ticket.token)).body.error?.code).toBe("FILE_TYPE_NOT_ALLOWED");
    expect(bucket.storageCalls).toEqual(["HEAD", "GET", "DELETE"].map((method) => `${method} /uploads/${ticket.key}`));
  });

  it("with reportType, hands onComplete the type the bytes show, and no attributes for bytes that show none", async () => {
    const files = route(
      { accept: "*/*", maxSize: "1MB", authorize: allowAnyone },
      { onComplete: (context) => ["verifiedAttributes" in context, context.verifiedAttributes ?? null] },
    );
    const fixture = serverFixture({ files }, { plugins: [contentChecks({ reportType: true })] });
    const picture = await fixture.single("files", { name: "a.png", type: "image/png", size: PNG.length });
    const note = await fixture.single("files", { name: "a.txt", type: "text/plain", size: TEXT.length });
    await fixture.send(picture.put, PNG);
    await fixture.send(note.put, TEXT);
    expect([
      (await complete(fixture, picture.token)).body.data,
      (await complete(fixture, note.token)).body.data,
    ]).toEqual([
      [true, { detectedType: "image/png" }],
      [false, null],
    ]);
  });

  // A route written for 1.0 answers the rest of its context, which was the authorize result alone (M14-F9).
  it("adds no key to the context of a route that spreads it, unless reportType asks", async () => {
    const files = route(
      { accept: "image/*", maxSize: "1MB", authorize: () => ({ userId: "user-1" }) },
      { onComplete: ({ request, file, metadata, ...auth }) => auth },
    );
    const fixture = serverFixture({ files }, { plugins: [contentChecks()] });
    const ticket = await fixture.single("files", { name: "a.png", type: "image/png", size: PNG.length });
    await fixture.send(ticket.put, PNG);
    expect((await complete(fixture, ticket.token)).body.data).toEqual({ userId: "user-1" });
  });

  it("completes, reads and deletes a refused multipart upload", async () => {
    const files = route({ accept: "image/*", maxSize: "1MB", authorize: allowAnyone });
    const fixture = serverFixture({ files }, { plugins: [contentChecks()], multipartThreshold: 0 });
    const ticket = await fixture.multipart("files", { name: "a.png", type: "image/png", size: HTML.length });
    await fixture.send(ticket.parts[0] as SignedPart, HTML);
    expect((await complete(fixture, ticket.token)).body.error?.code).toBe("FILE_TYPE_NOT_ALLOWED");
    expect([fixture.fake.keys(), fixture.fake.pendingUploads()]).toEqual([[], 0]);
  });

  it("keeps the object and asks the client to retry when the bucket cannot be read", async () => {
    const { fixture, ticket } = await uploaded(TEXT);
    const { fetch } = fixture.fake;
    fixture.fake.fetch = (input, init) =>
      (init?.method ?? "GET") === "GET" ? Promise.reject(new TypeError("network down")) : fetch(input, init);
    // The one read that verifies the file and hands the plugin its bytes failed (M14-S4): a storage failure.
    expect((await complete(fixture, ticket.token)).body.error).toEqual(
      expect.objectContaining({ code: "STORAGE_ERROR", retryable: true }),
    );
    expect((await fixture.storage.head(ticket.key)).data?.size).toBe(5);
    fixture.fake.fetch = fetch;
    expect((await complete(fixture, ticket.token)).status).toBe(200);
  });
});
