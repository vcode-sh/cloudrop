// transaction, and the options of SQL stores: custom table names, the schema check's message, and a store that keeps
// no usage table.

import { expect, it } from "vitest";
import { at, EXPIRES, LEASE, MINUTE, newFile, pendingRow, provided, type StoreSuite, usageRow } from "./suite.ts";

export function transactionCases(suite: StoreSuite): void {
  const { skipWithout, rawFile, seed } = suite;
  const file = newFile("f-1", 100);

  it("transaction commits the claim and completion made through its store", async (ctx) => {
    const { store, raw } = suite;
    skipWithout(ctx, "transaction");
    const transaction = provided(store.transaction, "transaction").bind(store);
    await seed("u-1", [file]);
    const answer = await transaction(async (_tx, inner) => {
      expect(await inner.claim("f-1", "claim-a", at(MINUTE), LEASE)).toEqual({ kind: "claimed" });
      return (await inner.complete("f-1", "claim-a", '{"ok":true}', at(MINUTE))).changed;
    });
    expect(answer).toBe(true);
    expect(await rawFile("f-1")).toMatchObject({ status: "completed", result: '{"ok":true}' });
    expect(await raw.usage()).toEqual([usageRow("u-1", { activeBytes: 100, files: 1, updatedAt: at(MINUTE) })]);
  });

  it("transaction rolls back every write made through its store on a throw, and rethrows it", async (ctx) => {
    const { store, raw } = suite;
    skipWithout(ctx, "transaction");
    const transaction = provided(store.transaction, "transaction").bind(store);
    await seed("u-1", [file]);
    const thrown = new Error("onComplete failed");
    const failing = transaction(async (_tx, inner) => {
      await inner.claim("f-1", "claim-a", at(MINUTE), LEASE);
      await inner.complete("f-1", "claim-a", "{}", at(MINUTE));
      throw thrown;
    });
    await expect(failing).rejects.toBe(thrown);
    expect(await raw.files()).toEqual([pendingRow(file, "u-1")]);
    expect(await raw.usage()).toEqual([usageRow("u-1", { reservedBytes: 100 })]);
  });

  it("a rolled-back transaction keeps what other calls wrote meanwhile", async (ctx) => {
    const { store, raw } = suite;
    skipWithout(ctx, "transaction");
    const transaction = provided(store.transaction, "transaction").bind(store);
    await seed("u-1", [file]);
    const failing = transaction(async (_tx, inner) => {
      await inner.claim("f-1", "claim-a", at(MINUTE), LEASE);
      await store.reserve(
        { owner: "u-2", limit: null, expiresAt: EXPIRES, requestKey: null, files: [newFile("f-2", 7)] },
        at(MINUTE),
      );
      throw new Error("onComplete failed");
    });
    await expect(failing).rejects.toThrow("onComplete failed");
    expect((await raw.files()).map(({ id, status }) => ({ id, status }))).toEqual([
      { id: "f-1", status: "pending" },
      { id: "f-2", status: "pending" },
    ]);
    expect(await store.usage("u-2")).toEqual({ reservedBytes: 7, activeBytes: 0, files: 0, erasure: null });
  });

  it("a store built with custom table names writes those tables and no others", async (ctx) => {
    const { raw, target } = suite;
    skipWithout(ctx, "tables");
    const renamed = provided(target.tables, "tables").renamed;
    expect(
      await renamed.store.reserve(
        { owner: "u-1", limit: null, expiresAt: EXPIRES, requestKey: null, files: [file] },
        at(0),
      ),
    ).toEqual(["reserved"]);
    expect(await renamed.raw.files()).toEqual([pendingRow(file, "u-1")]);
    expect(await renamed.raw.usage()).toEqual([usageRow("u-1", { reservedBytes: 100 })]);
    expect({ files: await raw.files(), usage: await raw.usage() }).toEqual({ files: [], usage: [] });
  });

  it("a store with usageTracking external runs a file's whole life, and a batch, on the files table alone", async (ctx) => {
    const { target } = suite;
    skipWithout(ctx, "tables");
    // No usage table exists beside this files table: a statement that names one fails the call.
    const { store, raw } = provided(target.tables, "tables").untracked;
    const names = ["f-1", "f-2", "f-3", "f-4"];
    const files = names.map((id, index) => newFile(id, 10 + index));
    const reserve = (limit: number | null, accepted = files) =>
      store.reserve({ owner: "u-1", limit, expiresAt: EXPIRES, requestKey: null, files: accepted }, at(0));
    expect(await reserve(null)).toEqual(["reserved", "reserved", "reserved", "reserved"]);
    expect(await store.claim("f-1", "claim-a", at(MINUTE), LEASE)).toEqual({ kind: "claimed" });
    expect((await store.complete("f-1", "claim-a", null, at(MINUTE), { replace: true })).changed).toBe(true);
    expect((await store.end("f-1", "completed", "deleted", at(2 * MINUTE))).changed).toBe(true);
    const claimed = await provided(store.claimBatch, "claimBatch")(["f-2", "f-3"], "claim-b", at(MINUTE), LEASE);
    expect(claimed).toEqual([{ kind: "claimed" }, { kind: "claimed" }]);
    const items = [{ id: "f-2", result: null }];
    expect((await provided(store.completeBatch, "completeBatch")(items, "claim-b", at(MINUTE)))[0]?.changed).toBe(true);
    expect(await store.revoke("u-1", at(2 * MINUTE))).toBe(1);
    expect((await raw.files()).map(({ id, status }) => ({ id, status }))).toEqual([
      { id: "f-1", status: "deleted" },
      { id: "f-2", status: "completed" },
      { id: "f-3", status: "completing" },
      { id: "f-4", status: "aborted" },
    ]);
    // Counted from the rows on each call: f-3 (12 bytes) is held, f-2 (11 bytes) is the one completed file.
    expect(await store.usage("u-1")).toEqual({ reservedBytes: 12, activeBytes: 11, files: 1, erasure: null });
    // A limit needs the counters this store does not keep: refused, and nothing written.
    await expect(reserve(1000, [newFile("f-5", 1)])).rejects.toMatchObject({ code: "INVALID_CONFIG" });
    expect(await raw.files()).toHaveLength(4);
  });

  it("a files table missing a column fails with INVALID_CONFIG naming the table and the column", async (ctx) => {
    const { target } = suite;
    skipWithout(ctx, "tables");
    const { store, table, column } = provided(target.tables, "tables").missingColumn;
    await expect(store.get("f-1")).rejects.toMatchObject({
      code: "INVALID_CONFIG",
      message: expect.stringMatching(new RegExp(`${table}.*${column}|${column}.*${table}`)),
    });
  });

  it("tables that were never created fail with INVALID_CONFIG naming the files table, on every call", async (ctx) => {
    const { target } = suite;
    skipWithout(ctx, "tables");
    const { store, table } = provided(target.tables, "tables").missingTable;
    const missing = {
      code: "INVALID_CONFIG",
      message: expect.stringMatching(
        new RegExp(`^The table (?:"\\w+"\\.)?"${table}" does not exist\\. Create the store's tables`),
      ),
    };
    await expect(store.get("f-1")).rejects.toMatchObject(missing);
    // A failed check is not remembered as passed: the next call checks again.
    await expect(store.usage("u-1")).rejects.toMatchObject(missing);
  });
}
