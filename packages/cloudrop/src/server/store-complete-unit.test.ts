// Contract: M14-S6 batch completion unit edge cases — all-refused tx rollback, atomic in-tx refusal without post-commit
// claim, unit.lost rollback preserving refused objects, mixed owned/unowned refusal, and single-unit callback-less batch.
// Oracle: store rows, app rows, bucket objects, and store call counts.

import { describe, expect, it } from "vitest";
import { withRoute } from "../adapters/transactional.ts";
import { CloudropError } from "../errors.ts";
import type { SingleTicket } from "../protocol/types.ts";
import { completeBatch } from "../testing/complete-fixture.ts";
import { memoryStore } from "../testing/memory-store.ts";
import { hello, recordCalls, type StoreFixture, storeFixture } from "../testing/store-fixture.ts";
import { allowAnyone, route } from "./route.ts";

const policy = { accept: "text/plain", maxSize: "1MB", maxFiles: 10, authorize: allowAnyone } as const;

async function uploaded(fixture: StoreFixture, names: readonly string[]): Promise<SingleTicket[]> {
  const response = await fixture.post("upload", {
    route: "files",
    files: names.map((name) => ({ name, size: 5, type: "text/plain" })),
  });
  const tickets = ((await response.json()) as { files: SingleTicket[] }).files;
  for (const ticket of tickets) await fixture.send(ticket.put, hello);
  return tickets;
}

describe("POST /complete-batch: transactional unit invariants", () => {
  it("rolls back tx writes when onCompleteBatch refuses every file in the batch", async () => {
    const store = memoryStore();
    const files = withRoute(store).route(policy, {
      owner: () => "u1",
      onCompleteBatch: ({ tx, items }) => {
        tx.write("should-rollback");
        return items.map(() => ({ ok: false as const, error: new CloudropError("QUOTA_EXCEEDED", "Album full.") }));
      },
    });
    const fixture = storeFixture({ files }, { store });
    const tickets = await uploaded(fixture, ["a", "b"]);
    const answer = await completeBatch(
      fixture,
      tickets.map((ticket) => ticket.token),
    );

    expect({
      codes: answer.results?.map((item) => (item.kind === "failed" ? item.error.code : "ok")),
      appRows: store.appRows(),
      rows: await Promise.all(tickets.map(async (ticket) => (await store.get(ticket.id))?.status)),
      stored: tickets.map((ticket) => fixture.fake.object(ticket.key) !== undefined),
    }).toEqual({
      codes: ["QUOTA_EXCEEDED", "QUOTA_EXCEEDED"],
      appRows: [],
      rows: ["rejected", "rejected"],
      stored: [false, false],
    });
  });

  it("ends refused rows inside the committing tx without post-commit release or re-claim", async () => {
    const store = memoryStore();
    const files = withRoute(store).route(policy, {
      owner: () => "u1",
      onCompleteBatch: ({ items }) => [
        { ok: true as const, data: items[0]?.file.id },
        { ok: false as const, error: new CloudropError("QUOTA_EXCEEDED", "Album full.") },
      ],
    });
    const recorded = recordCalls(store);
    const fixture = storeFixture({ files }, { store: recorded.store });
    const tickets = await uploaded(fixture, ["a", "b"]);
    const answer = await completeBatch(
      fixture,
      tickets.map((ticket) => ticket.token),
    );

    expect({
      kinds: answer.results?.map((item) => item.kind),
      postCommitClaims: recorded.calls.filter((call) => call === "claim").length,
      rows: await Promise.all(tickets.map(async (ticket) => (await store.get(ticket.id))?.status)),
      stored: tickets.map((ticket) => fixture.fake.object(ticket.key) !== undefined),
    }).toEqual({
      kinds: ["completed", "failed"],
      postCommitClaims: 0,
      rows: ["completed", "rejected"],
      stored: [true, false],
    });
  });

  it("keeps refused siblings' bucket objects when a lost claim rolls back the batch transaction", async () => {
    const store = memoryStore();
    const files = withRoute(store).route(policy, {
      owner: () => "u1",
      onCompleteBatch: () => [
        { ok: true as const, data: "ok" },
        { ok: false as const, error: new CloudropError("QUOTA_EXCEEDED", "Album full.") },
      ],
    });
    const losing = {
      ...store,
      transaction: <T>(run: Parameters<typeof store.transaction>[0]) =>
        store.transaction((tx, scoped) =>
          run(tx, {
            ...scoped,
            completeBatch: async (items) => items.map(() => ({ changed: false as const, record: null })),
          }),
        ) as Promise<T>,
    };
    const fixture = storeFixture({ files }, { store: losing });
    const tickets = await uploaded(fixture, ["a", "b"]);
    const answer = await completeBatch(
      fixture,
      tickets.map((ticket) => ticket.token),
    );

    expect({
      codes: answer.results?.map((item) => (item.kind === "failed" ? item.error.code : "ok")),
      rows: await Promise.all(tickets.map(async (ticket) => (await store.get(ticket.id))?.status)),
      stored: tickets.map((ticket) => fixture.fake.object(ticket.key) !== undefined),
    }).toEqual({
      codes: ["SERVER_ERROR", "SERVER_ERROR"],
      rows: ["pending", "pending"],
      stored: [true, true],
    });
  });

  it("refuses a batch mixing owned and unowned rows, and completes callback-less routes in one batch unit", async () => {
    let batchClaims = 0;
    const store = memoryStore();
    const recorded = recordCalls({
      ...store,
      transaction: <T>(run: Parameters<typeof store.transaction>[0]) =>
        store.transaction((tx, scoped) =>
          run(tx, {
            ...scoped,
            claimBatch: async (...args) => {
              batchClaims++;
              return scoped.claimBatch?.(...args) ?? [];
            },
          }),
        ) as Promise<T>,
    });
    let nextOwner: string | null = "u1";
    const files = route(policy, { owner: () => nextOwner });
    const fixture = storeFixture({ files }, { store: recorded.store });
    const [ownedA, ownedB] = await uploaded(fixture, ["a", "b"]);
    nextOwner = null;
    const [unowned] = await uploaded(fixture, ["c"]);

    const mixed = await completeBatch(fixture, [ownedA?.token as string, unowned?.token as string]);
    const same = await completeBatch(fixture, [ownedA?.token as string, ownedB?.token as string]);

    expect({
      mixed: [mixed.status, mixed.error?.code],
      same: same.results?.map((item) => item.kind),
      transactions: recorded.calls.filter((call) => call === "transaction").length,
      batchClaims,
    }).toEqual({
      mixed: [400, "INVALID_INPUT"],
      same: ["completed", "completed"],
      transactions: 1,
      batchClaims: 1,
    });
  });
});
