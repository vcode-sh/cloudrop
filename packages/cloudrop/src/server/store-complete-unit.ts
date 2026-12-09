// The one unit in which a `/complete-batch` completes its verified files on a route with `onCompleteBatch` (or no
// completion callback at all, M14-S6): every row claimed, the callback run once, accepted files completed and refused
// ones ended inside the committing transaction (or handed back under a lease).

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

/** What the unit did with a verified file. `ended-refused`: row already ended `rejected` inside the committing tx. */
export type State =
  | { kind: "answered"; answer: Answer }
  | { kind: "recorded"; data: unknown }
  | { kind: "failed" | "refused" | "ended-refused"; error: CloudropError };

interface Unit {
  /** onCompleteBatch threw, or answered what no row can keep: nothing of the batch may be recorded. */
  threw: boolean;
  /** A row this unit claimed was not completed or ended by it. */
  lost: boolean;
  /** No claimed file was accepted (every one was refused or retryably failed): roll back tx writes. */
  noneAccepted: boolean;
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
  return { threw: false, lost: false, noneAccepted: false, held, states };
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

/** Runs `onCompleteBatch`, or completes every held file with `null` when the route defines no completion callback. */
async function evaluate({ config, route, request }: Together, held: readonly Completion[], extra: object) {
  if (!route.definition.onCompleteBatch) {
    return { threw: false, ran: held.map((): Ran => ({ kind: "done", data: undefined, json: undefined })) };
  }
  const verified = held.map((target) => ({ target, attributes: target.attributes }));
  return runOnCompleteBatch(config.logger, route, request, verified, extra);
}

type Declined = { completion: Completion; one: Exclude<Ran, { kind: "done" }> };

/** Releases up to 4 claims at a time under a lease so a 100-file batch refusal never saturates a small DB pool. */
async function releaseBounded(targets: readonly Completion[], claim: string): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < targets.length) await targets[next++]?.calls.release(claim);
  };
  await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker));
}

/** Ends refused rows inside a committing transaction (under our FOR UPDATE lock), or releases all declined rows under a lease. */
async function settleDeclined(unit: Unit, scoped: Scoped, declined: readonly Declined[], claim: string, inTx: boolean) {
  if (!inTx) {
    await releaseBounded(
      declined.map(({ completion }) => completion),
      claim,
    );
    for (const { completion, one } of declined) unit.states.set(completion.token.id, one);
    return;
  }
  for (const { completion, one } of declined) {
    if (one.kind !== "refused") {
      await scoped.release(completion.token.id, claim, new Date());
      unit.states.set(completion.token.id, one);
      continue;
    }
    const ended = await scoped.end(completion.token.id, "completing", "rejected", new Date());
    if (!ended.changed) {
      unit.states.set(completion.token.id, { kind: "answered", answer: lostClaim(ended.record, completion.file) });
      unit.lost = true;
    } else {
      unit.states.set(completion.token.id, { kind: "ended-refused", error: one.error });
    }
  }
}

/** Separates accepted files from declined ones, or marks every held file failed when the callback threw or returned >16 KiB. */
function partitionOutcomes(
  batch: Together,
  unit: Unit,
  threw: boolean,
  ran: readonly Ran[],
): { accepted: Accepted[]; declined: Declined[] } | null {
  const { config, route } = batch;
  const results = ran.map((one) => (one.kind === "done" ? storedResult(config.logger, route, one) : undefined));
  if (threw || results.includes(null)) {
    for (const [index, { token }] of unit.held.entries()) {
      const one = ran[index] as Ran;
      unit.states.set(token.id, { kind: "failed", error: one.kind === "failed" && threw ? one.error : unfinished() });
    }
    return null;
  }
  const accepted: Accepted[] = [];
  const declined: Declined[] = [];
  for (const [index, completion] of unit.held.entries()) {
    const one = ran[index] as Ran;
    const result = results[index];
    if (result) accepted.push({ completion, ...result });
    else if (one.kind !== "done") declined.push({ completion, one });
  }
  return { accepted, declined };
}

/**
 * The unit: claims the rows, runs `onCompleteBatch` once for those it took, completes accepted files, and ends or
 * hands back the others. Inside a transaction, partial refusals end `rejected` atomically under our FOR UPDATE lock,
 * while an all-rejected/all-failed batch rolls back to undo any `tx` writes.
 */
async function runUnit(batch: Together, scoped: Scoped, extra: object, inTx: boolean): Promise<Unit> {
  const { claim } = batch;
  const unit = await claimRows(batch, scoped);
  if (unit.held.length === 0) return unit;
  const { threw, ran } = await evaluate(batch, unit.held, extra);
  const partitioned = partitionOutcomes(batch, unit, threw, ran);
  if (!partitioned) return { ...unit, threw: true };
  const { accepted, declined } = partitioned;
  // Every claimed file was refused or failed: in a transaction roll back so any tx writes are undone (M14-S5).
  if (inTx && accepted.length === 0) {
    for (const { completion, one } of declined) unit.states.set(completion.token.id, one);
    return { ...unit, noneAccepted: true };
  }
  await settleDeclined(unit, scoped, declined, claim, inTx);
  if (accepted.length > 0) await record(unit, scoped, accepted, claim);
  return unit;
}

/**
 * The unit in the store's transaction, where the claims, the callback's writes through `tx`, completions and partial
 * refusals commit or roll back together; without one, under a lease. A store failure answers every file a retryable
 * error and, in a transaction, leaves nothing written. Answers each file's state by id.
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
      const unit = await runUnit(batch, store, {}, false);
      if (unit.threw) await releaseBounded(unit.held, claim);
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
      const unit = await runUnit(batch, scoped, storeOfRoute(route.definition) ? { tx } : {}, true);
      states = unit.states;
      // A lost claim rolls the whole transaction back: recorded and refused files both roll back so no R2 object is
      // deleted for a refusal whose sibling commit did not land.
      for (const [id, state] of unit.lost ? states : []) {
        if (state.kind === "recorded" || state.kind === "refused" || state.kind === "ended-refused") {
          states.set(id, { kind: "failed", error: unfinished() });
        }
      }
      rolledBack = unit.threw || unit.lost || unit.noneAccepted;
      if (rolledBack) throw new Error("cloudrop: rolled back the batch completion.");
    });
  } catch (error) {
    if (!rolledBack) return storeFailed(error);
  }
  return states;
}
