import { describe, expect, it } from "vitest";
import { pgExecutor, sqlStore } from "../adapters/sql.ts";
import { withRoute } from "../adapters/transactional.ts";
import { memoryStore } from "../testing/memory-store.ts";
import { serverFixture } from "../testing/server-fixture.ts";
import { leaseStore } from "../testing/store-fixture.ts";
import { createCloudrop } from "./cloudrop.ts";
import { allowAnyone, route } from "./route.ts";

const files = route({ accept: "*/*", maxSize: "1MB", authorize: allowAnyone });
const { storage } = serverFixture({ files });
const SECRET = "test-secret-0123456789abcdef0123456789";

/** A node-postgres pool that answers no rows: enough to build a sqlStore, which reads nothing until its first call. */
const pool = { query: async () => ({ rows: [] }), connect: async () => ({ ...pool, release() {} }) };

/** createCloudrop with sound defaults and the given options, called the way plain JavaScript may call it. */
function create(options: Record<string, unknown>) {
  return () =>
    createCloudrop({ storage, secret: SECRET, routes: { files }, ...options } as Parameters<typeof createCloudrop>[0]);
}

describe("createCloudrop with a store: configuration errors", () => {
  const store = memoryStore();
  it.for<{ name: string; make: () => unknown; message: string }>([
    {
      name: "a store missing a method",
      make: create({ store: { ...store, claim: undefined } }),
      message:
        "store must be a CloudropStore, such as sqlStore(...) from cloudrop/adapters/sql. Its claim method is missing.",
    },
    {
      name: "a replacing route without owner",
      make: create({
        store,
        routes: { avatar: route({ accept: "image/*", maxSize: 1, replace: true, authorize: allowAnyone }) },
      }),
      message:
        'Route "avatar": replace keeps one file per owner, so it needs owner. Add owner to the route, or remove replace.',
    },
  ])("throws INVALID_CONFIG for $name", ({ make, message }) => {
    expect(make).toThrow(expect.objectContaining({ code: "INVALID_CONFIG", message }));
  });
});

// A quota is held to the store's usage counters, and a store built to keep none says so (M14-D6).
describe("createCloudrop with a store: quota and usageTracking", () => {
  it('refuses quota with a store built with usageTracking: "external", naming both options', () => {
    const quota = () => 1024;
    const store = sqlStore(pgExecutor(pool), { usageTracking: "external" });
    expect(create({ store, quota })).toThrow(
      expect.objectContaining({ code: "INVALID_CONFIG", message: expect.stringMatching(/quota.*usageTracking/) }),
    );
    // Each alone is fine: the store without a quota, and a quota on a store that counts usage itself.
    expect(create({ store })).not.toThrow();
    expect(create({ store: sqlStore(pgExecutor(pool)), quota })).not.toThrow();
  });
});

describe("createCloudrop with a store: branded routes", () => {
  it("accepts a route from a store's own route() and plain routes beside it", () => {
    const store = withRoute(memoryStore());
    const branded = store.route({ accept: "*/*", maxSize: 1, authorize: allowAnyone });
    expect(create({ store, routes: { branded, files } })).not.toThrow();
  });

  // The store guide's logging wrapper (M12-R1): a spread copy with one method replaced, its own route(), passed itself.
  it("accepts a spread copy of a transactional sqlStore with routes from the copy's route()", () => {
    const store = sqlStore(pgExecutor(pool), { transaction: true });
    const logged = { ...store, get: (id: string) => store.get(id) };
    const branded = logged.route({ accept: "*/*", maxSize: 1, authorize: allowAnyone });
    expect(create({ store: logged, routes: { branded } })).not.toThrow();
  });

  it("refuses a route from a store's route() given another store", () => {
    const branded = withRoute(memoryStore()).route({ accept: "*/*", maxSize: 1, authorize: allowAnyone });
    expect(create({ store: memoryStore(), routes: { branded } })).toThrow(
      expect.objectContaining({
        code: "INVALID_CONFIG",
        message:
          "Route \"branded\" was made by another store's route(), so its onComplete expects that store's tx. Pass that store, or a copy of it made with spread ({ ...store }), to createCloudrop, or build the route with route().",
      }),
    );
  });

  it("refuses a branded route when its store has no transaction", () => {
    const store = withRoute(leaseStore());
    const branded = store.route({ accept: "*/*", maxSize: 1, authorize: allowAnyone });
    expect(create({ store, routes: { branded } })).toThrow(
      expect.objectContaining({
        code: "INVALID_CONFIG",
        message:
          'Route "branded" expects a tx in onComplete, but the store has no transaction. Build the store with transaction: true, or build the route with route().',
      }),
    );
  });
});

// Contract: M14-F12. The options a route can ask for only with a store, and the one that needs a store method a
// hand-written store may lack.
describe("createCloudrop: the 1.1 route options that need a store", () => {
  const withOption = (option: Record<string, unknown>, callbacks: Record<string, unknown> = {}) => ({
    files: route({ accept: "*/*", maxSize: "1MB", authorize: allowAnyone, ...option }, callbacks),
  });

  it.for([
    { option: "confirmationRetryWindowMs", routes: withOption({ confirmationRetryWindowMs: 60_000 }) },
    { option: "deferMultipart", routes: withOption({ deferMultipart: true }) },
    { option: "afterCompleteBatch", routes: withOption({}, { afterCompleteBatch: () => {} }) },
  ])("refuses $option without a store, and takes it with one", ({ option, routes }) => {
    expect(create({ routes })).toThrow(
      expect.objectContaining({
        code: "INVALID_CONFIG",
        message: expect.stringContaining(`${option} needs a database`),
      }),
    );
    expect(create({ routes, store: memoryStore() })).not.toThrow();
  });

  it("refuses confirmationRetryWindowMs on a store that cannot record the deadline", () => {
    const { retryUntil: _retryUntil, ...written } = memoryStore();
    expect(create({ store: written, routes: withOption({ confirmationRetryWindowMs: 60_000 }) })).toThrow(
      expect.objectContaining({ code: "INVALID_CONFIG", message: expect.stringContaining("retryUntil") }),
    );
    // Every other 1.1 option works on a store written for 1.0: the server falls back to its per-file methods.
    expect(create({ store: written, routes: withOption({ deferMultipart: true }) })).not.toThrow();
  });

  it("takes a retry window from one second to the token's life, and nothing outside", () => {
    const store = memoryStore();
    const make = (confirmationRetryWindowMs: number) =>
      create({ store, routes: withOption({ confirmationRetryWindowMs, tokenTtlSeconds: 300 }) });
    for (const inside of [1000, 300_000]) expect(make(inside)).not.toThrow();
    for (const outside of [999, 300_001]) {
      expect(make(outside)).toThrow(expect.objectContaining({ code: "INVALID_CONFIG" }));
    }
  });

  it('refuses erase at construction and api.eraseOwner at runtime with usageTracking: "external"', async () => {
    const store = { ...memoryStore(), usageTracking: "external" as const };
    expect(create({ store, erase: { prefixes: (owner: string) => [`exports/${owner}/`] } })).toThrow(
      expect.objectContaining({ code: "INVALID_CONFIG", message: expect.stringContaining("erase") }),
    );
    const server = createCloudrop({ storage, secret: SECRET, routes: { files }, store });
    const answer = await server.api.eraseOwner("u1");
    expect(answer.error?.code).toBe("INVALID_CONFIG");
  });
});
