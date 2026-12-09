// Contract: M14-C11 through the real client on the real handler, on a route with `deferMultipart`: a deferred ticket
// brings no URL, so /sign is asked for every part, the first included, and only once the pool reaches the file, so a
// queue of large files opens few uploads in the storage ahead of their bytes; the token is the ticket's own for /sign
// and /complete; and the upload is kept and resumed as any multipart upload.
// Oracle: the requests the fixture saw, in order, the bodies it read, the uploads the fake bucket holds open, and what
// the fake IndexedDB holds.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCloudropClient } from "../client.ts";
import { MiB } from "../rules.ts";
import { route } from "../server/route.ts";
import { clientFixture } from "../testing/client-fixture.ts";
import { fakeIndexedDb } from "../testing/fake-indexeddb.ts";
import { fakeLocks } from "../testing/fake-locks.ts";
import { memoryStore } from "../testing/memory-store.ts";
import { bodiesOf, firstOf, gate } from "../testing/persist-fixture.ts";
import { offsetBytes } from "../testing/storage-contract.ts";

const large = route(
  { accept: "*/*", maxSize: "20MB", deferMultipart: true, authorize: () => ({ userId: "user-1" }) },
  { owner: ({ userId }) => userId },
);

/** 5 MiB and `extra` bytes: over the threshold, so one part of a multipart upload; `extra` tells the files apart. */
const file = (extra: number) => new File([offsetBytes(5 * MiB + extra)], `${extra}.bin`, { lastModified: 5 });

function setup(fault = gate(() => false).fault) {
  const signs = bodiesOf("POST /sign");
  const completes = bodiesOf("POST /complete");
  const tickets: { kind: string; token: string; parts?: unknown }[] = [];
  const fixture = clientFixture(
    { large },
    {
      store: memoryStore(),
      multipartThreshold: "5MB",
      fault: firstOf(signs.fault, completes.fault, fault, async (call) => {
        if (call.label !== "POST /upload") return undefined;
        const answer = await call.forward(call.init);
        tickets.push(...(await answer.clone().json()).files);
        return answer;
      }),
    },
  );
  const create = () => createCloudropClient({ basePath: fixture.basePath, fetch: fixture.fetch, concurrency: 1 });
  return { fixture, tickets, signs: signs.bodies, completes: completes.bodies, client: create(), create };
}

beforeEach(() => {
  // Every backoff wait becomes 0 ms.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a deferred multipart ticket", () => {
  // About 60 ms: three files of 5 MiB.
  it("asks /sign for its first part only once the pool reaches the file, with the ticket's own token", async () => {
    const { client, fixture, tickets, signs, completes } = setup();
    const { error } = await client.upload("large", [file(1), file(2), file(3)]);
    const { requests } = fixture;
    const firstPut = requests.indexOf("PUT part 1");
    const tokens = tickets.map((ticket) => ticket.token);

    expect({
      error,
      tickets: tickets.map((ticket) => [ticket.kind, ticket.parts]),
      // One slot: the first file's /sign, then the next file's while the first one's PUT asks for the slot.
      signedBeforeBytes: requests.slice(0, firstPut).filter((request) => request === "POST /sign").length,
      signed: signs,
      completed: completes.map((body) => tokens.includes((body as { token: string }).token)),
    }).toEqual({
      error: null,
      tickets: [
        ["multipart-deferred", undefined],
        ["multipart-deferred", undefined],
        ["multipart-deferred", undefined],
      ],
      signedBeforeBytes: 2,
      signed: tokens.map((token) => ({ token, parts: [1] })),
      completed: [true, true, true],
    });
  });

  // About 60 ms: one file of 8 MiB and 5 bytes, the smallest that has a second part.
  it.each([
    { name: "whose first part was being sent", held: "PUT part 1" },
    // The storage has no upload yet, and /complete answers NOT_UPLOADED: every part is missing, not the first alone.
    { name: "that no /sign had answered", held: "POST /sign" },
  ])("is kept and resumed as a multipart upload, $name: every part is sent, in one round", async ({ held: label }) => {
    const db = fakeIndexedDb();
    const locks = fakeLocks();
    vi.stubGlobal("indexedDB", db.indexedDB);
    vi.stubGlobal("navigator", { locks: locks.locks });
    const held = gate((call) => call.label === label && call.nth === 1);
    const { client, create, tickets, fixture } = setup(held.fault);
    const twoParts = () => new File([offsetBytes(8 * MiB + 5)], "two.bin", { lastModified: 5 });
    client.start("large", twoParts());
    await held.reached;
    // The record is saved once the file's edges are hashed, which a held /sign does not wait for.
    await vi.waitFor(() => expect(Object.keys(db.stored())).toHaveLength(1), { interval: 1 });
    const [record] = Object.values(db.stored()) as { kind?: string; partCount: number; token: string }[];
    // The page reloads: its locks go, and a new client reads the record.
    locks.releaseAll();
    const reloaded = create();
    const [upload] = (await reloaded.resumable("large")).data ?? [];
    const from = fixture.requests.length;
    const { error } = upload ? await reloaded.resume(upload, twoParts()).done : { error: "not listed" };

    expect({
      record: [record?.kind, record?.partCount, record?.token === tickets[0]?.token],
      error,
      sent: fixture.requests.slice(from),
    }).toEqual({
      record: [undefined, 2, true],
      error: null,
      sent: ["POST /complete", "POST /sign", "PUT part 1", "PUT part 2", "POST /complete"],
    });
  });

  it("does not trigger redundant /sign renewals when urlTtlSeconds is 60 on single PUT or deferred multipart", async () => {
    const fastUrl = route(
      { accept: "*/*", maxSize: "20MB", urlTtlSeconds: 60, deferMultipart: true, authorize: () => ({ userId: "u1" }) },
      { owner: () => "u1" },
    );
    const fixture = clientFixture({ fastUrl }, { store: memoryStore(), multipartThreshold: "8MB" });
    const client = createCloudropClient({ basePath: fixture.basePath, fetch: fixture.fetch, persist: false });
    const single = await client.upload("fastUrl", new File(["hi"], "hi.txt", { type: "text/plain" }));
    const signsAfterSingle = fixture.requests.filter((r) => r === "POST /sign").length;
    const multi = await client.upload("fastUrl", new File([offsetBytes(8 * MiB + 5)], "two.bin"));
    const signsAfterMulti = fixture.requests.filter((r) => r === "POST /sign").length;

    expect({
      errors: [single.error, multi.error],
      signsAfterSingle,
      signsAfterMulti,
    }).toEqual({ errors: [null, null], signsAfterSingle: 0, signsAfterMulti: 1 });
  });
});
