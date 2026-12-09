// Contract: M14-S6 and M14-S7. `/complete-batch` answers each token what `/complete` would, in request order. On a
// route with `onCompleteBatch` the verified files complete together: one read of the rows, one transaction, the
// callback once. A file it refuses is rejected alone; a throw undoes the whole batch and keeps every object.
// Oracle: each result, the store's rows and usage, the app's rows, the bucket's keys and what the callbacks were shown.

import { describe, expect, it } from "vitest";
import { withRoute } from "../adapters/transactional.ts";
import { CloudropError } from "../errors.ts";
import { contentChecks } from "../plugins/content-checks.ts";
import type { CompleteBatchItemResult, SingleTicket } from "../protocol/types.ts";
import { complete, completeBatch } from "../testing/complete-fixture.ts";
import { HTML } from "../testing/file-samples.ts";
import { type MemoryStore, type MemoryTx, memoryStore } from "../testing/memory-store.ts";
import { gate, hello, leaseStore, recordCalls, type StoreFixture, storeFixture } from "../testing/store-fixture.ts";
import type { CloudropPlugin } from "./plugins.ts";
import { route } from "./route.ts";

const policy = { accept: "*/*", maxSize: "1MB", maxFiles: 20, authorize: () => ({ userId: "u1" }) } as const;
const owner = ({ userId }: { userId: string }) => userId;
const names = (count: number) => Array.from({ length: count }, (_, index) => `p${String(index + 1).padStart(2, "0")}`);
/** A file the server could not finish: kept, with its row, for the client's retry. */
const unfinished = expect.objectContaining({ code: "SERVER_ERROR", retryable: true });

/** Asks /upload for one ticket per name and uploads "hello" for each, but for those in `skip`. */
async function uploaded(fixture: StoreFixture, files: readonly string[], skip: readonly string[] = []) {
  const response = await fixture.post("upload", {
    route: "photos",
    files: files.map((name) => ({ name, size: 5, type: "text/plain" })),
  });
  const tickets = ((await response.json()) as { files: SingleTicket[] }).files;
  for (const [index, ticket] of tickets.entries()) {
    if (!skip.includes(files[index] as string)) await fixture.send(ticket.put, hello);
  }
  return tickets;
}

const tokensOf = (tickets: readonly SingleTicket[]) => tickets.map((ticket) => ticket.token);

/** What a result says, briefly: the file's name and data, or the error's code. */
const told = (results: CompleteBatchItemResult[] = []) =>
  results.map((result) => (result.kind === "completed" ? [result.file.name, result.data] : result.error.code));

/**
 * A transactional store and a "photos" route whose onCompleteBatch writes one app row per file it accepts and answers
 * `{ name }`, or what `decide` returns for a file: a CloudropError refuses it, a thrown one fails the batch.
 */
function batching(decide: (name: string, run: number) => CloudropError | undefined = () => undefined) {
  const store = memoryStore();
  const seen = { batches: [] as string[][], after: [] as string[][], tx: [] as MemoryTx[], aborted: [] as string[] };
  const photos = withRoute(store).route(policy, {
    owner,
    onCompleteBatch: ({ tx, items }) => {
      seen.batches.push(items.map((item) => item.file.name));
      seen.tx.push(tx);
      return items.map(({ file }) => {
        const error = decide(file.name, seen.batches.length);
        if (error) return { ok: false as const, error };
        tx.write(file.name);
        return { ok: true as const, data: { name: file.name } };
      });
    },
    afterCompleteBatch: ({ items }) => void seen.after.push(items.map((item) => `${item.file.name}=${item.data.name}`)),
  });
  const witness: CloudropPlugin = {
    id: "witness",
    server: { onAbort: ({ file }) => void seen.aborted.push(file.name) },
  };
  const recorded = recordCalls(store);
  const fixture = storeFixture({ photos }, { store: recorded.store, plugins: [witness, contentChecks()] });
  return { fixture, store, seen, calls: recorded.calls };
}

const statuses = async (store: MemoryStore) =>
  Object.fromEntries((await store.raw.files()).map((row) => [row.name, row.status]));

describe("POST /complete-batch with a store and onCompleteBatch", () => {
  it("completes ten files in one transaction beside a replay, a file not uploaded and one a check refuses", async () => {
    const { fixture, store, seen, calls } = batching();
    const ten = names(10);
    const tickets = await uploaded(fixture, [...ten, "old", "missing"], ["missing"]);
    // Sent as a picture, stored as a web page: contentChecks refuses it at verification.
    const page = await fixture.single("photos", { name: "page.png", size: HTML.length, type: "image/png" });
    await fixture.send(page.put, HTML);
    const tokens = tokensOf(tickets);
    await completeBatch(fixture, [tokens[10]]);
    calls.length = 0;
    const answer = await completeBatch(fixture, [tokens[10], ...tokens.slice(0, 10), tokens[11], page.token]);
    expect([answer.status, told(answer.results)]).toEqual([
      200,
      [["old", { name: "old" }], ...ten.map((name) => [name, { name }]), "NOT_UPLOADED", "FILE_TYPE_NOT_ALLOWED"],
    ]);
    // The replay ran nothing again; the ten new files reached the callback together, in request order.
    expect([seen.batches, seen.after]).toEqual([
      [["old"], ten],
      [["old=old"], ten.map((name) => `${name}=${name}`)],
    ]);
    expect(seen.tx[1]?.calls).toEqual(["claimBatch", "completeBatch"]);
    expect(calls.filter((call) => ["get", "getMany", "transaction"].includes(call))).toEqual([
      "getMany",
      "transaction",
    ]);
    expect([fixture.fake.keys().includes(page.key), seen.aborted, (await statuses(store))["page.png"]]).toEqual([
      false,
      ["page.png"],
      "rejected",
    ]);
  });

  it("answers a batch of files that are all completed from their rows, and opens no transaction for it", async () => {
    const { fixture, seen, calls } = batching();
    const tokens = tokensOf(await uploaded(fixture, ["a", "b"]));
    await completeBatch(fixture, tokens);
    calls.length = 0;
    const answer = await completeBatch(fixture, tokens);
    expect([told(answer.results), seen.batches, calls.filter((call) => call !== "getMany")]).toEqual([
      [
        ["a", { name: "a" }],
        ["b", { name: "b" }],
      ],
      [["a", "b"]],
      [],
    ]);
  });

  it("commits the files the callback accepts and rejects the two it refuses, deleting only their objects", async () => {
    const full = () =>
      new CloudropError("QUOTA_EXCEEDED", "This album is full.", { details: { reason: "album_quota_exceeded" } });
    const { fixture, store, seen } = batching((name) => (name > "p08" ? full() : undefined));
    const ten = names(10);
    const tickets = await uploaded(fixture, ten);
    const answer = await completeBatch(fixture, tokensOf(tickets));
    const refused = {
      kind: "failed",
      error: {
        code: "QUOTA_EXCEEDED",
        message: "This album is full.",
        retryable: false,
        details: { reason: "album_quota_exceeded" },
      },
    };
    expect(answer.results?.slice(8)).toEqual([refused, refused]);
    expect(told(answer.results?.slice(0, 8))).toEqual(ten.slice(0, 8).map((name) => [name, { name }]));
    expect({
      statuses: await statuses(store),
      appRows: store.appRows(),
      after: seen.after,
      aborted: seen.aborted,
      stored: fixture.fake.keys().toSorted(),
      usage: await store.usage("u1"),
    }).toEqual({
      statuses: Object.fromEntries(ten.map((name) => [name, name > "p08" ? "rejected" : "completed"])),
      appRows: ten.slice(0, 8),
      after: [ten.slice(0, 8).map((name) => `${name}=${name}`)],
      aborted: ["p09", "p10"],
      stored: tickets
        .slice(0, 8)
        .map((ticket) => ticket.key)
        .toSorted(),
      usage: { reservedBytes: 0, activeBytes: 40, files: 8, erasure: null },
    });
  });

  it("rolls the whole batch back when the callback throws, keeps every object, and completes on the retry", async () => {
    const { fixture, store, seen } = batching((name, run) => {
      // The first four files' app rows are written by then: the rollback takes them back.
      if (run === 1 && name === "p05") throw new Error("deadlock detected");
      return undefined;
    });
    const ten = names(10);
    const tickets = await uploaded(fixture, ten);
    const tokens = tokensOf(tickets);
    const answer = await completeBatch(fixture, tokens);
    expect(answer.results).toEqual(ten.map(() => ({ kind: "failed", error: unfinished })));
    expect({
      rows: (await store.raw.files()).map((row) => [row.status, row.claim]),
      appRows: store.appRows(),
      after: seen.after,
      stored: fixture.fake.keys().length,
    }).toEqual({ rows: ten.map(() => ["pending", null]), appRows: [], after: [], stored: 10 });
    expect(told((await completeBatch(fixture, tokens)).results)).toEqual(ten.map((name) => [name, { name }]));
    expect(store.appRows()).toEqual(ten);
  });

  it("answers a file refused, and leaves its object to the sweep, when the delete fails once its row is rejected", async () => {
    const { fixture, store, seen } = batching((name) =>
      name === "b" ? new CloudropError("FORBIDDEN", "This album is locked.") : undefined,
    );
    const tickets = await uploaded(fixture, ["a", "b"]);
    const { fetch } = fixture.fake;
    fixture.fake.fetch = (input, init) =>
      init?.method === "DELETE" ? Promise.reject(new TypeError("network down")) : fetch(input, init);
    const answer = await completeBatch(fixture, tokensOf(tickets));
    const refused = (await store.raw.files()).find((row) => row.name === "b");
    expect([
      told(answer.results),
      seen.aborted,
      [refused?.status, refused?.cleanedAt],
      fixture.fake.keys().length,
    ]).toEqual([[["a", { name: "a" }], "FORBIDDEN"], ["b"], ["rejected", null], 2]);
  });

  it("rolls the whole batch back when one file's result is over 16 KiB, and keeps every object", async () => {
    const store = memoryStore();
    const photos = withRoute(store).route(policy, {
      owner,
      onCompleteBatch: ({ tx, items }) =>
        items.map(({ file }) => {
          tx.write(file.name);
          return { ok: true as const, data: file.name === "b" ? "x".repeat(16 * 1024) : file.name };
        }),
    });
    const fixture = storeFixture({ photos }, { store });
    const tickets = await uploaded(fixture, ["a", "b", "c"]);
    const answer = await completeBatch(fixture, tokensOf(tickets));
    expect(answer.results).toEqual(Array(3).fill({ kind: "failed", error: unfinished }));
    expect([await statuses(store), store.appRows(), fixture.fake.keys().length]).toEqual([
      { a: "pending", b: "pending", c: "pending" },
      [],
      3,
    ]);
  });

  it("runs a single /complete as a batch of one on a route without onComplete, a refusal included", async () => {
    const { fixture, store, seen } = batching((name) =>
      name === "no" ? new CloudropError("FORBIDDEN", "This album is locked.") : undefined,
    );
    const [yes, no] = await uploaded(fixture, ["yes", "no"]);
    const kept = await complete(fixture, yes?.token ?? "");
    const refused = await complete(fixture, no?.token ?? "");
    expect([kept.body.data, refused.status, refused.body.error?.code]).toEqual([{ name: "yes" }, 403, "FORBIDDEN"]);
    expect([seen.batches, seen.after, await statuses(store)]).toEqual([
      [["yes"], ["no"]],
      [["yes=yes"]],
      { yes: "completed", no: "rejected" },
    ]);
  });
});

describe("POST /complete-batch with a store that has no batch methods", () => {
  it("claims the rows one by one in byte order of id, under a lease, and answers in request order", async () => {
    const { getMany: _many, claimBatch: _claims, completeBatch: _completes, ...base } = leaseStore();
    const claimed: string[] = [];
    const store = {
      ...base,
      claim: (...args: Parameters<MemoryStore["claim"]>) => {
        claimed.push(args[0]);
        return base.claim(...args);
      },
    };
    const photos = route(policy, { owner, onCompleteBatch: ({ items }) => items.map(() => ({ ok: true, data: 1 })) });
    const fixture = storeFixture({ photos }, { store: store as MemoryStore });
    const tickets = (await uploaded(fixture, names(4))).toSorted((a, b) => (a.id < b.id ? 1 : -1));
    const answer = await completeBatch(fixture, tokensOf(tickets));
    expect(answer.results?.map((result) => result.kind === "completed" && result.file.id)).toEqual(
      tickets.map((ticket) => ticket.id),
    );
    expect(claimed).toEqual(tickets.map((ticket) => ticket.id).toSorted());
    expect((await fixture.store.raw.files()).map((row) => row.status)).toEqual(Array(4).fill("completed"));
  });
});

describe("POST /complete-batch with a store: a file another request holds, and a claim that was lost", () => {
  it("answers the busy file a retryable error with its wait, and completes the rest of the batch", async () => {
    const verifying = gate();
    const completing = gate();
    let checks = 0;
    // The batch stops after it read the rows and verified "held", so a /complete of that file takes its row first.
    const slow: CloudropPlugin = {
      id: "slow",
      server: {
        afterVerify: async ({ file }) => {
          if (file.name === "held" && ++checks === 1) await verifying.pass();
          return undefined;
        },
      },
    };
    const store = memoryStore();
    const photos = withRoute(store).route(policy, {
      owner,
      onComplete: async ({ file }) => {
        await completing.pass();
        return file.name;
      },
      onCompleteBatch: ({ items }) => items.map(({ file }) => ({ ok: true as const, data: file.name })),
    });
    const fixture = storeFixture({ photos }, { store, plugins: [slow] });
    const [held, free] = await uploaded(fixture, ["held", "free"]);
    const batch = completeBatch(fixture, [held?.token, free?.token]);
    await verifying.arrived;
    const single = complete(fixture, held?.token ?? "");
    await completing.arrived;
    verifying.open();
    const answer = await batch;
    expect([answer.status, answer.retryAfter, answer.results]).toEqual([
      200,
      "2",
      [{ kind: "failed", error: unfinished }, expect.objectContaining({ kind: "completed", data: "free" })],
    ]);
    completing.open();
    expect((await single).status).toBe(200);
  });

  it("never answers a file completed when the store did not complete its row", async () => {
    const base = leaseStore();
    // A store whose batch write finds the first row's claim taken over: it leaves that row as it is.
    const store = {
      ...base,
      completeBatch: async (...[items, claim, now]: Parameters<MemoryStore["completeBatch"]>) => {
        const rest = await base.completeBatch(items.slice(1), claim, now);
        return [{ changed: false as const, record: await base.get(items[0]?.id ?? "") }, ...rest];
      },
    };
    const photos = route(policy, { owner, onCompleteBatch: ({ items }) => items.map(() => ({ ok: true, data: 1 })) });
    const fixture = storeFixture({ photos }, { store: store as MemoryStore });
    const tickets = await uploaded(fixture, ["a", "b"]);
    const answer = await completeBatch(fixture, tokensOf(tickets));
    expect(answer.results).toEqual([
      { kind: "failed", error: unfinished },
      expect.objectContaining({ kind: "completed", data: 1 }),
    ]);
  });
});

describe("POST /complete-batch with a store, on a route with onComplete only", () => {
  it("completes each file in its own transaction, so one file's throw leaves the others completed", async () => {
    const store = memoryStore();
    const after: string[][] = [];
    const photos = withRoute(store).route(policy, {
      owner,
      onComplete: ({ tx, file }) => {
        tx.write(file.name);
        if (file.name === "b") throw new Error("constraint violated");
        return file.name;
      },
      afterCompleteBatch: ({ items }) => void after.push(items.map((item) => `${item.file.name}=${item.data}`)),
    });
    const fixture = storeFixture({ photos }, { store });
    const tickets = await uploaded(fixture, ["a", "b", "c"]);
    const answer = await completeBatch(fixture, tokensOf(tickets));
    expect(told(answer.results)).toEqual([["a", "a"], "SERVER_ERROR", ["c", "c"]]);
    expect([await statuses(store), store.appRows(), after]).toEqual([
      { a: "completed", b: "pending", c: "completed" },
      ["a", "c"],
      [["a=a", "c=c"]],
    ]);
  });
});

describe("POST /complete-batch with a store: the request as a whole", () => {
  const byUser = route(
    {
      ...policy,
      authorize: ({ request }: { request: Request }) => ({ userId: request.headers.get("x-user") ?? "u1" }),
    },
    { owner },
  );

  it("refuses files of different owners, and more than one file on a replacing route", async () => {
    const avatar = route({ accept: "*/*", maxSize: "1MB", replace: true, authorize: policy.authorize }, { owner });
    const fixture = storeFixture({ photos: byUser, avatar });
    const [mine] = await uploaded(fixture, ["mine"]);
    const other = await fixture.post(
      "upload",
      { route: "photos", files: [{ name: "theirs", size: 5, type: "text/plain" }] },
      { "x-user": "u2" },
    );
    const [theirs] = ((await other.json()) as { files: SingleTicket[] }).files;
    const first = await fixture.single("avatar", { name: "a.txt", size: 5, type: "text/plain" });
    const second = await fixture.single("avatar", { name: "b.txt", size: 5, type: "text/plain" });
    const owners = await completeBatch(fixture, [mine?.token, theirs?.token]);
    const replacing = await completeBatch(fixture, [first.token, second.token]);
    expect([owners.status, owners.error?.code, replacing.status, replacing.error?.code, replacing.error]).toEqual([
      400,
      "INVALID_INPUT",
      400,
      "INVALID_INPUT",
      expect.objectContaining({ retryable: false, details: { limit: 1, actual: 2, unit: "files" } }),
    ]);
    // Nothing of a refused request ran: every row is still pending.
    expect(Object.values(await statuses(fixture.store))).toEqual(Array(4).fill("pending"));
  });
});
