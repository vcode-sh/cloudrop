import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { complete } from "../testing/complete-fixture.ts";
import { type MemoryStore, memoryStore } from "../testing/memory-store.ts";
import { gate, hello, NOW, owned, recordCalls, storeFixture, TEXT } from "../testing/store-fixture.ts";
import { route } from "./route.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (ms: number) => vi.setSystemTime(NOW.getTime() + ms);
const time = (ms: number) => new Date(NOW.getTime() + ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const other = route(
  { accept: "*/*", maxSize: "1GB", authorize: () => ({ userId: "u2" }) },
  { owner: ({ userId }) => userId },
);

type Fixture = ReturnType<typeof storeFixture>;

/** Uploads one file on `routeName` and completes it unless `completeIt` is false; answers its ticket. */
async function upload(fixture: Fixture, routeName: string, completeIt = true) {
  const ticket = await fixture.single(routeName, TEXT);
  await fixture.send(ticket.put, hello);
  if (completeIt) expect((await complete(fixture, ticket.token)).status).toBe(200);
  return ticket;
}

const stored = async (fixture: Fixture, key: string) => (await fixture.storage.head(key)).data !== null;

describe("cloudrop.api.eraseOwner", () => {
  it("revokes, deletes and removes the owner's files, and reports done once a late PUT can no longer land", async () => {
    const fixture = storeFixture({ owned, other });
    const old = await upload(fixture, "owned");
    const theirs = await upload(fixture, "other");
    at(2 * HOUR);
    const open = await upload(fixture, "owned", false);
    const { api } = fixture.cloudrop;
    // The first run marks the owner, and every later run keeps that time.
    const requestedAt = time(2 * HOUR);
    expect(await api.eraseOwner("u1")).toEqual({
      data: {
        requestedAt,
        revoked: 1,
        deleted: 1,
        refused: 0,
        cleaned: 1,
        failed: 0,
        waiting: 1,
        prefixed: 0,
        done: false,
      },
      error: null,
    });
    expect([
      await stored(fixture, old.key),
      await stored(fixture, open.key),
      await stored(fixture, theirs.key),
    ]).toEqual([false, false, true]);
    // A PUT of the revoked upload, started with its URL before the URL ran out, lands after the first run.
    expect((await fixture.send(open.put, hello)).status).toBe(200);
    // The URL was signed when the upload was revoked, so it worked for 15 minutes more; then an hour of grace.
    at(2 * HOUR + 15 * MINUTE + HOUR - 1);
    expect((await api.eraseOwner("u1")).data?.done).toBe(false);
    at(2 * HOUR + 15 * MINUTE + HOUR);
    expect(await api.eraseOwner("u1")).toEqual({
      data: {
        requestedAt,
        revoked: 0,
        deleted: 0,
        refused: 0,
        cleaned: 1,
        failed: 0,
        waiting: 0,
        prefixed: 0,
        done: true,
      },
      error: null,
    });
    expect(await stored(fixture, open.key)).toBe(false);
    const erasure = { requestedAt, erasedAt: time(2 * HOUR + 15 * MINUTE + HOUR) };
    expect((await api.usage("u1")).data).toEqual({ reservedBytes: 0, activeBytes: 0, files: 0, erasure });
    expect((await api.file(theirs.id)).data?.status).toBe("completed");
  });

  // eraseOwner never ends a completion: one its server never finished stays until the sweep ends it, once it is past
  // its lease and the grace (1 hour) past its token's deadline (24 hours after /upload). The sweep keeps the object of
  // a stuck completion for the app to check, but not one of an owner being erased: its erase pass then removes it.
  it("waits for the sweep to end a completion its server never finished, whose erase pass then removes it", async () => {
    const fixture = storeFixture({ owned });
    const stuck = await upload(fixture, "owned", false);
    await fixture.store.claim(stuck.id, "lost", new Date(), 60_000);
    const { api } = fixture.cloudrop;
    at(25 * HOUR);
    expect((await api.sweep()).data?.reported).toEqual([]);
    at(25 * HOUR + 1);
    expect((await api.eraseOwner("u1")).data).toMatchObject({ cleaned: 0, waiting: 1, done: false });
    expect(await stored(fixture, stuck.key)).toBe(true);
    const swept = (await api.sweep()).data;
    expect(swept?.reported.map((row) => [row.id, row.status])).toEqual([[stuck.id, "failed"]]);
    expect([swept?.erasing, swept?.erased, await stored(fixture, stuck.key)]).toEqual([1, 1, false]);
    expect((await api.eraseOwner("u1")).data).toMatchObject({ cleaned: 0, waiting: 0, done: true });
  });

  it("is not done while a completion is under way, and deletes the file once it completed", async () => {
    const paused = gate();
    const hooks: string[] = [];
    const slow = route(
      { accept: "*/*", maxSize: "1GB", authorize: () => ({ userId: "u1" }) },
      {
        owner: ({ userId }) => userId,
        onComplete: () => paused.pass(),
        onDelete: ({ file, reason }) => void hooks.push(`${reason} ${file.id}`),
      },
    );
    const fixture = storeFixture({ slow });
    const ticket = await upload(fixture, "slow", false);
    const completing = complete(fixture, ticket.token);
    await paused.arrived;
    expect((await fixture.cloudrop.api.eraseOwner("u1")).data).toMatchObject({ waiting: 1, done: false });
    paused.open();
    expect((await completing).status).toBe(200);
    // Kept with its object and its hook not run, until a run finds it completed.
    expect([await stored(fixture, ticket.key), hooks]).toEqual([true, []]);
    expect((await fixture.cloudrop.api.eraseOwner("u1")).data).toMatchObject({ deleted: 1, done: false });
    expect([await stored(fixture, ticket.key), hooks]).toEqual([false, [`erased ${ticket.id}`]]);
  });

  it("counts a file whose key it cannot check as failed, logs it, and is not done", async () => {
    const fixture = storeFixture({ owned });
    const ticket = await upload(fixture, "owned");
    // Past the file's URLs and the grace: nothing is waiting, so the failure alone keeps the run from done.
    at(2 * HOUR);
    fixture.fake.fetch = () => Promise.reject(new TypeError("network down"));
    expect((await fixture.cloudrop.api.eraseOwner("u1")).data).toEqual({
      requestedAt: time(2 * HOUR),
      revoked: 0,
      deleted: 1,
      refused: 0,
      cleaned: 0,
      failed: 1,
      waiting: 0,
      prefixed: 0,
      done: false,
    });
    expect(fixture.logger.errors.map((entry) => entry.message)).toEqual([
      `cloudrop: eraseOwner could not remove what file ${ticket.id} left in the bucket. Run eraseOwner again.`,
    ]);
  });

  it("stops between two files of one page once its signal aborts, with no store call after", async () => {
    const base = memoryStore();
    const controller = new AbortController();
    const recorded = recordCalls<MemoryStore>({
      ...base,
      list: (input) => base.list({ ...input, limit: Math.min(input.limit, 100) }),
      // The signal aborts just as the first file's deletion is recorded; the calls recorded from then on follow it.
      end: async (...call) => {
        const ended = await base.end(...call);
        controller.abort();
        recorded.calls.length = 0;
        return ended;
      },
    });
    const fixture = storeFixture({ owned }, { store: recorded.store });
    await upload(fixture, "owned");
    await upload(fixture, "owned");
    const report = await fixture.cloudrop.api.eraseOwner("u1", { signal: controller.signal });
    expect(report.data).toEqual({
      requestedAt: NOW,
      revoked: 0,
      deleted: 1,
      refused: 0,
      cleaned: 0,
      failed: 0,
      waiting: 0,
      prefixed: 0,
      done: false,
    });
    expect(recorded.calls).toEqual([]);
    expect((await fixture.store.raw.files()).map((row) => row.status).sort()).toEqual(["completed", "deleted"]);
  });

  it("reads every page of the owner's files", async () => {
    const base = memoryStore();
    // A page is 100 rows; this store answers one row a page.
    const store = { ...base, list: (input: Parameters<MemoryStore["list"]>[0]) => base.list({ ...input, limit: 1 }) };
    const fixture = storeFixture({ owned }, { store });
    await upload(fixture, "owned");
    await upload(fixture, "owned");
    at(2 * HOUR);
    expect((await fixture.cloudrop.api.eraseOwner("u1")).data).toMatchObject({ deleted: 2, cleaned: 2, done: true });
  });

  it("counts a file it cannot mark cleaned as failed, and the next run finishes it", async () => {
    const fixture = storeFixture({ owned });
    await upload(fixture, "owned");
    at(2 * HOUR);
    fixture.store.injectFailure("cleaned", 0);
    const { api } = fixture.cloudrop;
    expect((await api.eraseOwner("u1")).data).toMatchObject({ deleted: 1, cleaned: 0, failed: 1, done: false });
    expect((await api.eraseOwner("u1")).data).toMatchObject({ cleaned: 1, failed: 0, done: true });
  });

  it("refuses an empty owner with INVALID_INPUT", async () => {
    const fixture = storeFixture({ owned });
    expect((await fixture.cloudrop.api.eraseOwner("")).error?.code).toBe("INVALID_INPUT");
  });
});
