// Contract: M14-S6. `/complete-batch` without a store: the request is judged as a whole (shape, count, one route),
// then each token is answered what `/complete` would answer it, in request order, and the wait of the slowest file is
// the response's Retry-After.
// Oracle: the status, each result's body, the bucket's keys and what the route's callback was shown.

import { describe, expect, it } from "vitest";
import { CloudropError } from "../errors.ts";
import type { CompleteBatchItemResult, SingleTicket } from "../protocol/types.ts";
import { completeBatch } from "../testing/complete-fixture.ts";
import { type ServerFixture, serverFixture } from "../testing/server-fixture.ts";
import { hello, owned, storeFixture, TEXT } from "../testing/store-fixture.ts";
import type { CloudropPlugin } from "./plugins.ts";
import { allowAnyone, rateLimited, route } from "./route.ts";

const policy = { accept: "*/*", maxSize: "1MB", maxFiles: 4, authorize: allowAnyone } as const;
const text = (name: string) => ({ name, size: 5, type: "text/plain" });

/** One single-PUT ticket per name on `route`, with "hello" uploaded for each but those in `skip`. */
async function uploaded(fixture: ServerFixture, names: readonly string[], skip: readonly string[] = [], to = "files") {
  const response = await fixture.post("upload", { route: to, files: names.map(text) });
  const tickets = ((await response.json()) as { files: SingleTicket[] }).files;
  for (const [index, ticket] of tickets.entries()) {
    if (!skip.includes(names[index] as string)) await fixture.send(ticket.put, hello);
  }
  return tickets;
}

const told = (results: CompleteBatchItemResult[] = []) =>
  results.map((result) => (result.kind === "completed" ? [result.file.name, result.data] : result.error.code));

describe("POST /complete-batch without a store", () => {
  it("answers each token as /complete would, in request order, and a token sent twice both times", async () => {
    const runs: string[] = [];
    const files = route({ ...policy, maxFiles: 6 }, { onComplete: ({ file }) => runs.push(file.name) });
    const fixture = serverFixture({ files });
    const [a, b, c] = await uploaded(fixture, ["a", "b", "c"], ["b"]);
    const answer = await completeBatch(fixture, [c?.token, "not.a-token", b?.token, c?.token, a?.token, 7]);
    expect([answer.status, answer.retryAfter, told(answer.results)]).toEqual([
      200,
      null,
      [["c", 1], "INVALID_TOKEN", "NOT_UPLOADED", ["c", 1], ["a", 2], "INVALID_TOKEN"],
    ]);
    expect(runs).toEqual(["c", "a"]);
  });

  it("hands onCompleteBatch the verified files once, deletes the object of the one it refuses and keeps a throttled one", async () => {
    const shown: string[][] = [];
    const aborted: string[] = [];
    const witness: CloudropPlugin = { id: "witness", server: { onAbort: ({ file }) => void aborted.push(file.name) } };
    const files = route(policy, {
      onCompleteBatch: ({ items }) => {
        shown.push(items.map((item) => item.file.name));
        return items.map(({ file }) => {
          if (file.name === "banned") return { ok: false, error: new CloudropError("FORBIDDEN", "Not this one.") };
          if (file.name === "later") return { ok: false, error: rateLimited(file.size + 4) };
          return { ok: true, data: file.size };
        });
      },
    });
    const fixture = serverFixture({ files }, { plugins: [witness] });
    const tickets = await uploaded(fixture, ["ok", "banned", "absent", "later"], ["absent"]);
    const answer = await completeBatch(
      fixture,
      tickets.map((ticket) => ticket.token),
    );
    // The longest wait of the batch's files: the one file that asked for 9 seconds.
    expect([answer.retryAfter, told(answer.results)]).toEqual([
      "9",
      [["ok", 5], "FORBIDDEN", "NOT_UPLOADED", "RATE_LIMITED"],
    ]);
    expect([shown, aborted, fixture.fake.keys().toSorted()]).toEqual([
      [["ok", "banned", "later"]],
      ["banned"],
      [tickets[0]?.key, tickets[3]?.key].toSorted(),
    ]);
  });

  // What plain JavaScript returns for a file it has nothing to say about: a result of undefined, sent as null.
  it("completes a file onCompleteBatch answers { ok: true } without data, with no result", async () => {
    const accepted = { ok: true } as { ok: true; data: undefined };
    const files = route(policy, { onCompleteBatch: ({ items }) => items.map(() => accepted) });
    const fixture = serverFixture({ files });
    const tickets = await uploaded(fixture, ["a", "b"]);
    const answer = await completeBatch(
      fixture,
      tickets.map((ticket) => ticket.token),
    );
    expect(told(answer.results)).toEqual([
      ["a", null],
      ["b", null],
    ]);
  });

  it("answers a multipart upload with parts to send again as PARTS_MISSING, with their numbers", async () => {
    const fixture = serverFixture({ files: route(policy) }, { multipartThreshold: 0 });
    const ticket = await fixture.multipart("files", TEXT);
    const answer = await completeBatch(fixture, [ticket.token]);
    expect(answer.results).toEqual([
      {
        kind: "failed",
        error: expect.objectContaining({ code: "PARTS_MISSING", retryable: false, parts: [1] }),
      },
    ]);
  });
});

describe("POST /complete-batch: the request as a whole", () => {
  const files = route(policy);
  const other = route(policy);

  it.for([
    { name: "no tokens field", body: {} },
    { name: "an empty list", body: { tokens: [] } },
    { name: "101 tokens", body: { tokens: Array(101).fill("x") } },
    { name: "a body that is not an object", body: ["x"] },
  ])("refuses $name with 400 INVALID_INPUT", async ({ body }) => {
    const response = await serverFixture({ files }).post("complete-batch", body);
    expect([response.status, ((await response.json()) as { error: { code: string } }).error.code]).toEqual([
      400,
      "INVALID_INPUT",
    ]);
  });

  it("refuses more tokens than the route's maxFiles, naming the limit as data, and tokens of two routes", async () => {
    const fixture = serverFixture({ files, other });
    const five = [...(await uploaded(fixture, ["a", "b", "c"])), ...(await uploaded(fixture, ["d", "e"]))];
    const [elsewhere] = await uploaded(fixture, ["f"], [], "other");
    const tooMany = await completeBatch(
      fixture,
      five.map((ticket) => ticket.token),
    );
    const mixed = await completeBatch(fixture, [five[0]?.token, elsewhere?.token]);
    expect([tooMany.status, tooMany.error?.code, tooMany.error?.details, mixed.status, mixed.error?.code]).toEqual([
      400,
      "INVALID_INPUT",
      { limit: 4, actual: 5, unit: "files" },
      400,
      "INVALID_INPUT",
    ]);
    // A refused request completed nothing: a /complete of one of its files still runs.
    expect((await fixture.post("complete", { token: five[0]?.token })).status).toBe(200);
  });

  it("refuses tokens with a row in the store beside tokens without one", async () => {
    // A token from before the store was enabled: the same secret and route, no row.
    const before = serverFixture({ files });
    const fixture = storeFixture({ files: owned });
    const old = await before.single("files", TEXT);
    const stored = await fixture.single("files", TEXT);
    const answer = await completeBatch(fixture, [stored.token, old.token]);
    expect([answer.status, answer.error?.code]).toEqual([400, "INVALID_INPUT"]);
  });

  it("reports a duplicate verified-but-failed token once in onEvent", async () => {
    const events: { type: string; failedCount?: number }[] = [];
    const oldServer = serverFixture({ gone: route(policy) });
    const ticket = await oldServer.single("gone", TEXT);
    const fixture = serverFixture({ files }, { onEvent: (event) => void events.push(event) });
    const answer = await completeBatch(fixture, [ticket.token, ticket.token]);

    expect(answer.results?.map((item) => (item.kind === "failed" ? item.error.code : "ok"))).toEqual([
      "UNKNOWN_ROUTE",
      "UNKNOWN_ROUTE",
    ]);
    expect(events.filter((event) => event.type === "upload.complete_failed")).toHaveLength(1);
    expect(events.find((event) => event.type === "batch_complete.finished")?.failedCount).toBe(1);
  });

  it("caps concurrent storage verifications in /complete-batch to verifyConcurrency", async () => {
    const five = route({ ...policy, maxFiles: 5 });
    const base = serverFixture({ files: five });
    const tickets = await Promise.all([1, 2, 3, 4, 5].map(() => base.single("files", TEXT)));
    for (const ticket of tickets) await base.send(ticket.put, hello);
    let running = 0;
    let peak = 0;
    const metered = {
      ...base.storage,
      head: async (key: string) => {
        peak = Math.max(peak, ++running);
        await new Promise((resolve) => setTimeout(resolve, 1));
        running--;
        return base.storage.head(key);
      },
    };
    const capped = serverFixture({ files: five }, { storage: metered, verifyConcurrency: 2 });
    const answer = await completeBatch(
      capped,
      tickets.map((t) => t.token),
    );

    expect({ kinds: answer.results?.map((r) => r.kind), peak }).toEqual({
      kinds: ["completed", "completed", "completed", "completed", "completed"],
      peak: 2,
    });
  });
});
