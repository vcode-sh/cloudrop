// The one unit in which a `/complete-batch` completes its verified files on a route with `onCompleteBatch` (M14-S6):
// every row claimed, the callback run once, the files it accepted completed and the others handed back, in the store's
// transaction when it has one, otherwise under a lease.

import type { CloudropError } from "../errors.ts";
import { type Ran, runOnCompleteBatch } from "./complete-callbacks.ts";
import { type CompletingFile, unfinished } from "./complete-steps.ts";
import type { RouteConfig, ServerConfig } from "./config.ts";
import { noted } from "./events.ts";
import type { ClaimOutcome, CloudropStore, Transition } from "./store.ts";
import { storeUnavailable } from "./store-calls.ts";
import { type Answer, type Completion, claimAnswer, lostClaim, storedResult } from "./store-complete-attempt.ts";
import { storeOfRoute } from "./store-route.ts";

type Store = CloudropStore<unknown>;
type Scoped = Omit<Store, "transaction">;

export interface BatchInput {
  request: Request;
  config: ServerConfig;
  route: RouteConfig;
  /** The request's files, each once, in request order. */
  files: readonly CompletingFile[];
}

/** What the unit did with a verified file. */
export type State =
  | { kind: "answered"; answer: Answer }
  | { kind: "recorded"; data: unknown }
  | { kind: "failed" | "refused"; error: CloudropError };

interface Unit {
  /** onCompleteBatch threw, or answered what no row can keep: nothing of the batch may be recorded. */
  threw: boolean;
  /** A row this unit claimed was not completed by it. */
  lost: boolean;
  held: Completion[];
  states: Map<string, State>;
}

interface Together extends BatchInput {
  ready: readonly Completion[];
  claim: string;
}

/**
 * `claim` for each row: one call when the store has `claimBatch`; otherwise one by one in byte order of id, so two
 * batches that overlap take their rows in the same order and never wait for each other in a circle.
 */
async function claimAll(scoped: Scoped, ids: readonly string[], claim: string, leaseMs: number) {
  if (scoped.claimBatch) return scoped.claimBatch(ids, claim, new Date(), leaseMs);
  const outcomes = new Map<string, ClaimOutcome>();
  // File ids are ULIDs, so ASCII: the default sort is their byte order.
  for (const id of ids.toSorted()) outcomes.set(id, await scoped.claim(id, claim, new Date(), leaseMs));
  return ids.map((id) => outcomes.get(id));
}

async function completeAll(scoped: Scoped, items: readonly { id: string; result: string | null }[], claim: string) {
  if (scoped.completeBatch) return scoped.completeBatch(items, claim, new Date());
  const transitions: Transition[] = [];
  for (const { id, result } of items) transitions.push(await scoped.complete(id, claim, result, new Date()));
  return transitions;
}

/** Claims the batch's rows: the files whose rows this unit now holds, and the answers of the others. */
async function claimRows({ config, ready, claim }: Together, scoped: Scoped): Promise<Unit> {
  const ids = ready.map(({ token }) => token.id);
  const outcomes = await claimAll(scoped, ids, claim, config.completionLeaseMs);
  const states = new Map<string, State>();
  const held = ready.filter(({ token, file }, index) => {
    const outcome = outcomes[index] ?? { kind: "missing" };
    if (outcome.kind !== "claimed") states.set(token.id, { kind: "answered", answer: claimAnswer(outcome, file) });
    return outcome.kind === "claimed";
  });
  return { threw: false, lost: false, held, states };
}

type Accepted = { completion: Completion; data: unknown; json: string | null };

/** Completes the files the callback accepted: each is recorded, or its claim was lost. */
async function record(unit: Unit, scoped: Scoped, accepted: readonly Accepted[], claim: string): Promise<void> {
  const items = accepted.map(({ completion, json }) => ({ id: completion.token.id, result: json }));
  const transitions = await completeAll(scoped, items, claim);
  for (const [index, { completion, data }] of accepted.entries()) {
    const done = transitions[index];
    const lost: State = { kind: "answered", answer: lostClaim(done?.record ?? null, completion.file) };
    unit.states.set(completion.token.id, done?.changed ? { kind: "recorded", data } : lost);
    unit.lost ||= !done?.changed;
  }
}

/**
 * The unit: claims the rows, runs `onCompleteBatch` once for those it took, completes the files it accepted and hands
 * back the rows of those it did not. `extra` is the store's `tx`. Inside a transaction the store may run it again after
 * an attempt the database rolled back, so it keeps no state between runs.
 */
async function runUnit(batch: Together, scoped: Scoped, extra: object): Promise<Unit> {
  const { config, route, request, claim } = batch;
  const unit = await claimRows(batch, scoped);
  const { held, states } = unit;
  if (held.length === 0) return unit;
  const verified = held.map((target) => ({ target, attributes: target.attributes }));
  const { threw, ran } = await runOnCompleteBatch(config.logger, route, request, verified, extra);
  const results = ran.map((one) => (one.kind === "done" ? storedResult(config.logger, route, one) : undefined));
  // A result no row can keep fails the batch as a throw does: what the callback wrote for it must not stay.
  if (threw || results.includes(null)) {
    for (const [index, { token }] of held.entries()) {
      const one = ran[index] as Ran;
      states.set(token.id, { kind: "failed", error: one.kind === "failed" && threw ? one.error : unfinished() });
    }
    return { ...unit, threw: true };
  }
  const accepted: Accepted[] = [];
  for (const [index, completion] of held.entries()) {
    const one = ran[index] as Ran;
    const result = results[index];
    if (result) accepted.push({ completion, ...result });
    if (one.kind === "done") continue;
    // A file the callback did not accept is handed back: a refused one is then ended as any refusal is.
    await scoped.release(completion.token.id, claim, new Date());
    states.set(completion.token.id, one);
  }
  await record(unit, scoped, accepted, claim);
  return unit;
}

/**
 * The unit in the store's transaction, where the claims, the callback's writes through `tx` and the completions commit
 * or roll back together; without one, under a lease, where a throw hands every claimed row back. A store failure
 * answers every file a retryable error and, in a transaction, leaves nothing written. Answers each file's state by id.
 */
export async function completeTogether(batch: Together, store: Store): Promise<Map<string, State>> {
  const { config, route, ready, claim } = batch;
  const storeFailed = (error: unknown) => {
    config.logger.error(
      `cloudrop: the store failed to complete a batch of ${ready.length} files on route "${route.name}".`,
      error,
    );
    const failure = noted(storeUnavailable(), { stage: "store", cause: error });
    return new Map(ready.map(({ token }): [string, State] => [token.id, { kind: "failed", error: failure }]));
  };
  let states = new Map<string, State>();
  if (!store.transaction) {
    try {
      const unit = await runUnit(batch, store, {});
      if (unit.threw) for (const { token } of unit.held) await store.release(token.id, claim, new Date());
      return unit.states;
    } catch (error) {
      return storeFailed(error);
    }
  }
  // Set before a deliberate rollback, so an adapter that wraps the thrown error cannot hide which throw it was.
  let rolledBack = false;
  try {
    // Bound, as a store written as a class reads its own fields in transaction.
    await store.transaction.bind(store)(async (tx, scoped) => {
      rolledBack = false;
      // Only a route made by the store's own route() expects tx.
      const unit = await runUnit(batch, scoped, storeOfRoute(route.definition) ? { tx } : {});
      states = unit.states;
      // A lost claim rolls the transaction back, as it does for one file: what the callback wrote for that file must
      // not stay. The files recorded beside it are rolled back too, and the client's retry completes them.
      for (const [id, state] of unit.lost ? states : []) {
        if (state.kind === "recorded") states.set(id, { kind: "failed", error: unfinished() });
      }
      rolledBack = unit.threw || unit.lost;
      if (rolledBack) throw new Error("cloudrop: rolled back the batch completion.");
    });
  } catch (error) {
    if (!rolledBack) return storeFailed(error);
  }
  return states;
}
