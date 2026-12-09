// The methods of one `/complete-batch` (getMany, claimBatch, completeBatch) and the retry deadline of a failed
// completion (retryUntil, and the overdue rows stale answers for it).

import { expect, it } from "vitest";
import type { ClaimOutcome } from "../../server/store.ts";
import { at, EXPIRES, LEASE, MINUTE, newFile, pendingRow, provided, type StoreSuite, usageRow } from "./suite.ts";

const kinds = (outcomes: readonly ClaimOutcome[]) => outcomes.map((outcome) => outcome.kind);

export function batchCases(suite: StoreSuite): void {
  const { skipWithout, rawFile, seed, advance } = suite;

  it("getMany answers the rows that exist and leaves out an id without one", async () => {
    const { store, batch } = suite;
    await seed("u-1", [newFile("f-1", 1), newFile("f-2", 2), newFile("f-3", 3)]);
    await advance("f-2", "completed", at(MINUTE));
    const found = await batch.getMany(["f-3", "missing", "f-2"]);
    expect(found.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([
      await store.get("f-2"),
      await store.get("f-3"),
    ]);
  });

  it("claimBatch judges each row as claim does and answers in the order of the ids", async () => {
    const { store, batch } = suite;
    const names = ["f-pending", "f-live", "f-lapsed", "f-completed", "f-aborted"];
    await seed(
      "u-1",
      names.map((id) => newFile(id, 1)),
    );
    // Claimed one lease before the batch: still live at exactly one lease, over one millisecond later.
    await store.claim("f-live", "claim-old", at(MINUTE), LEASE);
    await store.claim("f-lapsed", "claim-old", at(MINUTE - 1), LEASE);
    await advance("f-completed", "completed", at(0));
    await advance("f-aborted", "aborted", at(0));
    const ids = ["f-live", "missing", "f-pending", "f-completed", "f-lapsed", "f-aborted"];
    expect(await batch.claimBatch(ids, "claim-a", at(MINUTE + LEASE), LEASE)).toEqual([
      { kind: "busy" },
      { kind: "missing" },
      { kind: "claimed" },
      { kind: "completed", record: await store.get("f-completed") },
      { kind: "claimed" },
      { kind: "ended", record: await store.get("f-aborted") },
    ]);
    const taken = { status: "completing", claim: "claim-a", claimedAt: at(MINUTE + LEASE) } as const;
    expect(await rawFile("f-pending")).toEqual(
      pendingRow(newFile("f-pending", 1), "u-1", { ...taken, updatedAt: at(MINUTE + LEASE) }),
    );
    expect(await rawFile("f-lapsed")).toMatchObject(taken);
    expect(await rawFile("f-live")).toMatchObject({ claim: "claim-old", claimedAt: at(MINUTE) });
    expect(await rawFile("f-completed")).toMatchObject({ status: "completed", claim: "claim-f-completed" });
  });

  it("two claimBatch calls over the same rows in opposite orders both answer, and each row goes to exactly one", async (ctx) => {
    const { batch, raw } = suite;
    skipWithout(ctx, "concurrency");
    // 100 rows, the most one call takes: two statements that locked them in opposite orders would meet in the middle.
    const ids = Array.from({ length: 100 }, (_, index) => `f-${String(index).padStart(3, "0")}`);
    await seed(
      "u-1",
      ids.map((id) => newFile(id, 1)),
    );
    const [forward, backward] = await Promise.all([
      batch.claimBatch(ids, "claim-a", at(MINUTE), LEASE),
      batch.claimBatch(ids.toReversed(), "claim-b", at(MINUTE), LEASE),
    ]);
    const winners = ids.map((id, index) => ({
      id,
      a: forward[index]?.kind,
      b: backward[ids.length - 1 - index]?.kind,
    }));
    const split = winners.filter(({ a, b }) => [a, b].toSorted().join() !== "busy,claimed");
    expect(split).toEqual([]);
    const rows = await raw.files();
    expect(rows.map((row) => row.claim)).toEqual(winners.map(({ a }) => (a === "claimed" ? "claim-a" : "claim-b")));
  });

  it("claimBatch answers busy at once for rows a completion holds in its transaction, and takes the others", async (ctx) => {
    const { store, batch } = suite;
    skipWithout(ctx, "transaction");
    const transaction = provided(store.transaction, "transaction").bind(store);
    await seed("u-1", [newFile("f-1", 1), newFile("f-2", 1), newFile("f-3", 1)]);
    // The second batch runs while the first one's transaction is open: were it to wait for f-1 or f-2, the
    // transaction, which waits for its answer, would never end.
    const beside = await transaction(async (_tx, inner) => {
      const held = await provided(inner.claimBatch, "claimBatch")(["f-1", "f-2"], "claim-a", at(MINUTE), LEASE);
      expect(kinds(held)).toEqual(["claimed", "claimed"]);
      return batch.claimBatch(["f-2", "f-3", "f-1"], "claim-b", at(MINUTE), LEASE);
    });
    expect(kinds(beside)).toEqual(["busy", "claimed", "busy"]);
    expect((await batch.getMany(["f-1", "f-2", "f-3"])).map(({ status }) => status)).toEqual([
      "completing",
      "completing",
      "completing",
    ]);
    expect([(await rawFile("f-1"))?.claim, (await rawFile("f-3"))?.claim]).toEqual(["claim-a", "claim-b"]);
  });

  it("completeBatch completes the rows its claim holds, counts each owner once, and leaves every other row", async () => {
    const { store, batch, raw } = suite;
    await seed("u-1", [newFile("f-1", 100), newFile("f-2", 30), newFile("f-3", 5)]);
    await seed("u-2", [newFile("g-1", 7)]);
    await seed(null, [newFile("a-1", 9)]);
    await batch.claimBatch(["f-1", "f-2", "g-1", "a-1"], "claim-a", at(MINUTE), LEASE);
    await store.claim("f-3", "claim-b", at(MINUTE), LEASE);
    const items = [
      { id: "f-1", result: '{"photoId":7}' },
      { id: "f-3", result: "{}" },
      { id: "missing", result: null },
      { id: "g-1", result: null },
      { id: "a-1", result: null },
      { id: "f-2", result: '{"photoId":8}' },
    ];
    const done = await batch.completeBatch(items, "claim-a", at(2 * MINUTE));
    expect(done).toEqual([
      { changed: true, record: await store.get("f-1") },
      { changed: false, record: await store.get("f-3") },
      { changed: false, record: null },
      { changed: true, record: await store.get("g-1") },
      { changed: true, record: await store.get("a-1") },
      { changed: true, record: await store.get("f-2") },
    ]);
    expect(await rawFile("f-1")).toEqual(
      pendingRow(newFile("f-1", 100), "u-1", {
        status: "completed",
        claim: "claim-a",
        claimedAt: at(MINUTE),
        result: '{"photoId":7}',
        completedAt: at(2 * MINUTE),
        updatedAt: at(2 * MINUTE),
      }),
    );
    expect(await rawFile("f-2")).toMatchObject({ status: "completed", result: '{"photoId":8}' });
    expect(await rawFile("g-1")).toMatchObject({ status: "completed", result: null });
    expect(await rawFile("f-3")).toMatchObject({ status: "completing", claim: "claim-b", result: null });
    const counted = [
      usageRow("u-1", { reservedBytes: 5, activeBytes: 130, files: 2, updatedAt: at(2 * MINUTE) }),
      usageRow("u-2", { reservedBytes: 0, activeBytes: 7, files: 1, updatedAt: at(2 * MINUTE) }),
    ];
    expect(await raw.usage()).toEqual(counted);
    // A repeat is a replay: the completed rows as they are, and nothing counted twice.
    const again = await batch.completeBatch(items, "claim-a", at(3 * MINUTE));
    expect(again).toEqual(done.map(({ record }) => ({ changed: false, record })));
    expect(await raw.usage()).toEqual(counted);
  });

  it("retryUntil sets the deadline of a pending or completing row once: the first failure decides", async () => {
    const { batch } = suite;
    await seed("u-1", [newFile("f-1", 1), newFile("f-2", 1), newFile("f-3", 1)]);
    await advance("f-2", "completing", at(0));
    await advance("f-3", "completed", at(0));
    expect(await batch.retryUntil("f-1", at(5 * MINUTE), at(MINUTE))).toBe(true);
    expect(await batch.retryUntil("f-1", at(60 * MINUTE), at(2 * MINUTE))).toBe(false);
    expect(await rawFile("f-1")).toEqual(
      pendingRow(newFile("f-1", 1), "u-1", { confirmRetryUntil: at(5 * MINUTE), updatedAt: at(MINUTE) }),
    );
    expect((await batch.getMany(["f-1"]))[0]?.confirmRetryUntil).toEqual(at(5 * MINUTE));
    expect(await batch.retryUntil("f-2", at(5 * MINUTE), at(MINUTE))).toBe(true);
    expect(await batch.retryUntil("f-3", at(5 * MINUTE), at(MINUTE))).toBe(false);
    expect(await batch.retryUntil("missing", at(5 * MINUTE), at(MINUTE))).toBe(false);
    expect((await rawFile("f-3"))?.confirmRetryUntil).toBeNull();
  });

  it("stale answers a pending row past its retry deadline while its token lives, once, in the page's order", async () => {
    const { store, batch } = suite;
    const before = at(10 * MINUTE);
    const overdue = new Date(before.getTime() - 1);
    // Tokens that live on: only the retry deadline makes these rows work for the sweep.
    await seed("u-1", [newFile("o-2", 1), newFile("o-1", 1), newFile("n-at", 1), newFile("n-claimed", 1)], EXPIRES);
    await seed("u-1", [newFile("o-0", 1)], at(20 * MINUTE));
    // Past its token too: one row of the page, not two.
    await seed("u-1", [newFile("e-both", 1)], at(MINUTE));
    await seed("u-1", [newFile("e-token", 1)], at(2 * MINUTE));
    for (const id of ["o-2", "o-1", "o-0", "e-both", "n-claimed"]) await batch.retryUntil(id, overdue, at(0));
    // A deadline exactly at the cut-off is not before it; a claimed row is the completing range's, by its token.
    await batch.retryUntil("n-at", before, at(0));
    await advance("n-claimed", "completing", at(0));
    const pages: string[][] = [];
    let cursor: string | null = null;
    do {
      const page = await store.stale({ kind: "expire", before, claimedBefore: before, limit: 2, cursor });
      pages.push(page.records.map((record) => record.id));
      cursor = page.cursor;
    } while (cursor !== null);
    // By token deadline, then id: the two past their tokens, then o-0 (20 minutes), then the two of a day.
    expect(pages).toEqual([["e-both", "e-token"], ["o-0", "o-1"], ["o-2"]]);
  });
}
