// What ends a refused upload (spec §5.4): its object or its multipart upload is removed, then the plugins and onEvent
// are told. One file of a `/complete`, or several of a `/complete-batch`, whose objects go in one `deleteMany`.

import { type CloudropError, fail, type Result } from "../errors.ts";
import type { Cleanup } from "./complete-verify.ts";
import type { ServerConfig } from "./config.ts";
import { factsOf, noted } from "./events.ts";
import { storageFailure } from "./http.ts";
import { uploadsEnded } from "./plugin-hooks.ts";
import { isMultipart, type UploadTokenPayload } from "./token.ts";
import { tokenAbortContexts } from "./token-request.ts";

export interface Refused {
  token: UploadTokenPayload;
  error: CloudropError;
  cleanup: Cleanup;
}

/**
 * The refusal's answer once its object was removed, or could not be (`unremoved`). When the delete failed, the object
 * is kept with its reservation and the client retries: the retry checks the object again and discards it then. With
 * `rowEnded` (a store's row already says `rejected`) no retry can reach the object, so the failure is logged, the
 * refusal stands, and the sweep's cleanup pass deletes the object later.
 */
async function finish(
  config: ServerConfig,
  { token, error, cleanup }: Refused,
  unremoved: CloudropError | undefined,
  rowEnded: boolean,
): Promise<Result<never>> {
  const { storage, logger } = config;
  // The failed delete is answered as the step that refused the file.
  if (unremoved && !rowEnded) return fail(noted(storageFailure(unremoved, logger), { stage: factsOf(error).stage }));
  if (unremoved) {
    logger.error(
      `cloudrop: could not delete the refused file ${token.id} on route "${token.route}". The sweep's cleanup pass will delete it.`,
      unremoved,
    );
  }
  if (cleanup === "abort" && isMultipart(token)) {
    const aborted = await storage.abortMultipart(token.key, token.uploadId);
    if (aborted.error) {
      logger.error(
        `cloudrop: could not abort the collided upload of file ${token.id} on route "${token.route}".`,
        aborted.error,
      );
    }
  }
  await uploadsEnded(config, tokenAbortContexts(token, "rejected"));
  return fail(error);
}

/** Ends a refused upload: cleans up after it, then the plugins release what they reserved for it. */
export async function cleanUpRefused(
  config: ServerConfig,
  refused: Refused,
  { rowEnded = false }: { rowEnded?: boolean } = {},
): Promise<Result<never>> {
  const removed = refused.cleanup === "delete" ? await config.storage.delete(refused.token.key) : null;
  return finish(config, refused, removed?.error ?? undefined, rowEnded);
}

/** `cleanUpRefused` for the refused files of one batch: one `deleteMany` for their objects, one answer per file. */
export async function cleanUpRefusedMany(
  config: ServerConfig,
  refused: readonly Refused[],
  { rowEnded = false }: { rowEnded?: boolean } = {},
): Promise<Result<never>[]> {
  const keys = refused.filter(({ cleanup }) => cleanup === "delete").map(({ token }) => token.key);
  const removed = keys.length > 0 ? await config.storage.deleteMany(keys) : null;
  const unremoved = new Map(
    removed?.error
      ? keys.map((key) => [key, removed.error])
      : removed?.data.failed.map(({ key, error }) => [key, error]),
  );
  const answers: Result<never>[] = [];
  for (const one of refused) {
    const failure = one.cleanup === "delete" ? unremoved.get(one.token.key) : undefined;
    answers.push(await finish(config, one, failure, rowEnded));
  }
  return answers;
}
