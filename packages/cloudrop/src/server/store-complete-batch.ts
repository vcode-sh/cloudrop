// POST /complete-batch for stored tokens (M14-S6), in three phases. The rows are read at once and settle what they
// can: a replay, an ended upload. The open files are verified in the storage, several at a time, while no database
// connection is held. Then the verified ones complete: together, in one transaction or one lease, on a route with
// `onCompleteBatch` (or no completion callback); otherwise each as a `/complete` would, so one file's failure never
// undoes another's.

import { type CloudropError, fail, ok, type Result } from "../errors.ts";
import { invalidInput } from "../input.ts";
import { cleanUpRefusedMany } from "./complete-cleanup.ts";
import { unfinished, verifyFiles } from "./complete-steps.ts";
import type { Cleanup } from "./complete-verify.ts";
import type { ServerConfig } from "./config.ts";
import { failedAt, noted } from "./events.ts";
import type { CloudropStore, FileRecord } from "./store.ts";
import { storeCall } from "./store-calls.ts";
import {
  answered,
  completeVerified,
  endRefused,
  keptOpen,
  openRow,
  runAfterComplete,
  type Settled,
} from "./store-complete.ts";
import type { Answer, Completion } from "./store-complete-attempt.ts";
import { type BatchInput, completeTogether, type State } from "./store-complete-unit.ts";

type Store = CloudropStore<unknown>;

/** The batch's rows by id: one read when the store has `getMany`, otherwise parallel `get` calls. */
function readRows(
  config: ServerConfig,
  store: Store,
  ids: readonly string[],
): Promise<Result<Map<string, FileRecord>>> {
  return storeCall(config.logger, `get the ${ids.length} files of a batch`, async () => {
    const rows = store.getMany
      ? await store.getMany(ids)
      : (await Promise.all(ids.map((id) => store.get(id)))).filter((row): row is FileRecord => row !== null);
    return new Map(rows.map((row) => [row.id, row]));
  });
}

type Refusal = { target: Completion; error: CloudropError; cleanup: Cleanup };

/** Cleans up objects for rows already ended `rejected` and maps each answer back by file id. */
async function cleanEndedRefusals(
  config: ServerConfig,
  ended: readonly Refusal[],
  answers: Map<string, Settled>,
): Promise<Map<string, Settled>> {
  if (ended.length === 0) return answers;
  const cleaned = await cleanUpRefusedMany(
    config,
    ended.map(({ target, error, cleanup }) => ({ token: target.token, error, cleanup })),
    { rowEnded: true },
  );
  for (const [index, { target }] of ended.entries()) {
    answers.set(target.token.id, answered(target, cleaned[index] as Answer));
  }
  return answers;
}

/**
 * Ends each refused file's row with bounded concurrency (all rows belong to one owner's usage row), then removes the
 * objects of those that ended in one `deleteMany`. Answers each file's outcome by id.
 */
async function refuseAll(config: ServerConfig, refused: readonly Refusal[]): Promise<Map<string, Settled>> {
  const answers = new Map<string, Settled>();
  if (refused.length === 0) return answers;
  const keptList = await mapBounded(refused, 2, ({ target }) => endRefused(target));
  const ended: Refusal[] = [];
  for (const [index, refusal] of refused.entries()) {
    const kept = keptList[index];
    if (kept) answers.set(refusal.target.token.id, answered(refusal.target, kept));
    else ended.push(refusal);
  }
  return cleanEndedRefusals(config, ended, answers);
}

/** Classifies one file's unit state into immediate answers vs post-commit cleanup work. */
function classifyState(
  target: Completion,
  state: State,
  buckets: {
    settledById: Map<string, Settled>;
    toKeepOpen: { target: Completion; error: CloudropError }[];
    refused: Refusal[];
    alreadyEnded: Refusal[];
  },
): void {
  const { id } = target.token;
  if (state.kind === "recorded") {
    const recorded = { target, attributes: target.attributes, data: state.data };
    buckets.settledById.set(id, {
      ...answered(target, ok({ file: target.file, data: state.data })),
      replayed: false,
      recorded,
    });
    return;
  }
  if (state.kind === "ended-refused" || state.kind === "refused") {
    const entry: Refusal = { target, error: noted(state.error, { stage: "on_complete" }), cleanup: "delete" };
    (state.kind === "ended-refused" ? buckets.alreadyEnded : buckets.refused).push(entry);
    return;
  }
  const answer = state.kind === "answered" ? state.answer : fail(noted(state.error, { stage: "on_complete" }));
  if (answer.error) buckets.toKeepOpen.push({ target, error: answer.error });
  else buckets.settledById.set(id, answered(target, answer));
}

/** Phase 3 on a route with `onCompleteBatch` (or no callback): the unit, then each file's outcome and cleanup. */
async function settleTogether(batch: BatchInput, store: Store, ready: readonly Completion[]): Promise<Settled[]> {
  // Every file was settled by its row or its verification: no transaction to open and no row to claim.
  if (ready.length === 0) return [];
  const states = await completeTogether({ ...batch, ready, claim: crypto.randomUUID() }, store);
  const buckets = {
    settledById: new Map<string, Settled>(),
    toKeepOpen: [] as { target: Completion; error: CloudropError }[],
    refused: [] as Refusal[],
    alreadyEnded: [] as Refusal[],
  };
  for (const target of ready) {
    classifyState(target, states.get(target.token.id) ?? { kind: "failed", error: unfinished() }, buckets);
  }
  const { settledById, toKeepOpen, refused, alreadyEnded } = buckets;
  await Promise.all([
    mapBounded(toKeepOpen, 4, async ({ target, error }) => {
      settledById.set(target.token.id, await keptOpen(target, error));
    }),
    cleanEndedRefusals(batch.config, alreadyEnded, settledById),
    refuseAll(batch.config, refused).then((ended) => {
      for (const [id, result] of ended) settledById.set(id, result);
    }),
  ]);
  return ready.map(({ token }) => settledById.get(token.id) as Settled);
}

/** Runs `task` over `items` with at most `limit` in flight, preserving order. */
export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Phase 1: the rows, read at once. A whole-request refusal, or each file's row beside it. */
async function openRows(
  { config, files }: BatchInput,
  store: Store,
): Promise<Result<{ settled: Map<string, Settled>; open: Completion[] }>> {
  const ids = files.map(({ token }) => token.id);
  const rows = await readRows(config, store, ids);
  const settledById = new Map<string, Settled>();
  if (rows.error) {
    for (const id of ids) settledById.set(id, failedAt("store", rows.error));
    return ok({ settled: settledById, open: [] });
  }
  // One transaction completes the batch, under one owner's locks (including refusing a mix of owned and unowned rows).
  const owners = new Set([...rows.data.values()].map((row) => row.owner));
  if (owners.size > 1) {
    return fail(invalidInput("These files belong to different owners. Complete one owner's files per request."));
  }
  // Bounded concurrency: overdue rows expire with storage cleanup, so running them concurrently avoids N sequential RTTs.
  const opened = await mapBounded(files, config.verifyConcurrency, (file) =>
    openRow(config, store, file, rows.data.get(file.token.id) ?? null),
  );
  const open: Completion[] = [];
  for (const [index, result] of opened.entries()) {
    const id = files[index]?.token.id as string;
    if ("answer" in result) settledById.set(id, result);
    else open.push(result);
  }
  return ok({ settled: settledById, open });
}

/**
 * One answer per file, in the order given, each what `/complete` would answer for it. The whole request is refused
 * only when its files belong to different owners.
 */
export async function completeBatchStored(batch: BatchInput, store: Store): Promise<Result<Settled[]>> {
  const { config, route, files } = batch;
  const rows = await openRows(batch, store);
  if (rows.error) return rows;
  const { settled: settledById, open } = rows.data;
  // Storage and plugins run outside any transaction: no network call while a row lock is held.
  const { verified, failed, refused } = await verifyFiles(config, open);
  await Promise.all([
    mapBounded(failed, 4, async ({ target, error }) => {
      settledById.set(target.token.id, await keptOpen(target, error));
    }),
    refuseAll(config, refused).then((ended) => {
      for (const [id, result] of ended) settledById.set(id, result);
    }),
  ]);
  const ready = verified.map(({ target, attributes }): Completion => ({ ...target, attributes }));
  // A route with onCompleteBatch, or with no completion callback at all, completes in one unit; a replacing route
  // keeps the single path, which deletes the owner's previous files.
  const together =
    (route.definition.onCompleteBatch !== undefined || route.definition.onComplete === undefined) && !route.replace;
  const done: Settled[] = together ? await settleTogether(batch, store, ready) : [];
  if (!together) for (const completion of ready) done.push(await completeVerified(completion, store));
  for (const [index, { token }] of ready.entries()) settledById.set(token.id, done[index] as Settled);
  const recorded = done.flatMap((one) => one.recorded ?? []);
  await runAfterComplete(config, route, recorded, true);
  return ok(files.map(({ token }) => settledById.get(token.id) as Settled));
}
