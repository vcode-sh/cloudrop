// Contract: M14-S5. `onComplete` refuses a file by returning a CloudropError, as `onDelete` does. One that is not
// retryable ends the upload: what the callback wrote through `tx` rolls back, the row ends rejected, the object is
// deleted and the plugins are told. A retryable one keeps the object and the row for the client's retry.
// Oracle: the answer, the bucket, the store's row and usage, the app's rows and what onAbort heard.

import { describe, expect, it } from "vitest";
import { withRoute } from "../adapters/transactional.ts";
import { CloudropError } from "../errors.ts";
import { type MemoryStore, memoryStore } from "../testing/memory-store.ts";
import { serverFixture } from "../testing/server-fixture.ts";
import { hello, leaseStore, storeFixture, TEXT } from "../testing/store-fixture.ts";
import type { CloudropPlugin } from "./plugins.ts";
import { rateLimited, route } from "./route.ts";

const MODES = ["stateless", "lease", "transaction"] as const;
const policy = { accept: "*/*", maxSize: "1MB", authorize: () => ({ userId: "u1" }) } as const;
const owner = ({ userId }: { userId: string }) => userId;

/** One uploaded file on a server whose onComplete answers `answers` in turn, in each of the three completion paths. */
async function uploaded(mode: (typeof MODES)[number], answers: unknown[]) {
  const aborted: string[] = [];
  const witness: CloudropPlugin = { id: "witness", server: { onAbort: ({ reason }) => void aborted.push(reason) } };
  const next = () => answers.shift();
  const store: MemoryStore | null = mode === "stateless" ? null : memoryStore();
  const files =
    mode === "transaction" && store
      ? withRoute(store).route(policy, {
          owner,
          onComplete: ({ tx }) => {
            tx.write("app row");
            return next();
          },
        })
      : route(policy, mode === "stateless" ? { onComplete: next } : { owner, onComplete: next });
  const fixture = store
    ? storeFixture({ files }, { store: mode === "lease" ? leaseStore(store) : store, plugins: [witness] })
    : serverFixture({ files }, { plugins: [witness] });
  const ticket = await fixture.single("files", TEXT);
  await fixture.send(ticket.put, hello);
  const complete = async () => {
    const response = await fixture.post("complete", { token: ticket.token });
    const [row] = (await store?.raw.files()) ?? [];
    return {
      status: response.status,
      retryAfter: response.headers.get("retry-after"),
      body: await response.json(),
      stored: fixture.fake.keys().length,
      aborted: [...aborted],
      row: row ? [row.status, row.claim === null] : null,
      reserved: store ? (await store.usage("u1")).reservedBytes : null,
      appRows: store?.appRows() ?? [],
    };
  };
  return { complete };
}

describe.for(MODES)("POST /complete: onComplete refuses the file (%s)", (mode) => {
  it("ends the upload for a refusal that is not retryable: nothing it wrote stays", async () => {
    const full = new CloudropError("QUOTA_EXCEEDED", "This album was filled by another upload.", {
      details: { reason: "album_full", scope: "container" },
    });
    const { complete } = await uploaded(mode, [full]);
    expect(await complete()).toEqual({
      status: 403,
      retryAfter: null,
      body: {
        error: {
          code: "QUOTA_EXCEEDED",
          message: "This album was filled by another upload.",
          retryable: false,
          details: { reason: "album_full", scope: "container" },
        },
      },
      stored: 0,
      aborted: ["rejected"],
      row: mode === "stateless" ? null : ["rejected", false],
      reserved: mode === "stateless" ? null : 0,
      appRows: [],
    });
  });

  it("keeps the object and the upload for a retryable refusal, answers its wait, and completes on the retry", async () => {
    const { complete } = await uploaded(mode, [rateLimited(5), { saved: true }]);
    expect(await complete()).toEqual({
      status: 429,
      retryAfter: "5",
      body: {
        error: expect.objectContaining({ code: "RATE_LIMITED", retryable: true }),
      },
      stored: 1,
      aborted: [],
      row: mode === "stateless" ? null : ["pending", true],
      reserved: mode === "stateless" ? null : 5,
      appRows: [],
    });
    const retried = await complete();
    expect([retried.status, retried.body.data, retried.appRows]).toEqual([
      200,
      { saved: true },
      mode === "transaction" ? ["app row"] : [],
    ]);
  });
});

describe("POST /complete: a refusal /complete cannot send", () => {
  it("answers the generic failure, keeps the object and logs the codes onComplete may return", async () => {
    const { complete } = await uploaded("lease", [new CloudropError("NOT_FOUND", "No such album.")]);
    const answer = await complete();
    expect([answer.status, answer.body.error.code, answer.stored, answer.row]).toEqual([
      500,
      "SERVER_ERROR",
      1,
      ["pending", true],
    ]);
  });
});

// Between the rollback and the claim that ends the refused file's row, another request may take the row: its outcome
// stands, so this request deletes nothing and answers what the row then says.
describe("POST /complete: another request takes the row before a refusal ends it", () => {
  it.for([
    { name: "still holds it", finishes: false, expected: [500, "SERVER_ERROR", true, undefined, "completing"] },
    { name: "has completed it", finishes: true, expected: [200, undefined, undefined, { saved: true }, "completed"] },
  ])("keeps the object when that request $name", async ({ finishes, expected }) => {
    const base = memoryStore();
    const aborted: string[] = [];
    const witness: CloudropPlugin = { id: "witness", server: { onAbort: ({ reason }) => void aborted.push(reason) } };
    const store: MemoryStore = {
      ...base,
      // In transaction mode only the refusal claims outside the transaction, and the other request gets there first.
      claim: async (id, claim, now, leaseMs) => {
        await base.claim(id, "another request", now, leaseMs);
        if (finishes) await base.complete(id, "another request", '{"saved":true}', now);
        return base.claim(id, claim, now, leaseMs);
      },
    };
    const files = withRoute(store).route(policy, {
      owner,
      onComplete: () => new CloudropError("QUOTA_EXCEEDED", "This album is full."),
    });
    const fixture = storeFixture({ files }, { store, plugins: [witness] });
    const ticket = await fixture.single("files", TEXT);
    await fixture.send(ticket.put, hello);
    const response = await fixture.post("complete", { token: ticket.token });
    const body = (await response.json()) as { data?: unknown; error?: { code: string; retryable: boolean } };
    expect([
      [response.status, body.error?.code, body.error?.retryable, body.data, (await base.raw.files())[0]?.status],
      fixture.fake.keys(),
      aborted,
    ]).toEqual([expected, [ticket.key], []]);
  });

  it("releases its claim when end() fails during refusal so the row returns to pending instead of stranding", async () => {
    const store = memoryStore();
    const files = route(policy, { owner, onComplete: () => new CloudropError("FORBIDDEN", "Blocked.") });
    const fixture = storeFixture({ files }, { store });
    const ticket = await fixture.single("files", TEXT);
    await fixture.send(ticket.put, hello);
    store.injectFailure("end", 0);
    const response = await fixture.post("complete", { token: ticket.token });

    expect([response.status, (await store.get(ticket.id))?.status]).toEqual([500, "pending"]);
  });

  it("does not delete a newer completed upload under the same custom key when a delayed refusal cleans up", async () => {
    let refuseFirst = true;
    const files = route(policy, {
      owner,
      key: ({ file }) => `custom/${file.name}`,
      onComplete: () => {
        if (!refuseFirst) return { winner: true };
        refuseFirst = false;
        return new CloudropError("FORBIDDEN", "Refused.");
      },
    });
    const store = memoryStore();
    const fixture = storeFixture({ files }, { store });
    const first = await fixture.single("files", TEXT);
    await fixture.send(first.put, hello);
    const origEnd = store.end.bind(store);
    let raced = false;
    let secondKey = "";
    store.end = async (...args) => {
      const result = await origEnd(...args);
      if (!raced && args[2] === "rejected") {
        raced = true;
        await fixture.storage.delete(first.key);
        const second = await fixture.single("files", TEXT);
        secondKey = second.key;
        await fixture.send(second.put, hello);
        await fixture.post("complete", { token: second.token });
      }
      return result;
    };
    const refusedAnswer = await fixture.post("complete", { token: first.token });

    expect({
      refused: refusedAnswer.status,
      sameKey: secondKey === first.key,
      stillStored: fixture.fake.object(first.key) !== undefined,
    }).toEqual({ refused: 403, sameKey: true, stillStored: true });
  });
});
