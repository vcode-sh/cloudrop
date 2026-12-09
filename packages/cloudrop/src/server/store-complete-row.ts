// A stored file's completion, step by step (M5 spec §5.5), for `/complete` and `/complete-batch` alike: what its row
// says before any storage call, what a failure and a refusal do to the row, the attempt once the file is verified, and
// the route's after-hook.

import { type CloudropError, fail } from "../errors.ts";
import { batchItem, type CheckedFile } from "./complete-callbacks.ts";
import { cleanUpRefused } from "./complete-cleanup.ts";
import { type CompletingFile, completeContext } from "./complete-steps.ts";
import type { Cleanup } from "./complete-verify.ts";
import type { RouteConfig, ServerConfig } from "./config.ts";
import { type Completed, factsOf, noted } from "./events.ts";
import { removeDeleted } from "./leftovers.ts";
import { nowSeconds } from "./presign.ts";
import type { CloudropStore, FileRecord } from "./store.ts";
import { fileCalls } from "./store-calls.ts";
import {
  type Answer,
  type Attempt,
  type Completion,
  claimAnswer,
  inTransaction,
  settled,
  withLease,
} from "./store-complete-attempt.ts";
import { expirePending } from "./store-expire.ts";
import { uploadExpired, withRowUpload } from "./token.ts";

type Store = CloudropStore<unknown>;

/** A file this request completed, for the route's after-hook: with the `data` the client is sent. */
export type Recorded = CheckedFile & { data: unknown };

/** One stored file's completion as answered; `recorded` when this request recorded it. */
export interface Settled extends Completed {
  recorded?: Recorded;
}

export const answered = ({ owner }: Completion, answer: Answer): Settled => ({
  answer,
  owner,
  replayed: !answer.error,
});

/** The answer the row gives before any storage call, or null when the upload may be completed now. */
function answerFromRow(record: FileRecord | null, { token, file, config }: Completion): Answer | null {
  const claimLive =
    record?.status === "completing" && record.claimedAt.getTime() + config.completionLeaseMs >= Date.now();
  const open = record?.status === "pending" || (record?.status === "completing" && !claimLive);
  if (!open) return settled(record, file);
  return nowSeconds() >= token.exp ? fail(uploadExpired()) : null;
}

/**
 * What the row says of a file before any storage call: its answer, when the row settles it, or the completion to go on
 * with. A pending row whose retry window has passed ends here, as expired (M14-S10).
 */
export async function openRow(
  config: ServerConfig,
  store: Store,
  target: CompletingFile,
  record: FileRecord | null,
): Promise<Completion | Settled> {
  // A deferred token's upload id is on the row.
  const token = withRowUpload(target.token, record);
  const calls = fileCalls(store, config.logger, token);
  const completion: Completion = { ...target, token, config, calls, owner: record?.owner ?? null };
  let early = answerFromRow(record, completion);
  const overdue = record?.status === "pending" && (record.confirmRetryUntil?.getTime() ?? Infinity) < Date.now();
  if (!early && overdue) {
    const ended = await expirePending(config, store, token.id, token.owner);
    // A row another request took meanwhile answers as it now stands.
    early = ended.error ? ended : settled(ended.data.record, completion.file);
  }
  if (early?.error) noted(early.error, { stage: "row" });
  return early ? answered(completion, early) : completion;
}

/**
 * A failed attempt leaves the row open, and the first one starts the route's retry window (M14-S10). Every failure
 * counts but `busy`, which is another request's completion and no failure of the file.
 */
export async function keptOpen(completion: Completion, error: CloudropError): Promise<Settled> {
  const window = completion.route.confirmationRetryWindowMs;
  // A failed write of the deadline is logged by the call: the next failure sets it.
  if (window !== null && !factsOf(error).busy) await completion.calls.retryUntil(window);
  return answered(completion, fail(error));
}

/**
 * A refusal takes the row first: only a refusal that ended it may delete the object (M5 spec §5.5 step 4). It claims
 * the row as a completion would, so it takes a pending row and one a stopped request left `completing` past its
 * lease, and is told `busy` while another request's claim is live (M11-R138); then it ends the row it holds. Null: the
 * row is rejected, and what the upload left is the caller's to remove. Otherwise the answer of a row it could not end.
 */
export async function endRefused({ calls, config, file }: Completion): Promise<Answer | null> {
  const claimed = await calls.claim(crypto.randomUUID(), config.completionLeaseMs);
  if (claimed.error) return claimed;
  if (claimed.data.kind !== "claimed") return claimAnswer(claimed.data, file);
  const ended = await calls.end("completing", "rejected");
  if (ended.error) return ended;
  return ended.data.changed ? null : settled(ended.data.record, file);
}

/** The row then decides, so a failed delete is left to the sweep's cleanup pass and the refusal is answered. */
export async function refuse(
  completion: Completion,
  refusal: { error: CloudropError; cleanup: Cleanup },
): Promise<Settled> {
  const { config, token } = completion;
  const kept = await endRefused(completion);
  return answered(completion, kept ?? (await cleanUpRefused(config, { token, ...refusal }, { rowEnded: true })));
}

/**
 * After a replacing completion is recorded: the replaced files' objects, removed one at a time. A failure is logged and
 * left to the sweep, whose cleanup pass finds the row deleted and not cleaned.
 */
async function removeReplaced(config: ServerConfig, store: Store, replaced: readonly FileRecord[]): Promise<void> {
  for (const record of replaced) await removeDeleted(config, store, record, "replaced");
}

/** A verified file's completion on its row, to its end: recorded, kept open for a retry, or refused. */
export async function completeVerified(completion: Completion, store: Store): Promise<Settled> {
  const { config } = completion;
  const attempt: Attempt = store.transaction
    ? await inTransaction(completion, store.transaction.bind(store))
    : await withLease(completion, store);
  if (attempt.recorded) {
    await removeReplaced(config, store, attempt.replaced);
    const recorded = { target: completion, attributes: completion.attributes, data: attempt.answer.data?.data };
    return { ...answered(completion, attempt.answer), replayed: false, recorded };
  }
  if (attempt.refused) return refuse(completion, { error: attempt.refused, cleanup: "delete" });
  return attempt.answer.error ? keptOpen(completion, attempt.answer.error) : answered(completion, attempt.answer);
}

/**
 * The route's after-hook for the files a request completed. Best effort and at most once per file: a throw is logged
 * and the answers stand. Each endpoint calls its own hook when the route has both, `afterComplete` per file for a
 * `/complete` and `afterCompleteBatch` once for a `/complete-batch`; a route with one of them gets that one (M14-S7).
 */
export async function runAfterComplete(
  config: ServerConfig,
  route: RouteConfig,
  recorded: readonly Recorded[],
  batch: boolean,
): Promise<void> {
  const { afterComplete, afterCompleteBatch } = route.definition;
  const [first] = recorded;
  if (!first) return;
  // One hook's throw never stops the next file's.
  const safely = async (run: () => unknown) => {
    try {
      await run();
    } catch (error) {
      config.logger.error(`cloudrop: afterComplete failed for route "${route.name}".`, error);
    }
  };
  if (batch ? afterCompleteBatch : !afterComplete) {
    const items = recorded.map((one) => ({ ...batchItem(one), data: one.data }));
    await safely(() => afterCompleteBatch?.({ request: first.target.request, items }));
    return;
  }
  for (const { target, attributes, data } of recorded) {
    await safely(() => afterComplete?.({ ...completeContext(target, attributes), data }));
  }
}
