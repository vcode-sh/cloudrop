// POST /complete-batch on a real Postgres (M14-S6, M14-D4, M14-D5, M14-D6): the handler on the fake R2 with
// sqlStore(pgExecutor(pool), { transaction: true }) and a route from store.route whose onCompleteBatch writes the
// app's rows through tx. Each row is what only a real transaction and real row locks can show: the app's rows and the
// completions of a batch commit or roll back together, a second batch for the same files neither waits for the first
// nor runs the callback again, and a store that counts nothing completes a batch on a database with no usage table.

import { beforeEach, expect, onTestFinished, test } from "vitest";
import { pgExecutor, sqlStore } from "../adapters/sql.ts";
import type { CompleteBatchItemResult, SingleTicket, UploadResponse } from "../protocol/types.ts";
import { completeBatch } from "../testing/complete-fixture.ts";
import { usePostgresDatabase } from "../testing/db/postgres.ts";
import { rawTables } from "../testing/db/raw-tables.ts";
import { serverFixture } from "../testing/server-fixture.ts";
import { gate, hello } from "../testing/store-fixture.ts";

const db = usePostgresDatabase();
beforeEach(async () => {
  await db.reset();
  await db.createTables();
  // No primary key: a file the callback wrote twice shows as two rows, not as a failed insert.
  await db.query("CREATE TABLE app_photos (file_id text NOT NULL, batch integer NOT NULL)");
});

interface Setup {
  /** Runs inside onCompleteBatch after its inserts, with the number of the callback's run. */
  during?: (batch: number) => Promise<void> | void;
  usageTracking?: "external";
}

/** `count` files of 5 bytes, uploaded by user "u1" through one /upload, on a route whose callback records each. */
async function uploaded(count: number, { during, usageTracking }: Setup = {}) {
  const store = sqlStore(pgExecutor(db.pool), { transaction: true, usageTracking });
  let batches = 0;
  const photos = store.route(
    // One /upload and one /complete-batch take the 20 files of the row that races two batches.
    { accept: "*/*", maxSize: "1GB", maxFiles: 20, authorize: () => ({ userId: "u1" }) },
    {
      owner: ({ userId }) => userId,
      onCompleteBatch: async ({ tx, items }) => {
        batches += 1;
        const batch = batches;
        for (const { file } of items) {
          await tx.query("INSERT INTO app_photos (file_id, batch) VALUES ($1, $2)", [file.id, batch]);
        }
        await during?.(batch);
        return items.map(() => ({ ok: true as const, data: { batch } }));
      },
    },
  );
  const fixture = serverFixture({ photos }, { store });
  const files = Array.from({ length: count }, (_, index) => ({
    name: `photo-${index}.txt`,
    size: 5,
    type: "text/plain",
  }));
  const answered = await fixture.post("upload", { route: "photos", files });
  const tickets = ((await answered.json()) as UploadResponse).files as SingleTicket[];
  for (const ticket of tickets) await fixture.send(ticket.put, hello);
  return {
    fixture,
    store,
    ids: tickets.map(({ id }) => id),
    tokens: tickets.map(({ token }) => token),
    batches: () => batches,
    appRows: () => db.query("SELECT file_id, batch FROM app_photos ORDER BY file_id"),
    statuses: async () => (await rawTables(db).files()).map(({ status }) => status),
  };
}

/** Each result as the file's id and data when completed, or the error's code and whether it is retryable. */
const outcomes = (results: readonly CompleteBatchItemResult[] = []) =>
  results.map((result) =>
    result.kind === "completed"
      ? { id: result.file.id, data: result.data }
      : { code: result.error.code, retryable: result.error.retryable },
  );

const RETRY = { code: "SERVER_ERROR", retryable: true };

test("a throw in onCompleteBatch rolls back its rows and every claim; the retry commits rows, completions and usage together", async () => {
  const { fixture, store, ids, tokens, appRows, statuses } = await uploaded(3, {
    during: (batch) => {
      if (batch === 1) throw new Error("the app's insert failed");
    },
  });

  const failed = await completeBatch(fixture, tokens);

  expect([failed.status, outcomes(failed.results)]).toEqual([200, [RETRY, RETRY, RETRY]]);
  expect(await appRows()).toEqual([]);
  expect(await statuses()).toEqual(["pending", "pending", "pending"]);
  expect(await store.usage("u1")).toEqual({ reservedBytes: 15, activeBytes: 0, files: 0, erasure: null });

  const retried = await completeBatch(fixture, tokens);

  expect(outcomes(retried.results)).toEqual(ids.map((id) => ({ id, data: { batch: 2 } })));
  expect(await appRows()).toEqual(ids.toSorted().map((id) => ({ file_id: id, batch: 2 })));
  expect(await statuses()).toEqual(["completed", "completed", "completed"]);
  expect(await store.usage("u1")).toEqual({ reservedBytes: 0, activeBytes: 15, files: 3, erasure: null });
});

test("a second batch with the same tokens reversed answers busy without waiting, and each file completes once", async () => {
  const held = gate();
  // Whatever fails below, the first batch's transaction ends with the test and gives its connection back.
  onTestFinished(held.open);
  const { fixture, store, ids, tokens, appRows, batches } = await uploaded(4, { during: () => held.pass() });

  const first = completeBatch(fixture, tokens);
  // The first batch holds all four rows inside its transaction while its callback waits.
  await held.arrived;
  // Answered before the gate opens: a claim that waited for a row would never return here.
  const second = await completeBatch(fixture, tokens.toReversed());
  held.open();
  const done = await first;

  expect([second.status, outcomes(second.results)]).toEqual([200, [RETRY, RETRY, RETRY, RETRY]]);
  expect(outcomes(done.results)).toEqual(ids.map((id) => ({ id, data: { batch: 1 } })));
  // The client's retry of the busy batch replays each row, in its own order, without the callback.
  const replayed = await completeBatch(fixture, tokens.toReversed());
  expect(outcomes(replayed.results)).toEqual(ids.toReversed().map((id) => ({ id, data: { batch: 1 } })));
  expect(batches()).toBe(1);
  expect(await appRows()).toEqual(ids.toSorted().map((id) => ({ file_id: id, batch: 1 })));
  expect(await store.usage("u1")).toEqual({ reservedBytes: 0, activeBytes: 20, files: 4, erasure: null });
});

test("two batches of the same 20 files started together in opposite orders both answer, and each file is recorded once", async () => {
  const { fixture, store, ids, tokens, appRows } = await uploaded(20);

  // No gate: the two requests meet wherever Postgres lets them. A deadlock would fail one batch's transaction, and a
  // file claimed by both would be written twice.
  const [forward, backward] = await Promise.all([
    completeBatch(fixture, tokens),
    completeBatch(fixture, tokens.toReversed()),
  ]);

  expect([forward.status, backward.status]).toEqual([200, 200]);
  // Whichever batch did not complete a file answered it busy; asking again replays every file from its row.
  const replayed = await completeBatch(fixture, tokens);
  expect(replayed.results?.map((result) => result.kind === "completed" && result.file.id)).toEqual(ids);
  expect((await appRows()).map((row) => row.file_id)).toEqual(ids.toSorted());
  expect(await store.usage("u1")).toEqual({ reservedBytes: 0, activeBytes: 100, files: 20, erasure: null });
});

test('usageTracking: "external" completes a batch on a database with no usage table, and counts from the rows', async () => {
  await db.query("DROP TABLE cloudrop_usage");
  const { fixture, ids, tokens, appRows, statuses } = await uploaded(3, { usageTracking: "external" });

  const done = await completeBatch(fixture, tokens);

  expect(outcomes(done.results)).toEqual(ids.map((id) => ({ id, data: { batch: 1 } })));
  expect(await appRows()).toEqual(ids.toSorted().map((id) => ({ file_id: id, batch: 1 })));
  expect(await statuses()).toEqual(["completed", "completed", "completed"]);
  expect((await fixture.cloudrop.api.usage("u1")).data).toEqual({
    reservedBytes: 0,
    activeBytes: 15,
    files: 3,
    erasure: null,
  });
});
