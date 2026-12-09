// The route's completion callbacks (spec §5.4, M14-S5, M14-S7): `onComplete` for one file, `onCompleteBatch` for the
// files of one batch, and what each answered: a result with its JSON, a failure that keeps the file, or a refusal.

import { isCloudropError } from "../errors.ts";
import { type CompletingFile, completeContext, type Refused, refusalOf, unfinished } from "./complete-steps.ts";
import type { RouteConfig } from "./config.ts";
import { noted } from "./events.ts";
import type { Logger } from "./plugins.ts";
import type { BatchCompleteItem, BatchItemOutcome, VerifiedAttributes } from "./route-context.ts";

/** A verified file, with what the plugins' afterVerify reported of it. */
export interface CheckedFile {
  target: CompletingFile;
  attributes: VerifiedAttributes | undefined;
}

/**
 * What a callback did for one file. `json` is the result as JSON, undefined for a result JSON leaves out (undefined, a
 * function): taken once, when the callback answered, because a toJSON may answer differently the next time it runs.
 */
export type Ran = { kind: "done"; data: unknown; json: string | undefined } | Refused;

type BatchItem = BatchCompleteItem<object, unknown, unknown>;

/** One file as `onCompleteBatch` and `afterCompleteBatch` receive it. */
export function batchItem({ target, attributes }: CheckedFile): BatchItem {
  const { metadata, fileMetadata, owner } = target.token;
  // /upload checked that authorize returned a plain object; the token carries its JSON snapshot.
  const auth = owner as BatchItem["auth"];
  return { file: target.file, metadata, fileMetadata, auth, ...(attributes && { verifiedAttributes: attributes }) };
}

/** What `onCompleteBatch` answered for `count` items. Anything but one outcome per item is the route's bug, thrown. */
function readOutcomes(route: RouteConfig, given: unknown, count: number): readonly BatchItemOutcome<unknown>[] {
  const fits =
    Array.isArray(given) &&
    given.length === count &&
    // { ok: true } without data is a result of undefined, as an onComplete that returns nothing.
    given.every((one) => one?.ok === true || (one?.ok === false && isCloudropError(one.error)));
  if (fits) return given;
  throw new TypeError(
    `Route "${route.name}": onCompleteBatch must return one outcome per item, in the order given, each { ok: true, data } or { ok: false, error } with a CloudropError (it was given ${count} items).`,
  );
}

/**
 * The route's `onCompleteBatch`, once for `files`, and what it answered for each, in the order given. `threw`: it
 * threw, answered something else than one outcome per item, or gave a result JSON cannot encode (a BigInt, a cycle).
 * That fails every file as unfinished, logged, and the caller undoes what the callback wrote. `extra` is a store's `tx`.
 */
export async function runOnCompleteBatch(
  logger: Logger,
  route: RouteConfig,
  request: Request,
  files: readonly CheckedFile[],
  extra: object = {},
): Promise<{ threw: boolean; ran: Ran[] }> {
  try {
    const answered: unknown = await route.definition.onCompleteBatch?.({
      ...extra,
      request,
      items: files.map(batchItem),
    });
    const ran = readOutcomes(route, answered, files.length).map(
      (outcome): Ran =>
        outcome.ok
          ? { kind: "done", data: outcome.data, json: JSON.stringify(outcome.data) }
          : refusalOf(outcome.error, "onCompleteBatch", logger),
    );
    return { threw: false, ran };
  } catch (error) {
    logger.error(`cloudrop: onCompleteBatch failed for route "${route.name}".`, error);
    return { threw: true, ran: files.map(() => ({ kind: "failed", error: noted(unfinished(), { cause: error }) })) };
  }
}

/**
 * The route's `onComplete` for one file. A route with `onCompleteBatch` and no `onComplete` gets the file as a batch
 * of one. A CloudropError it returns refuses the file, as `refusalOf` judges it. A throw, or a result JSON cannot
 * encode, is logged and answered as unfinished: encoded here, not when the answer is sent, so the failure is reported
 * as the callback's. `extra` is a store's `tx`.
 */
export async function runOnComplete(logger: Logger, file: CheckedFile, extra: object = {}): Promise<Ran> {
  const { route, request } = file.target;
  const { onComplete, onCompleteBatch } = route.definition;
  if (!onComplete && onCompleteBatch) {
    const [ran] = (await runOnCompleteBatch(logger, route, request, [file], extra)).ran;
    return ran as Ran;
  }
  let data: unknown;
  try {
    data = await onComplete?.({ ...completeContext(file.target, file.attributes), ...extra });
  } catch (error) {
    logger.error(`cloudrop: onComplete failed for route "${route.name}".`, error);
    return { kind: "failed", error: noted(unfinished(), { cause: error }) };
  }
  if (isCloudropError(data)) return refusalOf(data, "onComplete", logger);
  try {
    return { kind: "done", data, json: JSON.stringify(data) };
  } catch (error) {
    logger.error(
      `cloudrop: onComplete for route "${route.name}" returned a value JSON cannot encode (a BigInt or a cycle).`,
      error,
    );
    return { kind: "failed", error: noted(unfinished(), { cause: error }) };
  }
}
