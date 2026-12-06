import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ok } from "../errors.ts";
import type { StorageDriver } from "../storage/driver.ts";
import { PUBLIC_URL, serverFixture } from "../testing/server-fixture.ts";
import { allowAnyone, route } from "./route.ts";

const files = route({ accept: "*/*", maxSize: "1MB", authorize: allowAnyone });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-15T12:34:56Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

/** A server whose storage is the fake with some methods replaced. */
function withStorage(changes: Partial<StorageDriver>) {
  return serverFixture({ files }, { storage: { ...serverFixture({ files }).storage, ...changes } });
}

describe("api.getUrl", () => {
  it("returns the plain public URL, percent-encoded, when the storage has one", async () => {
    const { cloudrop } = serverFixture({ files }, { publicUrl: true });
    expect(await cloudrop.api.getUrl("team files/a+b.png")).toEqual({
      data: { url: `${PUBLIC_URL}/team%20files/a%2Bb.png`, expiresAt: null },
      error: null,
    });
  });

  it("signs a private URL at the start of its window, valid for two windows", async () => {
    const fixture = serverFixture({ files });
    await fixture.storage.put("docs/a.txt", "hello");
    const { data } = await fixture.cloudrop.api.getUrl("docs/a.txt", { expiresIn: 3600 });
    const url = new URL(data?.url ?? "");
    expect({
      date: url.searchParams.get("X-Amz-Date"),
      expires: url.searchParams.get("X-Amz-Expires"),
      expiresAt: data?.expiresAt,
    }).toEqual({ date: "20261115T120000Z", expires: "7200", expiresAt: new Date("2026-11-15T14:00:00Z") });
    expect(await (await fixture.fake.fetch(url)).text()).toBe("hello");
  });

  it("signs a URL with the download name even on a public bucket, which cannot set it", async () => {
    const fixture = serverFixture({ files }, { publicUrl: true });
    await fixture.storage.put("r/1.pdf", "pdf");
    const { data } = await fixture.cloudrop.api.getUrl("r/1.pdf", { download: "Raport roczny.pdf" });
    const response = await fixture.fake.fetch(data?.url ?? "");
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename=\"Raport roczny.pdf\"; filename*=UTF-8''Raport%20roczny.pdf",
    );
  });

  it.for<{ name: string; options: Record<string, unknown>; message: string }>([
    // Two windows of 302,401 s pass R2's 7-day presign limit.
    {
      name: "an expiry of 302,401 s",
      options: { expiresIn: 302_401 },
      message: "expiresIn must be a whole number of seconds from 1 to 302400.",
    },
    // A lone surrogate cannot be percent-encoded for filename*: encodeURIComponent would throw a URIError.
    {
      name: "a download name with a lone surrogate",
      options: { download: "\uD800.pdf" },
      message: 'download must be a file name, such as "report.pdf".',
    },
  ])("refuses $name", async ({ options, message }) => {
    const { cloudrop } = serverFixture({ files });
    expect((await cloudrop.api.getUrl("a.txt", options)).error).toMatchObject({ code: "INVALID_INPUT", message });
  });
});

describe("api.deletePrefix", () => {
  it("deletes every page under the prefix, proves it empty, and leaves a neighbouring prefix alone", async () => {
    const { storage } = serverFixture({ files });
    // Pages of two keys, so three keys need a second page. At R2's 1,000-key page that took 1,001 keys and ~2,000
    // signed requests to the fake, about 250 ms, for the same loop.
    const { cloudrop } = serverFixture(
      { files },
      { storage: { ...storage, list: (prefix, options) => storage.list(prefix, { ...options, limit: 2 }) } },
    );
    await Promise.all(
      ["users/42/a.txt", "users/42/b.txt", "users/42/c.txt", "users/420/keep.txt"].map((key) => storage.put(key, "x")),
    );
    expect(await cloudrop.api.deletePrefix("users/42/")).toEqual({
      data: { deleted: 3, verifiedAt: new Date("2026-11-15T12:34:56Z") },
      error: null,
    });
    expect((await storage.list("users/")).data?.items.map((item) => item.key)).toEqual(["users/420/keep.txt"]);
  });

  // Without the slash "users/42" would also match "users/420/"; no key starts with "/".
  it.for<{ name: string; prefix: string }>([
    { name: "a prefix without a trailing slash", prefix: "users/42" },
    { name: "a prefix with a leading slash", prefix: "/users/42/" },
  ])("refuses $name without listing anything", async ({ prefix }) => {
    const fixture = serverFixture({ files });
    expect((await fixture.cloudrop.api.deletePrefix(prefix)).error?.code).toBe("INVALID_INPUT");
    expect(fixture.storageCalls).toEqual([]);
  });

  it("deletes nothing when the listing returns a key outside the prefix", async () => {
    const deleteMany = vi.fn<StorageDriver["deleteMany"]>();
    const fixture = withStorage({
      list: async () =>
        ok({ items: [{ key: "users/7/private.txt", size: 1, etag: "e", uploadedAt: new Date() }], nextCursor: null }),
      deleteMany,
    });
    expect((await fixture.cloudrop.api.deletePrefix("users/42/")).error?.message).toBe(
      "The storage listed keys outside the prefix, so nothing more was deleted.",
    );
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it("deletes a key R2 lists in another Unicode form of the prefix, exactly as it was listed (M9-H6)", async () => {
    // R2 stores "Amélie" in NFC and in NFD as one key and lists it, under either prefix, in the form last written;
    // the fake does the same (M11-R26). The key is written in NFD and the prefix asked in NFC.
    const nfdKey = "users/Ame\u0301lie/a.txt";
    const bucket = serverFixture({ files });
    await bucket.storage.put(nfdKey, "a");
    await bucket.storage.put("users/Amelia/b.txt", "b");
    const asked: string[] = [];
    const { cloudrop } = serverFixture(
      { files },
      {
        storage: {
          ...bucket.storage,
          deleteMany: (keys) => {
            asked.push(...keys);
            return bucket.storage.deleteMany(keys);
          },
        },
      },
    );
    const result = await cloudrop.api.deletePrefix("users/Am\u00e9lie/");
    // The key goes to the bucket in the listing's own bytes, not in the prefix's form: a store that compares keys
    // byte for byte would not find the other one.
    expect({ deleted: result.data?.deleted, error: result.error, asked, left: bucket.fake.keys() }).toEqual({
      deleted: 1,
      error: null,
      asked: [nfdKey],
      left: ["users/Amelia/b.txt"],
    });
  });

  it("fails instead of looping when deleted keys are listed again", async () => {
    const fixture = withStorage({
      list: async () =>
        ok({ items: [{ key: "users/42/ghost.txt", size: 1, etag: "e", uploadedAt: new Date() }], nextCursor: null }),
      deleteMany: async (keys) => ok({ deleted: [...keys], failed: [] }),
    });
    expect((await fixture.cloudrop.api.deletePrefix("users/42/")).error).toMatchObject({
      code: "STORAGE_ERROR",
      retryable: true,
      message: "Some keys were still listed after they were deleted. Retry deletePrefix.",
    });
  });
});

// /upload stores every key in NFC, so the same text passed to cloudrop.api must name the same object on a store that
// compares keys byte for byte, as the fake and S3 do (M11-R44). "Zoé" is written here with a combining accent (NFD).
describe("api keys in another Unicode form", () => {
  const NFC = "users/Zo\u00e9/";
  const NFD = "users/Zoe\u0301/";

  it("writes, reads, copies and deletes the NFC key", async () => {
    const { cloudrop, storage } = serverFixture({ files });
    const keys = async () => (await storage.list("users/")).data?.items.map((item) => item.key);
    await cloudrop.api.putObject(`${NFD}a.txt`, "x");
    await cloudrop.api.copyObject(`${NFD}a.txt`, `${NFD}b.txt`);
    const written = await keys();
    const size = (await cloudrop.api.headObject(`${NFD}b.txt`)).data?.size;
    await cloudrop.api.deleteObject(`${NFD}a.txt`);
    await cloudrop.api.deleteObjects([`${NFD}b.txt`]);
    expect({ written, size, left: await keys() }).toEqual({
      written: [`${NFC}a.txt`, `${NFC}b.txt`],
      size: 1,
      left: [],
    });
  });
});
