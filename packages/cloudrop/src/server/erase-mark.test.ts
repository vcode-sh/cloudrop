import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UploadResponse } from "../protocol/types.ts";
import { complete } from "../testing/complete-fixture.ts";
import { gate, hello, NOW, owned, storeFixture, TEXT } from "../testing/store-fixture.ts";
import { route } from "./route.ts";

// Contract: M12-O. eraseOwner marks the owner first, so an /upload that passed authorize before the mark is refused
// (M12-O2); it empties erase.prefixes only once the rows are done, and only folders that hold the owner as a whole
// segment (M12-O3); the sweep finishes what one call could not (M12-O4); reopenOwner lets the owner in again (M12-O5).
// Oracles: the /upload answer, the fake bucket's objects and the memory store's rows.

const HOUR = 3_600_000;
const at = (ms: number) => vi.setSystemTime(NOW.getTime() + ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const BEING_ERASED = {
  kind: "rejected",
  error: {
    code: "FORBIDDEN",
    message: "This account is being erased, so it can no longer upload files.",
    retryable: false,
    // What tells this FORBIDDEN from an app's own (M14-F1).
    details: { reason: "account_erasing" },
  },
};

type Fixture = ReturnType<typeof storeFixture>;

async function uploadOne(fixture: Fixture, routeName = "owned") {
  const response = await fixture.post("upload", { route: routeName, files: [TEXT] });
  expect(response.status).toBe(200);
  return ((await response.json()) as UploadResponse).files[0];
}

/** Uploads one file of u1's and completes it. */
async function completed(fixture: Fixture) {
  const ticket = await fixture.single("owned", TEXT);
  await fixture.send(ticket.put, hello);
  expect((await complete(fixture, ticket.token)).status).toBe(200);
  return ticket;
}

const keys = async (fixture: Fixture) => (await fixture.storage.list("exports/")).data?.items.map((item) => item.key);

describe("eraseOwner's mark", () => {
  it("refuses with FORBIDDEN an /upload whose authorize resolved after the mark, and writes no row", async () => {
    const paused = gate();
    const slow = route(
      {
        accept: "*/*",
        maxSize: "1GB",
        authorize: async () => {
          await paused.pass();
          return { userId: "u1" };
        },
      },
      { owner: ({ userId }) => userId },
    );
    const fixture = storeFixture({ slow });
    const uploading = uploadOne(fixture, "slow");
    await paused.arrived;
    // Nothing of u1's yet: the call marks the owner and finishes the erasure at once.
    expect((await fixture.cloudrop.api.eraseOwner("u1")).data?.done).toBe(true);
    paused.open();
    expect(await uploading).toEqual(BEING_ERASED);
    expect(await fixture.store.raw.files()).toEqual([]);
  });

  it("lets the owner upload again after reopenOwner, which reports whether there was a mark", async () => {
    const fixture = storeFixture({ owned });
    const { api } = fixture.cloudrop;
    await api.eraseOwner("u1");
    expect(await uploadOne(fixture)).toEqual(BEING_ERASED);
    expect(await api.reopenOwner("u1")).toEqual({ data: { reopened: true }, error: null });
    expect((await uploadOne(fixture))?.kind).toBe("single");
    expect((await api.usage("u1")).data?.erasure).toBeNull();
    expect(await api.reopenOwner("u1")).toEqual({ data: { reopened: false }, error: null });
  });
});

describe("eraseOwner's prefixes", () => {
  it("empties the owner's folders only once the rows are done, and no one else's", async () => {
    const fixture = storeFixture({ owned }, { erase: { prefixes: (owner) => [`exports/${owner}/`] } });
    await fixture.storage.put("exports/u1/a.txt", "theirs");
    await fixture.storage.put("exports/u2/b.txt", "someone else's");
    await completed(fixture);
    const { api } = fixture.cloudrop;
    // The completed file's URLs and the grace have not run out: the rows are not done, so the folder stays.
    expect((await api.eraseOwner("u1")).data).toMatchObject({ deleted: 1, waiting: 1, prefixed: 0, done: false });
    expect(await keys(fixture)).toEqual(["exports/u1/a.txt", "exports/u2/b.txt"]);
    at(2 * HOUR);
    expect((await api.eraseOwner("u1")).data).toMatchObject({ cleaned: 1, prefixed: 1, done: true });
    expect(await keys(fixture)).toEqual(["exports/u2/b.txt"]);
  });

  // Review finding B2: a route without its own prefix keeps its files under its name (M12-A10), so an owner named like
  // the route would empty every owner's files of that route (M12-R6).
  it("refuses a prefix under the folder of a route without a prefix, and keeps that route's files", async () => {
    const docs = route(
      { accept: "*/*", maxSize: "1GB", authorize: () => ({ userId: "alice" }) },
      { owner: ({ userId }) => userId },
    );
    const fixture = storeFixture({ docs }, { erase: { prefixes: (owner) => [`${owner}/`] } });
    const ticket = await fixture.single("docs", TEXT);
    await fixture.send(ticket.put, hello);
    expect((await complete(fixture, ticket.token)).status).toBe(200);
    const { api } = fixture.cloudrop;
    expect(await api.eraseOwner("docs")).toEqual({
      data: null,
      error: expect.objectContaining({
        code: "INVALID_CONFIG",
        message:
          'erase.prefixes answered "docs/". Its first folder is that of route "docs", which has no prefix and keeps every owner\'s files under its name. Start each prefix with a folder no such route uses, such as "exports/<owner>/", or give route "docs" a prefix.',
      }),
    });
    expect([ticket.key.startsWith("docs/"), (await fixture.storage.head(ticket.key)).data?.size]).toEqual([true, 5]);
  });

  const RULE =
    'It must answer a list of folders that end in "/" and each have the owner, as it is or URI-encoded, as one whole segment between slashes, such as "exports/<owner>/", so that no prefix reaches every owner\'s files. If owner ids can contain "/", use encodeURIComponent(owner), or one owner\'s folder holds another\'s.';
  it.for([
    { name: "the owner inside a longer segment", owner: "u1", prefix: "exports/u10/", why: RULE },
    // Holds the owner as a segment, but no key can start with it, so deletePrefix never empties it.
    {
      name: "a leading slash",
      owner: "u1",
      prefix: "/u1/",
      why: "No key can start with it: The object key starts with a slash. Remove the leading slash.",
    },
  ])("refuses $name with INVALID_CONFIG, before it marks the owner", async ({ owner, prefix, why }) => {
    const fixture = storeFixture({ owned }, { erase: { prefixes: () => [prefix] } });
    const { api } = fixture.cloudrop;
    expect(await api.eraseOwner(owner)).toEqual({
      data: null,
      error: expect.objectContaining({
        code: "INVALID_CONFIG",
        message: `erase.prefixes answered ${JSON.stringify(prefix)}. ${why}`,
      }),
    });
    expect((await api.usage(owner)).data?.erasure).toBeNull();
  });
});
