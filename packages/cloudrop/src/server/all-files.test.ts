import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { complete, files } from "../testing/complete-fixture.ts";
import { memoryStore } from "../testing/memory-store.ts";
import { hello, NOW, owned, storeFixture, TEXT } from "../testing/store-fixture.ts";
import type { AllFilesOptions } from "./all-files.ts";
import { route } from "./route.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const other = route({ accept: "*/*", maxSize: "1GB", authorize: () => ({}) }, { owner: () => "u2" });
const OTHER_LISTING =
  "INVALID_INPUT: cursor belongs to a listing with another owner, status, route, name, type or order. Pass the options of the page that returned it, or leave cursor out to start again.";

type Fixture = ReturnType<typeof storeFixture>;

/** One upload on `routeName`, `minutes` after NOW, completed unless `finish` is false. Answers the file's id. */
async function uploadAt(fixture: Fixture, routeName: string, minutes: number, finish = true): Promise<string> {
  vi.setSystemTime(NOW.getTime() + minutes * 60_000);
  const ticket = await fixture.single(routeName, TEXT);
  if (finish) {
    await fixture.send(ticket.put, hello);
    expect((await complete(fixture, ticket.token)).status).toBe(200);
  }
  return ticket.id;
}

/**
 * Four uploads a minute apart: "u1" completes one on `owned`, "u2" one on `other`, nobody's completes on `files`, and
 * "u1" leaves a last one pending.
 */
async function uploads() {
  const fixture = storeFixture({ owned, other, files });
  const mine = await uploadAt(fixture, "owned", 1);
  const theirs = await uploadAt(fixture, "other", 2);
  const nobodys = await uploadAt(fixture, "files", 3);
  const pending = await uploadAt(fixture, "owned", 4, false);
  return { api: fixture.cloudrop.api, fixture, mine, theirs, nobodys, pending };
}

const idsOf = (page: { data: { items: { id: string }[] } | null }) => page.data?.items.map((file) => file.id);

describe("cloudrop.api.allFiles", () => {
  it("lists the files of every owner in any status, those without an owner included, a page at a time", async () => {
    const { api, mine, theirs, nobodys, pending } = await uploads();
    const first = await api.allFiles({ limit: 3 });
    expect(idsOf(first)).toEqual([pending, nobodys, theirs]);
    expect(first.data?.items[0]).toEqual((await api.file(pending)).data);
    const rest = await api.allFiles({ limit: 3, cursor: first.data?.cursor ?? undefined });
    expect(rest).toEqual({ data: { items: [(await api.file(mine)).data], cursor: null }, error: null });
    // With no options at all it is the same listing, 100 a page.
    expect(idsOf(await api.allFiles())).toEqual([pending, nobodys, theirs, mine]);
  });

  it("narrows to an owner, a status, a route, a name and a type, oldest first when asked", async () => {
    const { api, mine, theirs, nobodys, pending } = await uploads();
    expect({
      owner: idsOf(await api.allFiles({ owner: "u1" })),
      status: idsOf(await api.allFiles({ status: "completed" })),
      pendingOfOwner: idsOf(await api.allFiles({ owner: "u1", status: "pending" })),
      route: idsOf(await api.allFiles({ route: "files" })),
      oldest: idsOf(await api.allFiles({ name: "HELLO", type: "TEXT/", order: "oldest" })),
      noMatch: idsOf(await api.allFiles({ owner: "u2", status: "deleted" })),
    }).toEqual({
      owner: [pending, mine],
      status: [nobodys, theirs, mine],
      pendingOfOwner: [pending],
      route: [nobodys],
      oldest: [mine, theirs, nobodys, pending],
      noMatch: [],
    });
  });

  it("gives cursors that page only the listing that made them, never another one", async () => {
    const { api, pending } = await uploads();
    const cursor = (await api.allFiles({ owner: "u1", limit: 1 })).data?.cursor ?? undefined;
    expect(cursor).toMatch(/^all\.[0-9a-f]{8}\.\d+:/);
    expect(idsOf(await api.allFiles({ owner: "u1", limit: 1 }))).toEqual([pending]);
    const elsewhere: AllFilesOptions[] = [
      { owner: "u2", cursor },
      { owner: "u1", order: "oldest", cursor },
    ];
    const refused = await Promise.all(elsewhere.map((options) => api.allFiles(options)));
    expect(refused.map(({ error }) => `${error?.code}: ${error?.message}`)).toEqual(elsewhere.map(() => OTHER_LISTING));
  });

  it("has its cursors refused by api.files", async () => {
    const { api } = await uploads();
    const everyone = (await api.allFiles({ limit: 1 })).data?.cursor ?? undefined;
    const { error } = await api.files({ owner: "u1", cursor: everyone });
    expect(`${error?.code}: ${error?.message}`).toBe(
      "INVALID_INPUT: cursor belongs to a listing with another route, name, type or order. Pass the options of the page that returned it, or leave cursor out to start again.",
    );
  });

  it("keeps a listing that names an owner inside that owner, whatever position a forged cursor names", async () => {
    const { api, fixture, mine, theirs, pending } = await uploads();
    const cursor = (await api.allFiles({ owner: "u1", limit: 1 })).data?.cursor ?? "";
    const mark = cursor.slice(0, cursor.lastIndexOf(".") + 1);
    const [row] = (await fixture.store.raw.files()).filter((file) => file.id === theirs);
    // The mark is a hash anyone can copy: after it, a position far in the future and one on another owner's file.
    const future = await api.allFiles({ owner: "u1", cursor: `${mark}${NOW.getTime() + 3_600_000}:zzzz` });
    expect(idsOf(future)).toEqual([pending, mine]);
    const onTheirs = await api.allFiles({ owner: "u1", cursor: `${mark}${row?.createdAt.getTime()}:${theirs}` });
    expect(idsOf(onTheirs)).toEqual([mine]);
  });

  it("refuses a limit of 0 with INVALID_INPUT", async () => {
    const fixture = storeFixture({ owned });
    const { data, error } = await fixture.cloudrop.api.allFiles({ limit: 0 });
    expect({ data, code: error?.code }).toEqual({ data: null, code: "INVALID_INPUT" });
  });

  it("refuses an owner key whose value is undefined, so a user id lost by a bug never lists every owner", async () => {
    const { api, pending, nobodys, theirs, mine } = await uploads();
    const session: { userId?: string } = {};
    const { data, error } = await api.allFiles({ owner: session.userId, status: "completed" });
    expect({ data, error: `${error?.code}: ${error?.message}` }).toEqual({
      data: null,
      error:
        "INVALID_INPUT: owner is undefined. Pass the owner's id to list that owner's files, or leave the owner key out to list every owner's files.",
    });
    // Only a call without the key crosses owners; another option that is undefined is one left out.
    expect(idsOf(await api.allFiles({ status: undefined }))).toEqual([pending, nobodys, theirs, mine]);
  });

  it("refuses the page of a store whose listAll ignores the owner", async () => {
    const store = memoryStore();
    const ignoring = { ...store, listAll: () => store.listAll({ ...EVERYTHING }) };
    const fixture = storeFixture({ owned, other, files }, { store: ignoring });
    await uploadAt(fixture, "owned", 1);
    await uploadAt(fixture, "other", 2);
    const { data, error } = await fixture.cloudrop.api.allFiles({ owner: "u2" });
    expect({ data, code: error?.code, retryable: error?.retryable }).toEqual({
      data: null,
      code: "SERVER_ERROR",
      retryable: false,
    });
    expect(fixture.logger.errors.map((entry) => entry.message)).toEqual([
      "cloudrop: the store's listAll answered files outside the owner, status, route, name, type or order asked for (owner u2). A store written by hand must apply every option listAll receives.",
    ]);
  });
});

/** The listing of every row, newest first: what a `listAll` that ignores its options answers. */
const EVERYTHING = {
  owner: null,
  status: null,
  route: null,
  name: null,
  type: null,
  order: "newest",
  limit: 100,
  cursor: null,
} as const;
