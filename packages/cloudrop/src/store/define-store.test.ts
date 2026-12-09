// defineStore (M12-S2): a hand-written store gets the store's code from it, and code from another copy of cloudrop is
// refused or interoperates cleanly on refusal errors. defineMinimalStore (M14-D8): a store with the nine lifecycle
// methods alone serves an upload and the sweep, and names the api call a method it lacks would serve.

import { describe, expect, it, vi } from "vitest";
import { CloudropError } from "../errors.ts";
import { route } from "../server/route.ts";
import type { CloudropStore } from "../server/store.ts";
import { STORE_PATHS } from "../server/store-paths.ts";
import { complete } from "../testing/complete-fixture.ts";
import { memoryStore } from "../testing/memory-store.ts";
import { serverFixture } from "../testing/server-fixture.ts";
import { hello, owned, TEXT } from "../testing/store-fixture.ts";
import { defineMinimalStore, type MinimalStore } from "./define-minimal-store.ts";
import { defineStore } from "./define-store.ts";

describe("defineStore", () => {
  it("gives a hand-written store the store's code: an upload completes and its row reads back", async () => {
    // Every method copied by name, as a hand-written store has them: no symbol properties.
    const methods = Object.fromEntries(Object.entries(memoryStore())) as unknown as CloudropStore<unknown>;
    const fixture = serverFixture({ owned }, { store: defineStore(methods) });
    const ticket = await fixture.single("owned", TEXT);
    await fixture.send(ticket.put, hello);
    await complete(fixture, ticket.token);
    expect(await fixture.cloudrop.api.file(ticket.id)).toEqual({
      data: expect.objectContaining({ id: ticket.id, owner: "u1", status: "completed" }),
      error: null,
    });
  });

  it("refuses store code from another copy of cloudrop, whose version differs", async () => {
    // Version 1 is a 1.0.x adapter beside this server: its completion code has no batches or deferred uploads.
    const store = { ...memoryStore(), [STORE_PATHS]: { version: 1 } };
    const { cloudrop } = serverFixture({ owned }, { store });
    expect(await cloudrop.api.file("f1")).toEqual({
      data: null,
      error: expect.objectContaining({
        code: "INVALID_CONFIG",
        message: "cloudrop is installed twice: the store's adapter comes from another copy. Install cloudrop once.",
      }),
    });
  });

  // A store from a second installed copy of the same version runs that copy's deletion code, which must still read the
  // app's CloudropError as a refusal (M12-R2).
  it("lets a store from a second copy of cloudrop keep a file whose onDelete refuses with the app's CloudropError", async () => {
    vi.resetModules();
    const secondCopy: typeof import("../testing.ts") = await import("../testing.ts");
    const refusal = new CloudropError("FORBIDDEN", "Keep it.");
    const kept = route(
      { accept: "*/*", maxSize: 1024, authorize: () => ({ userId: "u1" }) },
      { owner: ({ userId }) => userId, onDelete: () => refusal },
    );
    const fixture = serverFixture({ kept }, { store: secondCopy.memoryStore() });
    const ticket = await fixture.single("kept", TEXT);
    await fixture.send(ticket.put, hello);
    await complete(fixture, ticket.token);
    expect([await fixture.cloudrop.api.deleteFile(ticket.id), fixture.logger.errors]).toEqual([
      { data: null, error: refusal },
      [],
    ]);
  });
});

type Api = ReturnType<typeof serverFixture>["cloudrop"]["api"];

describe("defineMinimalStore", () => {
  /** The nine methods of an upload's life, copied by name from a memory store, and nothing else. */
  function lifecycleOnly(): MinimalStore {
    const { reserve, attach, get, claim, release, complete, end, stale, cleaned } = memoryStore();
    return { reserve, attach, get, claim, release, complete, end, stale, cleaned };
  }

  it("serves an upload, its deletion and the sweep with the nine lifecycle methods alone", async () => {
    const fixture = serverFixture({ owned }, { store: defineMinimalStore(lifecycleOnly()) });
    const ticket = await fixture.single("owned", TEXT);
    await fixture.send(ticket.put, hello);
    await complete(fixture, ticket.token);
    const { api } = fixture.cloudrop;
    expect((await api.file(ticket.id)).data).toMatchObject({ id: ticket.id, owner: "u1", status: "completed" });
    // The sweep asks the store for the owners being erased on every run: a store without marks has none.
    expect((await api.sweep()).error).toBeNull();
    expect(await api.usage("u1")).toEqual({
      data: { reservedBytes: 0, activeBytes: 0, files: 0, erasure: null },
      error: null,
    });
    // Deleted now; its object's own clean-up waits for the upload URL to run out, as with any store.
    expect((await api.deleteFile(ticket.id)).data).toMatchObject({ id: ticket.id, deleted: true });
    expect(fixture.logger.errors).toEqual([]);
  });

  it.each([
    { call: "api.files", method: "list", run: (api: Api) => api.files({ owner: "u1" }) },
    { call: "api.revokeUploads", method: "revoke", run: (api: Api) => api.revokeUploads("u1") },
    { call: "api.eraseOwner", method: "markErasure", run: (api: Api) => api.eraseOwner("u1") },
  ])("$call fails, and the log names the $method method the store lacks", async ({ call, method, run }) => {
    const fixture = serverFixture({ owned }, { store: defineMinimalStore(lifecycleOnly()) });
    expect((await run(fixture.cloudrop.api)).data).toBeNull();
    expect(fixture.logger.errors.map(({ error }) => error)).toEqual([
      expect.objectContaining({
        code: "INVALID_CONFIG",
        message: expect.stringMatching(new RegExp(`no ${method} method.*${call.replace(".", "\\.")}`)),
      }),
    ]);
  });

  it("keeps a method the store has of its own", async () => {
    const usage = { reservedBytes: 1, activeBytes: 2, files: 3, erasure: null };
    const fixture = serverFixture(
      { owned },
      { store: defineMinimalStore({ ...lifecycleOnly(), usage: async () => usage }) },
    );
    expect((await fixture.cloudrop.api.usage("u1")).data).toEqual(usage);
  });
});
