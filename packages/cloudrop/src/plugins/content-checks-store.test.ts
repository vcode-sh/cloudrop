import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudropPlugin } from "../server/plugins.ts";
import { route } from "../server/route.ts";
import { complete } from "../testing/complete-fixture.ts";
import { HTML, PNG } from "../testing/file-samples.ts";
import { memoryStore } from "../testing/memory-store.ts";
import { leaseStore, NOW, storeFixture } from "../testing/store-fixture.ts";
import { contentChecks } from "./content-checks.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const PAGE = { name: "photo.png", size: HTML.length, type: "image/png" };

it.for([
  { name: "a single PUT under a lease", store: () => leaseStore() },
  { name: "a single PUT in a transaction", store: () => memoryStore() },
])("ends a refused file rejected with nothing left behind: $name", async ({ store }) => {
  const reasons: string[] = [];
  let completions = 0;
  const witness: CloudropPlugin = { id: "witness", server: { onAbort: ({ reason }) => void reasons.push(reason) } };
  const fixture = storeFixture(
    {
      owned: route(
        { accept: "image/*", maxSize: "1MB", authorize: () => ({ userId: "u1" }) },
        { owner: ({ userId }) => userId, onComplete: () => void completions++ },
      ),
    },
    { store: store(), quota: () => 1000, plugins: [witness, contentChecks()] },
  );
  const ticket = await fixture.single("owned", PAGE);
  expect((await fixture.send(ticket.put, HTML)).status).toBe(200);
  expect(await fixture.store.usage("u1")).toEqual({
    reservedBytes: HTML.length,
    activeBytes: 0,
    files: 0,
    erasure: null,
  });

  expect((await complete(fixture, ticket.token)).body.error?.code).toBe("FILE_TYPE_NOT_ALLOWED");
  const [row] = await fixture.store.raw.files();
  expect([row?.status, row?.completedAt, fixture.fake.keys(), fixture.fake.pendingUploads()]).toEqual([
    "rejected",
    null,
    [],
    0,
  ]);
  expect(await fixture.store.usage("u1")).toEqual({ reservedBytes: 0, activeBytes: 0, files: 0, erasure: null });
  // The row decided: a retry finds the upload ended, and no hook runs again.
  expect((await complete(fixture, ticket.token)).body.error?.code).toBe("UPLOAD_EXPIRED");
  expect([reasons, completions]).toEqual([["rejected"], 0]);
});

// The refusal comes before the replacement: a refused file replaces nothing, so no onDelete runs and the file it would
// have replaced stays the owner's.
it("a refused file on a replacing route keeps the file it would replace", async () => {
  const reasons: string[] = [];
  const deleted: string[] = [];
  const witness: CloudropPlugin = { id: "witness", server: { onAbort: ({ reason }) => void reasons.push(reason) } };
  const fixture = storeFixture(
    {
      avatar: route(
        { accept: "image/*", maxSize: "1MB", replace: true, authorize: () => ({ userId: "u1" }) },
        { owner: ({ userId }) => userId, onDelete: ({ file }) => void deleted.push(file.id) },
      ),
    },
    { store: leaseStore(), plugins: [witness, contentChecks()] },
  );
  const previous = await fixture.single("avatar", { name: "a.png", size: PNG.length, type: "image/png" });
  await fixture.send(previous.put, PNG);
  expect((await complete(fixture, previous.token)).status).toBe(200);
  const page = await fixture.single("avatar", PAGE);
  await fixture.send(page.put, HTML);

  expect((await complete(fixture, page.token)).body.error?.code).toBe("FILE_TYPE_NOT_ALLOWED");
  const status = async (id: string) => (await fixture.cloudrop.api.file(id)).data?.status;
  expect([await status(previous.id), await status(page.id), fixture.fake.keys()]).toEqual([
    "completed",
    "rejected",
    [previous.key],
  ]);
  expect(await fixture.store.usage("u1")).toEqual({
    reservedBytes: 0,
    activeBytes: PNG.length,
    files: 1,
    erasure: null,
  });
  expect([deleted, reasons]).toEqual([[], ["rejected"]]);
});
