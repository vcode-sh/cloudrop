import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { complete, files } from "../testing/complete-fixture.ts";
import { memoryStore } from "../testing/memory-store.ts";
import { serverFixture } from "../testing/server-fixture.ts";
import { hello, NOW, owned, recordCalls, storeFixture, TEXT } from "../testing/store-fixture.ts";
import type { FilesOptions } from "./owner-files.ts";
import { route } from "./route.ts";

const HOUR = 3_600_000;
const BAD_OWNER =
  "Pass the owner, a string of 1 to 255 characters without NUL (U+0000) or a lone surrogate, as owner() returned it.";
/** When a check of the bucket for a file completed at NOW is final: a URL signed as the completion claimed the file
 *  works 15 minutes more, then the default grace, an hour. */
const SETTLED = NOW.getTime() + 15 * 60_000 + HOUR;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

/** A server with one completed file of "u1", whose onComplete answered { saved: true }. */
async function completed() {
  const saved = route(
    { accept: "*/*", maxSize: "1GB", authorize: () => ({ userId: "u1" }) },
    { owner: ({ userId }) => userId, onComplete: () => ({ saved: true }) },
  );
  const fixture = storeFixture({ owned: saved });
  const ticket = await fixture.single("owned", TEXT);
  await fixture.send(ticket.put, hello);
  await complete(fixture, ticket.token);
  return { fixture, ticket };
}

describe("cloudrop.api without a store", () => {
  it("answers INVALID_CONFIG", async () => {
    const { cloudrop } = serverFixture({ files });
    expect(await cloudrop.api.file("id")).toEqual({
      data: null,
      error: expect.objectContaining({
        code: "INVALID_CONFIG",
        message: "api.file needs a database store. Pass store to createCloudrop.",
      }),
    });
  });
});

describe("cloudrop.api with a store", () => {
  it("file answers the row, and null for an id without one", async () => {
    const { fixture, ticket } = await completed();
    const { data } = await fixture.cloudrop.api.file(ticket.id);
    expect([data?.status, data?.owner, data?.result, data?.size]).toEqual(["completed", "u1", '{"saved":true}', 5]);
    expect(await fixture.cloudrop.api.file("01J0000000000000000000NONE")).toEqual({ data: null, error: null });
  });

  it("revokeUploads ends the owner's unfinished uploads only, and answers how many", async () => {
    const { fixture, ticket } = await completed();
    const { api } = fixture.cloudrop;
    const open = await fixture.single("owned", TEXT);
    expect(await api.revokeUploads("u1")).toEqual({ data: { revoked: 1 }, error: null });
    expect(await api.revokeUploads("u1")).toEqual({ data: { revoked: 0 }, error: null });
    const statuses = await Promise.all([ticket.id, open.id].map(async (id) => (await api.file(id)).data?.status));
    expect(statuses).toEqual(["completed", "aborted"]);
    expect((await api.usage("u1")).data).toEqual({ reservedBytes: 0, activeBytes: 5, files: 1, erasure: null });
  });

  it("deleteFile ends a completed file, deletes its object and releases its bytes, and says which call deleted it", async () => {
    const { fixture, ticket } = await completed();
    const { id } = ticket;
    const { api } = fixture.cloudrop;
    expect(await api.deleteFile(id)).toEqual({ data: { id, deleted: true, cleaned: false }, error: null });
    expect(await api.deleteFile(id)).toEqual({ data: { id, deleted: false, cleaned: false }, error: null });
    const [row] = await fixture.store.raw.files();
    // Completed a moment ago, so a PUT with one of its URLs could still land: cleaned_at stays null for the sweep.
    expect([row?.status, row?.endedAt, row?.cleanedAt, (await fixture.storage.head(ticket.key)).data]).toEqual([
      "deleted",
      NOW,
      null,
      null,
    ]);
    expect((await fixture.cloudrop.api.usage("u1")).data).toMatchObject({ reservedBytes: 0, activeBytes: 0, files: 0 });
  });

  it("deleteFile of a file whose URLs and grace ran out before answers deleted and cleaned at once", async () => {
    const { fixture, ticket } = await completed();
    vi.setSystemTime(SETTLED);
    const { data } = await fixture.cloudrop.api.deleteFile(ticket.id);
    expect(data).toEqual({ id: ticket.id, deleted: true, cleaned: true });
  });

  // The row is deleted, so the file is gone for its owner whatever the bucket answers (M11-D2).
  it("deleteFile answers success when the object cannot be removed, logs it, and a later call removes it", async () => {
    const { fixture, ticket } = await completed();
    const { id } = ticket;
    const { api } = fixture.cloudrop;
    const { fetch } = fixture.fake;
    fixture.fake.fetch = (input, init) =>
      init?.method === "DELETE" ? Promise.reject(new TypeError("network down")) : fetch(input, init);
    // Past the grace, where a check that worked would be final.
    vi.setSystemTime(SETTLED);
    expect(await api.deleteFile(id)).toEqual({ data: { id, deleted: true, cleaned: false }, error: null });
    // The same for a call that finds the row deleted by an earlier one.
    expect(await api.deleteFile(id)).toEqual({ data: { id, deleted: false, cleaned: false }, error: null });
    const logged = {
      message: `cloudrop: could not remove the deleted file ${id} from the bucket. The sweep removes it later.`,
      error: expect.objectContaining({ code: "STORAGE_UNREACHABLE" }),
    };
    expect(fixture.logger.errors).toEqual([logged, logged]);
    expect([
      (await fixture.store.raw.files())[0]?.cleanedAt,
      (await fixture.storage.head(ticket.key)).data?.size,
    ]).toEqual([null, 5]);
    expect((await api.usage("u1")).data).toEqual({ reservedBytes: 0, activeBytes: 0, files: 0, erasure: null });
    fixture.fake.fetch = fetch;
    expect((await api.deleteFile(id)).data).toEqual({ id, deleted: false, cleaned: true });
    expect((await fixture.storage.head(ticket.key)).data).toBeNull();
  });

  it("deleteFile keeps another upload's object stored under the same key since", async () => {
    const { fixture, ticket } = await completed();
    await fixture.cloudrop.api.deleteFile(ticket.id);
    await fixture.storage.put(ticket.key, "newer", { metadata: { "cloudrop-id": "another-upload" } });
    await fixture.cloudrop.api.deleteFile(ticket.id);
    expect((await fixture.storage.head(ticket.key)).data?.size).toBe(5);
  });

  it("deleteFile refuses an id with no completed file", async () => {
    const fixture = storeFixture({ owned });
    const open = await fixture.single("owned", TEXT);
    const expected = {
      data: null,
      error: expect.objectContaining({
        code: "NOT_FOUND",
        message: "No completed file has this id. deleteFile deletes only files whose upload completed.",
      }),
    };
    expect(await fixture.cloudrop.api.deleteFile(open.id)).toEqual(expected);
    expect(await fixture.cloudrop.api.deleteFile("01J0000000000000000000NONE")).toEqual(expected);
    expect((await fixture.store.raw.files())[0]?.status).toBe("pending");
  });

  it("reconcile repairs drifted counters for one owner, or for every owner page by page", async () => {
    const { fixture } = await completed();
    const drifted = { reservedBytes: 99, activeBytes: 1, files: 7, eraseRequestedAt: null, erasedAt: null };
    await fixture.store.raw.putUsage({ owner: "u1", ...drifted, updatedAt: NOW });
    await fixture.store.raw.putUsage({ owner: "u2", ...drifted, updatedAt: NOW });
    expect(await fixture.cloudrop.api.reconcile({ owner: "u1" })).toEqual({
      data: { checked: 1, repaired: 1 },
      error: null,
    });
    expect(await fixture.cloudrop.api.reconcile()).toEqual({ data: { checked: 2, repaired: 1 }, error: null });
    expect(
      (await fixture.store.raw.usage()).map(({ owner, reservedBytes, activeBytes, files }) => [
        owner,
        reservedBytes,
        activeBytes,
        files,
      ]),
    ).toEqual([
      ["u1", 0, 5, 1],
      ["u2", 0, 0, 0],
    ]);
  });

  it("every call that takes an owner or a file id refuses a lone surrogate, before the store sees it", async () => {
    // Postgres and SQLite store a lone surrogate as U+FFFD, so "u\ud800" and "u\ud801" would be one owner there:
    // one quota, and each one's usage, revoke and erase acting on the other's files (M11-R60).
    const { store, calls } = recordCalls(memoryStore());
    const { api } = storeFixture({ owned }, { store }).cloudrop;
    const [owner, id] = ["u\ud800", "f\udfff"];
    const answers = await Promise.all([
      api.usage(owner),
      api.revokeUploads(owner),
      api.eraseOwner(owner),
      api.reconcile({ owner }),
      api.files({ owner }),
      api.allFiles({ owner }),
      api.file(id),
      api.deleteFile(id),
      api.files({ owner: "u1", cursor: `1763380800000:${id}` }),
    ]);
    expect(answers.map((answer) => answer.error?.code)).toEqual(Array.from({ length: 9 }, () => "INVALID_INPUT"));
    expect(answers[0]?.error?.message).toBe(BAD_OWNER);
    expect(calls).toEqual([]);
  });
});

describe("cloudrop.api.files", () => {
  const ownedBy = (userId: string) =>
    route({ accept: "*/*", maxSize: "1GB", authorize: () => ({ userId }) }, { owner: ({ userId }) => userId });

  /** Uploads and completes one file on `routeName`, `minutes` after NOW, and answers its id. */
  async function uploadAt(fixture: ReturnType<typeof storeFixture>, routeName: string, minutes: number) {
    vi.setSystemTime(NOW.getTime() + minutes * 60_000);
    const ticket = await fixture.single(routeName, TEXT);
    await fixture.send(ticket.put, hello);
    expect((await complete(fixture, ticket.token)).status).toBe(200);
    return ticket.id;
  }

  it("lists an owner's completed files, newest first, a page at a time", async () => {
    const fixture = storeFixture({ owned, docs: owned, other: ownedBy("u2") });
    const first = await uploadAt(fixture, "owned", 1);
    const second = await uploadAt(fixture, "docs", 2);
    const third = await uploadAt(fixture, "owned", 3);
    await uploadAt(fixture, "other", 4);
    await fixture.single("owned", TEXT);
    const { api } = fixture.cloudrop;
    const page = await api.files({ owner: "u1", limit: 2 });
    expect(page.data?.items.map((file) => file.id)).toEqual([third, second]);
    expect(page.data?.items[0]).toEqual((await api.file(third)).data);
    const rest = await api.files({ owner: "u1", limit: 2, cursor: page.data?.cursor ?? undefined });
    expect(rest).toEqual({ data: { items: [(await api.file(first)).data], cursor: null }, error: null });
    expect((await api.files({ owner: "u1", route: "owned" })).data?.items.map((file) => file.id)).toEqual([
      third,
      first,
    ]);
  });

  it("filters by name and type, in either order, each listing paging only with its own cursors", async () => {
    const fixture = storeFixture({ owned });
    const { api } = fixture.cloudrop;
    const uploaded: string[] = [];
    for (const [minutes, name, type] of [
      [1, "Q3 Report.PDF", "application/pdf"],
      [2, "photo.png", "image/png"],
      [3, "report.txt", "text/plain"],
      [4, "café.txt", "text/plain"],
    ] as const) {
      vi.setSystemTime(NOW.getTime() + minutes * 60_000);
      const ticket = await fixture.single("owned", { name, size: 5, type });
      await fixture.send(ticket.put, hello);
      expect((await complete(fixture, ticket.token)).status).toBe(200);
      uploaded.push(ticket.id);
    }
    const [pdf, png, txt, cafe] = uploaded;
    const listed = async (options: object) =>
      (await api.files({ owner: "u1", ...options })).data?.items.map((file) => file.id);
    expect(await listed({ name: "REPORT" })).toEqual([txt, pdf]);
    // Names are stored in NFC, so a decomposed é finds the composed one.
    expect(await listed({ name: "cafe\u0301" })).toEqual([cafe]);
    expect(await listed({ name: "", type: "IMAGE/" })).toEqual([png]);
    expect(await listed({ type: "text/plain", order: "oldest" })).toEqual([txt, cafe]);
    const first = await api.files({ owner: "u1", order: "oldest", limit: 2 });
    expect(first.data?.items.map((file) => file.id)).toEqual([pdf, png]);
    const cursor = first.data?.cursor ?? undefined;
    const next = await api.files({ owner: "u1", order: "oldest", limit: 2, cursor });
    expect(next.data?.items.map((file) => file.id)).toEqual([txt, cafe]);
    const elsewhere = [
      { owner: "u1", cursor },
      { owner: "u1", order: "oldest", name: "report", cursor },
      { owner: "u1", order: "oldest", route: "owned", cursor },
    ];
    const refused = await Promise.all(elsewhere.map((options) => api.files(options as FilesOptions)));
    const otherListing =
      "INVALID_INPUT: cursor belongs to a listing with another route, name, type or order. Pass the options of the page that returned it, or leave cursor out to start again.";
    expect(refused.map(({ error }) => `${error?.code}: ${error?.message}`)).toEqual(elsewhere.map(() => otherListing));
    // The default listing's cursor is a plain one, as 0.3 made, and is refused by a filtered listing all the same.
    const plain = (await api.files({ owner: "u1", limit: 1 })).data?.cursor ?? undefined;
    expect(plain).toMatch(/^\d+:/);
    expect((await api.files({ owner: "u1", type: "text/", cursor: plain })).error?.code).toBe("INVALID_INPUT");
  });

  it.for([
    { name: "an accept pattern for a type", options: { owner: "u1", type: "image/*" } },
    { name: "a cursor no listing returned", options: { owner: "u1", cursor: "page-2" } },
  ])("refuses $name with INVALID_INPUT", async ({ options }) => {
    const fixture = storeFixture({ owned });
    expect((await fixture.cloudrop.api.files(options as FilesOptions)).error?.code).toBe("INVALID_INPUT");
  });
});
