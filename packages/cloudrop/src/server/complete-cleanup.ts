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

/**
 * Routes with a custom deterministic `key` function (or routes removed since `/upload`) can reuse a key across uploads:
 * verify `cloudrop-id` matches `token.id` before deleting so a delayed refusal never deletes a newer completed file.
 * Default ULID keys are unique per upload and need no extra `HEAD`.
 */
async function checkOwnership(
  config: ServerConfig,
  token: UploadTokenPayload,
): Promise<{ owned: boolean; error?: CloudropError }> {
  const route = config.routes.get(token.route);
  if (route && route.definition.key === undefined) return { owned: true };
  const head = await config.storage.head(token.key);
  if (head.error) return { owned: false, error: head.error };
  return { owned: head.data?.metadata["cloudrop-id"] === token.id };
}

/** Ends a refused upload: cleans up after it, then the plugins release what they reserved for it. */
export async function cleanUpRefused(
  config: ServerConfig,
  refused: Refused,
  { rowEnded = false }: { rowEnded?: boolean } = {},
): Promise<Result<never>> {
  let failure: CloudropError | undefined;
  if (refused.cleanup === "delete") {
    const check = await checkOwnership(config, refused.token);
    if (check.error) failure = check.error;
    else if (check.owned) failure = (await config.storage.delete(refused.token.key)).error ?? undefined;
  }
  return finish(config, refused, failure, rowEnded);
}

/** `cleanUpRefused` for the refused files of one batch: one `deleteMany` for their objects, one answer per file. */
export async function cleanUpRefusedMany(
  config: ServerConfig,
  refused: readonly Refused[],
  { rowEnded = false }: { rowEnded?: boolean } = {},
): Promise<Result<never>[]> {
  const toDelete = refused.filter(({ cleanup }) => cleanup === "delete");
  const checks = await Promise.all(toDelete.map(({ token }) => checkOwnership(config, token)));
  const unremoved = new Map<string, CloudropError>();
  const ownedKeys = new Set<string>();
  for (const [index, one] of toDelete.entries()) {
    const check = checks[index];
    if (check?.error) unremoved.set(one.token.id, check.error);
    else if (check?.owned) ownedKeys.add(one.token.key);
  }
  const keys = [...ownedKeys];
  const removed = keys.length > 0 ? await config.storage.deleteMany(keys) : null;
  const deleteFailures = new Map(
    removed?.error
      ? keys.map((key) => [key, removed.error])
      : removed?.data.failed.map(({ key, error }) => [key, error]),
  );
  return Promise.all(
    refused.map((one) => {
      const failure =
        one.cleanup === "delete" ? (unremoved.get(one.token.id) ?? deleteFailures.get(one.token.key)) : undefined;
      return finish(config, one, failure, rowEnded);
    }),
  );
}
