// POST /complete-batch for stored tokens (M14-S6), in three phases. The rows are read at once and settle what they
// can: a replay, an ended upload. The open files are verified in the storage, several at a time, while no database
// connection is held. Then the verified ones complete: together, in one transaction or one lease, on a route with
// `onCompleteBatch`; otherwise each as a `/complete` would, so one file's failure never undoes another's.

import { type CloudropError, fail, ok, type Result } from "../errors.ts";
import { invalidInput } from "../input.ts";
import { cleanUpRefusedMany } from "./complete-cleanup.ts";
import { unfinished, verifyFiles } from "./complete-steps.ts";
import type { Cleanup } from "./complete-verify.ts";
import type { ServerConfig } from "./config.ts";
import { failedAt, noted } from "./events.ts";
import type { CloudropStore, FileRecord } from "./store.ts";
import { storeCall } from "./store-calls.ts";
import type { Answer, Completion } from "./store-complete-attempt.ts";
import {
  answered,
  completeVerified,
  endRefused,
  keptOpen,
  openRow,
  runAfterComplete,
  type Settled,
} from "./store-complete-row.ts";
import { type BatchInput, completeTogether, type State } from "./store-complete-unit.ts";

type Store = CloudropStore<unknown>;

/** The batch's rows by id: one read when the store has `getMany`, otherwise one per file. */
function readRows(
  config: ServerConfig,
  store: Store,
  ids: readonly string[],
): Promise<Result<Map<string, FileRecord>>> {
  return storeCall(config.logger, `get the ${ids.length} files of a batch`, async () => {
    const rows = store.getMany ? await store.getMany(ids) : [];
    if (!store.getMany) {
      for (const id of ids) {
        const row = await store.get(id);
        if (row) rows.push(row);
      }
    }
    return new Map(rows.map((row) => [row.id, row]));
  });
}

type Refusal = { target: Completion; error: CloudropError; cleanup: Cleanup };

/**
 * Each refused file's row is taken and ended, one by one; the objects of those that ended go in one `deleteMany`.
 * Answers each file's outcome by id.
 */
async function refuseAll(config: ServerConfig, refused: readonly Refusal[]): Promise<Map<string, Settled>> {
  const answers = new Map<string, Settled>();
  const ended: Refusal[] = [];
  for (const refusal of refused) {
    const kept = await endRefused(refusal.target);
    if (kept) answers.set(refusal.target.token.id, answered(refusal.target, kept));
    else ended.push(refusal);
  }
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

/** One file's answer from what the unit did with it; a refused file is the caller's to end. */
async function settleState(completion: Completion, state: Exclude<State, { kind: "refused" }>): Promise<Settled> {
  const { file, attributes } = completion;
  if (state.kind === "recorded") {
    const recorded = { target: completion, attributes, data: state.data };
    return { ...answered(completion, ok({ file, data: state.data })), replayed: false, recorded };
  }
  const answer = state.kind === "answered" ? state.answer : fail(noted(state.error, { stage: "on_complete" }));
  return answer.error ? keptOpen(completion, answer.error) : answered(completion, answer);
}

/** Phase 3 on a route with `onCompleteBatch`: the unit, then each file's answer and what its outcome leaves to do. */
async function settleTogether(batch: BatchInput, store: Store, ready: readonly Completion[]): Promise<Settled[]> {
  // Every file was settled by its row or its verification: no transaction to open and no row to claim.
  if (ready.length === 0) return [];
  const states = await completeTogether({ ...batch, ready, claim: crypto.randomUUID() }, store);
  const settledById = new Map<string, Settled>();
  const refused: Refusal[] = [];
  for (const target of ready) {
    const state = states.get(target.token.id) ?? { kind: "failed", error: unfinished() };
    if (state.kind !== "refused") settledById.set(target.token.id, await settleState(target, state));
    else refused.push({ target, error: noted(state.error, { stage: "on_complete" }), cleanup: "delete" });
  }
  for (const [id, ended] of await refuseAll(batch.config, refused)) settledById.set(id, ended);
  return ready.map(({ token }) => settledById.get(token.id) as Settled);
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
  // One transaction completes the batch, under one owner's locks.
  const owners = new Set(ids.flatMap((id) => rows.data.get(id)?.owner ?? []));
  if (owners.size > 1) {
    return fail(invalidInput("These files belong to different owners. Complete one owner's files per request."));
  }
  const open: Completion[] = [];
  for (const file of files) {
    const opened = await openRow(config, store, file, rows.data.get(file.token.id) ?? null);
    if ("answer" in opened) settledById.set(file.token.id, opened);
    else open.push(opened);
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
  for (const { target, error } of failed) settledById.set(target.token.id, await keptOpen(target, error));
  for (const [id, ended] of await refuseAll(config, refused)) settledById.set(id, ended);
  const ready = verified.map(({ target, attributes }): Completion => ({ ...target, attributes }));
  // A replacing route completes one file, as /complete does: only that path deletes the owner's previous ones.
  const together = route.definition.onCompleteBatch !== undefined && !route.replace;
  const done: Settled[] = together ? await settleTogether(batch, store, ready) : [];
  if (!together) for (const completion of ready) done.push(await completeVerified(completion, store));
  for (const [index, { token }] of ready.entries()) settledById.set(token.id, done[index] as Settled);
  const recorded = done.flatMap((one) => one.recorded ?? []);
  await runAfterComplete(config, route, recorded, true);
  return ok(files.map(({ token }) => settledById.get(token.id) as Settled));
}
