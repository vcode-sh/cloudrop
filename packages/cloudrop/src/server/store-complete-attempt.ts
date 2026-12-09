// One verified file's completion on its row (M5 spec §5.5): a guarded claim lets exactly one request run onComplete,
// inside the store's transaction when it has one, otherwise under a lease.

import { type CloudropError, fail, ok, type Result } from "../errors.ts";
import type { CompleteResponse, UploadedFile } from "../protocol/types.ts";
import { type Ran, runOnComplete } from "./complete-callbacks.ts";
import { type CompletingFile, unfinished } from "./complete-steps.ts";
import type { RouteConfig, ServerConfig } from "./config.ts";
import { noted } from "./events.ts";
import { busy } from "./http.ts";
import type { Logger } from "./plugins.ts";
import type { VerifiedAttributes } from "./route-context.ts";
import type { ClaimOutcome, CloudropStore, FileRecord } from "./store.ts";
import { cancelled, type FileCalls, storeUnavailable } from "./store-calls.ts";
import { afterReplacing, beforeReplacing, replacedAsListed } from "./store-delete.ts";
import { storeOfRoute } from "./store-route.ts";

export type Answer = Result<CompleteResponse>;

/** The longest result a row keeps (M5 spec §3): an id or a few fields, not a record. */
const MAX_RESULT_JSON_BYTES = 16 * 1024;
const encoder = new TextEncoder();

/** One stored file's completion under way: the file, its row's calls and owner, and what afterVerify reported. */
export interface Completion extends CompletingFile {
  config: ServerConfig;
  calls: FileCalls;
  /** The row's owner, whose previous files a replacing route deletes. */
  owner: string | null;
  attributes?: VerifiedAttributes | undefined;
}

/**
 * One completion attempt: its answer; the files it replaced when this request recorded the completion; `refused` when
 * onComplete refused the file for good, so its row, handed back, is still to end as rejected.
 */
export type Attempt =
  | { answer: Answer; recorded: false; refused?: CloudropError }
  | { answer: Answer; recorded: true; replaced: FileRecord[] };

/** The stored answer: the completion is over, and a deleted file keeps the answer it was given. */
const replay = (record: FileRecord, file: UploadedFile): Answer =>
  ok({ file, data: record.result === null ? null : JSON.parse(record.result) });

/** The answer for a row this request cannot complete. */
export function settled(record: FileRecord | null, file: UploadedFile): Answer {
  if (record?.completedAt) return replay(record, file);
  return fail(record?.status === "completing" ? busy() : cancelled());
}

export function claimAnswer(outcome: Exclude<ClaimOutcome, { kind: "claimed" }>, file: UploadedFile): Answer {
  const answer =
    outcome.kind === "busy" ? fail(busy()) : settled(outcome.kind === "missing" ? null : outcome.record, file);
  if (answer.error) noted(answer.error, { stage: "claim" });
  return answer;
}

/** A completion whose claim was taken over after its lease: the winner's answer once it is recorded. */
export const lostClaim = (record: FileRecord | null, file: UploadedFile): Answer =>
  record?.completedAt ? replay(record, file) : fail(noted(unfinished(), { stage: "claim" }));

/**
 * A callback's result as the row keeps it and the client is sent it: no result, and one JSON leaves out, is null (spec
 * §5.4). Null when it is over what a row keeps, which is logged.
 */
export function storedResult(
  logger: Logger,
  route: RouteConfig,
  { data, json }: Extract<Ran, { kind: "done" }>,
): { data: unknown; json: string | null } | null {
  if (data === undefined || data === null || json === undefined) return { data: null, json: null };
  if (encoder.encode(json).length > MAX_RESULT_JSON_BYTES) {
    logger.error(
      `cloudrop: onComplete for route "${route.name}" returned more than 16 KiB of JSON. Return ids, not records.`,
    );
    return null;
  }
  return { data: JSON.parse(json), json };
}

type Stored = { kind: "done"; data: unknown; json: string | null } | Exclude<Ran, { kind: "done" }>;

/** onComplete, then its result as the JSON the row keeps; `extra` is the store's `tx`. */
async function resultToStore(completion: Completion, extra: object): Promise<Stored> {
  const { config, route, attributes } = completion;
  const ran = await runOnComplete(config.logger, { target: completion, attributes }, extra);
  if (ran.kind !== "done") return { ...ran, error: noted(ran.error, { stage: "on_complete" }) };
  const kept = storedResult(config.logger, route, ran);
  return kept ? { kind: "done", ...kept } : { kind: "failed", error: noted(unfinished(), { stage: "on_complete" }) };
}

/** The attempt of a completion whose onComplete, or whose onDelete for a file it replaces, did not let it through. */
const stopped = (error: CloudropError, kind: "failed" | "refused" = "failed"): Attempt => ({
  answer: fail(noted(error, { stage: "on_complete" })),
  recorded: false,
  ...(kind === "refused" && { refused: error }),
});

/**
 * Without a transaction: claim under a lease, and hand the row back at once when onComplete fails or refuses
 * in-process, or onDelete for a file it is about to replace fails or refuses.
 */
export async function withLease(completion: Completion, store: CloudropStore<unknown>): Promise<Attempt> {
  const { calls, file, config, route } = completion;
  const claim = crypto.randomUUID();
  const claimed = await calls.claim(claim, config.completionLeaseMs);
  if (claimed.error) return { answer: claimed, recorded: false };
  if (claimed.data.kind !== "claimed") return { answer: claimAnswer(claimed.data, file), recorded: false };
  const handBack = async (attempt: Attempt): Promise<Attempt> => {
    // A failed release is logged by the call; the lease then frees the row.
    await calls.release(claim);
    return attempt;
  };
  const ran = await resultToStore(completion, {});
  if (ran.kind !== "done") return handBack(stopped(ran.error, ran.kind));
  const listed = await beforeReplacing(config, store, completion);
  if (listed.error) return handBack(stopped(listed.error));
  const done = await calls.complete(claim, ran.json, route.replace);
  if (done.error) return { answer: done, recorded: false };
  if (!done.data.changed) return { answer: lostClaim(done.data.record, file), recorded: false };
  // A file that completed while onDelete ran is replaced too: its onDelete runs now, and a throw is only logged.
  await afterReplacing(config, route, listed.data, done.data.replaced, completion.request);
  return { answer: ok({ file, data: ran.data }), recorded: true, replaced: done.data.replaced };
}

/**
 * With a transaction: the claim, onComplete's writes through `tx` and the completion commit or roll back together. The
 * store may run the callback again after an attempt the database rolled back (sqlStore does after a deadlock,
 * M11-R241), so every path through it sets `attempt` anew.
 */
export async function inTransaction(
  completion: Completion,
  transaction: NonNullable<CloudropStore<unknown>["transaction"]>,
): Promise<Attempt> {
  const { token, file, config } = completion;
  const claim = crypto.randomUUID();
  let attempt: Attempt = { answer: fail(storeUnavailable()), recorded: false };
  // Set before a deliberate rollback, so an adapter that wraps the thrown error cannot hide which throw it was.
  let rolledBack = false;
  const rollBack = (stoppedAt: Attempt) => {
    attempt = stoppedAt;
    rolledBack = true;
    throw new Error("cloudrop: rolled back the completion.");
  };
  try {
    await transaction(async (tx, store) => {
      rolledBack = false;
      const claimed = await store.claim(token.id, claim, new Date(), config.completionLeaseMs);
      if (claimed.kind !== "claimed") {
        attempt = { answer: claimAnswer(claimed, file), recorded: false };
        return;
      }
      // Only a route made by the store's own route() expects tx; a plain route keeps an authorize field of that name.
      const ran = await resultToStore(completion, storeOfRoute(completion.route.definition) ? { tx } : {});
      // A refusal rolls back what onComplete wrote, the claim with it (M14-S5).
      if (ran.kind !== "done") return rollBack(stopped(ran.error, ran.kind));
      const listed = await beforeReplacing(config, store, completion, { tx });
      if (listed.error) return rollBack(stopped(listed.error));
      const replace = completion.route.replace;
      const done = await store.complete(token.id, claim, ran.json, new Date(), { replace });
      if (!done.changed) return rollBack({ answer: lostClaim(done.record, file), recorded: false });
      // onDelete ran for other files than those replaced: undo it, and the client's retry runs it for the right ones.
      if (!replacedAsListed(listed.data, done.replaced)) return rollBack(stopped(unfinished()));
      attempt = { answer: ok({ file, data: ran.data }), recorded: true, replaced: done.replaced };
    });
  } catch (error) {
    if (rolledBack) return attempt;
    config.logger.error(`cloudrop: the store failed to complete file ${token.id} on route "${token.route}".`, error);
    return { answer: fail(noted(storeUnavailable(), { stage: "store", cause: error })), recorded: false };
  }
  return attempt;
}
