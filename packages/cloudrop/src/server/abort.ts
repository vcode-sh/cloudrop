// POST /abort (spec §5.5): the user cancelled, or the client cleans up a failed upload (M3-S15). An expired token
// still aborts what never finished. Without a store it never deletes a stored file once the token has expired, or when
// the client sends `keep` (M3-U94): it cannot tell an upload that landed from one /complete accepted. With a store, the
// file's row decides (M5 spec §5.6), `keep` or not.

import { fail, ok, type Result } from "../errors.ts";
import { invalidInput, isPlainObject } from "../input.ts";
import { type AbortBatchResponse, type AbortResponse, MAX_BATCH_TOKENS } from "../protocol/types.ts";
import type { EndpointConfig, EndpointInput } from "./config.ts";
import { storageFailure } from "./http.ts";
import { uploadsEnded } from "./plugin-hooks.ts";
import { nowSeconds } from "./presign.ts";
import type { FileRecordStatus } from "./store.ts";
import { isMultipart, type UploadTokenPayload, withRowUpload } from "./token.ts";
import { readToken, tokenAbortContexts } from "./token-request.ts";

/** Ended rows whose upload may have left something in the bucket: cleaning up again is harmless. */
const UNFINISHED: ReadonlySet<FileRecordStatus> = new Set(["aborted", "rejected", "failed", "expired"]);

/**
 * Aborts the multipart upload and deletes this upload's own object (never another writer's), then tells the plugins.
 * `keepStored`: an object that landed is kept with every reservation instead.
 */
async function abortAndDelete(
  config: EndpointConfig,
  token: UploadTokenPayload,
  keepStored: boolean,
  notify: boolean,
): Promise<Result<AbortResponse>> {
  const { storage, logger } = config;
  // A deferred multipart upload that never got an uploadId never had any URL signed: zero bucket calls needed.
  if (token.deferred && !isMultipart(token)) {
    if (notify) await uploadsEnded(config, tokenAbortContexts(token, "aborted"));
    return ok({ id: token.id });
  }
  if (isMultipart(token)) {
    const aborted = await storage.abortMultipart(token.key, token.uploadId);
    if (aborted.error) return fail(storageFailure(aborted.error, logger));
  }
  const head = await storage.head(token.key);
  if (head.error) return fail(storageFailure(head.error, logger));
  if (head.data?.metadata["cloudrop-id"] === token.id) {
    if (keepStored) return ok({ id: token.id });
    const removed = await storage.delete(token.key);
    if (removed.error) return fail(storageFailure(removed.error, logger));
  }
  if (notify) await uploadsEnded(config, tokenAbortContexts(token, "aborted"));
  return ok({ id: token.id });
}

/** Aborts one verified token, ending its store row first when present. */
async function abortToken(
  config: EndpointConfig,
  token: UploadTokenPayload,
  keep: boolean,
): Promise<Result<AbortResponse>> {
  // A single PUT may have landed, and a multipart upload may have completed: without a row, this upload's own object
  // is deleted only while the token is valid, and never when the client asked to keep it, since nothing here can tell
  // whether onComplete ran.
  const { store, paths } = config;
  if (!store || !paths || !token.stored) {
    return abortAndDelete(config, token, keep || nowSeconds() >= token.exp, true);
  }
  const ended = await paths.calls.fileCalls(store, config.logger, token).end("pending", "aborted");
  if (ended.error) return ended;
  const { changed, record } = ended.data;
  // A completed or completing file is kept, and so is anything the sweep has already settled (cleaned_at): a
  // completion it ended as failed keeps its object, which its onComplete may have recorded.
  const unfinished = changed || (record !== null && UNFINISHED.has(record.status) && record.cleanedAt === null);
  // A deferred token carries no upload id: the row has it once a /sign created the upload (M14-S12).
  const resolved = withRowUpload(token, record);
  if (!unfinished) return ok({ id: token.id });
  // Rows already ended as rejected/expired/failed emitted their true reason when they ended: never re-emit "aborted".
  // A revoked row (status === "aborted" without prior plugin call) still notifies onAbort("aborted").
  const notify = changed || record?.status === "aborted";
  const done = await abortAndDelete(config, resolved, false, notify);
  // A never-signed deferred upload can never have a leftover object, so mark it cleaned now to save a future sweep HEAD.
  if (!done.error && changed && token.deferred && !isMultipart(resolved)) {
    await store.cleaned(token.id, new Date()).catch(() => {});
  }
  return done;
}

export async function handleAbort({ body, config }: EndpointInput): Promise<Result<AbortResponse>> {
  // No route lookup: cleaning up must still work after a deploy removed or renamed the token's route.
  const verified = await readToken(body, config, { allowExpired: true });
  if (verified.error) return verified;
  // `keep` can only narrow what the token allows, and only without a row (M3-U94): a pending row proves no completion
  // committed, so a stored token's row decides as for a plain /abort.
  const keep = isPlainObject(body) ? body.keep : undefined;
  if (keep !== undefined && typeof keep !== "boolean") {
    return fail(invalidInput('keep must be true or false. Send { "token": "...", "keep": true }, or leave keep out.'));
  }
  return abortToken(config, verified.data, keep === true);
}

/** POST /abort-batch: aborts 1..MAX_BATCH_TOKENS uploads in one call with bounded concurrency. */
export async function handleAbortBatch({ body, config }: EndpointInput): Promise<Result<AbortBatchResponse>> {
  const tokens = isPlainObject(body) ? body.tokens : undefined;
  if (!Array.isArray(tokens) || tokens.length < 1 || tokens.length > MAX_BATCH_TOKENS) {
    return fail(invalidInput(`Send the upload tokens as { "tokens": [...] }, 1 to ${MAX_BATCH_TOKENS} of them.`));
  }
  const keep = isPlainObject(body) ? body.keep : undefined;
  if (keep !== undefined && typeof keep !== "boolean") {
    return fail(invalidInput('keep must be true or false. Send { "tokens": [...], "keep": true }, or leave keep out.'));
  }
  const verified = await Promise.all(tokens.map((token) => readToken({ token }, config, { allowExpired: true })));
  const unique = new Map<string, UploadTokenPayload>();
  for (const read of verified) {
    if (!read.error && !unique.has(read.data.id)) unique.set(read.data.id, read.data);
  }
  const list = [...unique.values()];
  const ids: string[] = [];
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const token = list[next++] as UploadTokenPayload;
      const done = await abortToken(config, token, keep === true);
      if (!done.error) ids.push(done.data.id);
    }
  };
  await Promise.all(Array.from({ length: Math.min(config.verifyConcurrency, list.length) }, worker));
  return ok({ ids });
}
