// The steps every completion shares once its token is read, with or without a store, one file or a batch: the file
// the client is sent, verification with the plugins' afterVerify, and the context its callbacks receive. The callbacks
// themselves are in complete-callbacks.ts.

import { CloudropError } from "../errors.ts";
import type { UploadedFile } from "../protocol/types.ts";
import { encodeKeyPath } from "../storage/sigv4.ts";
import { type Cleanup, type Verdict, verifyUpload } from "./complete-verify.ts";
import type { RouteConfig, ServerConfig } from "./config.ts";
import { type CompleteStage, noted } from "./events.ts";
import { serverError } from "./http.ts";
import { runAfterVerify } from "./plugin-hooks.ts";
import type { Logger } from "./plugins.ts";
import { completeRefusal } from "./refusal.ts";
import type { VerifiedAttributes } from "./route-context.ts";
import type { UploadTokenPayload } from "./token.ts";

/** The object is verified and kept; a retried /complete verifies it again and reruns the hooks (spec §5.4). */
export const unfinished = (): CloudropError =>
  new CloudropError(
    "SERVER_ERROR",
    "The file was uploaded, but the server could not finish processing it. Try again in a moment.",
    { retryable: true },
  );

export function uploadedFile(config: ServerConfig, token: UploadTokenPayload, route: RouteConfig): UploadedFile {
  const { id, key, name, size, type } = token;
  const url = route.visibility === "public" ? `${config.storage.publicUrl}/${encodeKeyPath(key)}` : null;
  return { id, key, name, size, type, url };
}

/** One file as every step of its completion knows it. */
export interface CompletingFile {
  request: Request;
  token: UploadTokenPayload;
  route: RouteConfig;
  file: UploadedFile;
}

/** A hook's refusal as judged: "failed" keeps the file for a retry, "refused" ends the upload. */
export type Refused = { kind: "failed"; error: CloudropError } | { kind: "refused"; error: CloudropError };

/**
 * What a refusal a hook returned does to the file, rebuilt as /complete may send it (M12-R31). One that is not
 * retryable discards the object. A retryable one, and a code /complete cannot send, keep it: "not now" and a hook's bug
 * are no verdict on the file, and the client's retry completes it (M12-R30). A changed code is the generic 500 for a
 * code /complete cannot send, already logged.
 */
export function refusalOf(refused: CloudropError, source: string, logger: Logger): Refused {
  const error = completeRefusal(refused, source, logger);
  return error.retryable || error.code !== refused.code ? { kind: "failed", error } : { kind: "refused", error };
}

/** afterVerify on every plugin: a refusal as `refusalOf` judges it, or what the plugins reported of the file. */
async function checkAfterVerify(
  config: ServerConfig,
  { request, token, route, file }: CompletingFile,
  firstBytes: Uint8Array | undefined,
): Promise<Verdict> {
  const { metadata, fileMetadata, owner: auth } = token;
  const { storage } = config;
  const context = { request, route: route.name, accept: route.accept, file, metadata, fileMetadata, auth, storage };
  try {
    // Only when the server read them: a plugin that finds none reads them itself.
    const checked = await runAfterVerify(config.plugins, firstBytes ? { ...context, firstBytes } : context);
    if (!checked.refused) return { kind: "verified", attributes: checked.attributes };
    const judged = refusalOf(checked.refused, "a plugin's afterVerify", config.logger);
    return judged.kind === "refused" ? { ...judged, cleanup: "delete" } : judged;
  } catch (error) {
    config.logger.error(`cloudrop: a plugin's afterVerify failed for route "${route.name}".`, error);
    return { kind: "failed", error: noted(unfinished(), { cause: error }) };
  }
}

const staged = (verdict: Verdict, stage: CompleteStage): Verdict =>
  verdict.kind === "verified" ? verdict : { ...verdict, error: noted(verdict.error, { stage }) };

/** What the bucket holds against the token, then the plugins' afterVerify. No row is held and nothing is deleted. */
export async function verifyFile(config: ServerConfig, target: CompletingFile): Promise<Verdict> {
  const stored = await verifyUpload(config, target.token);
  if (stored.kind !== "verified") return staged(stored, "verify");
  return staged(await checkAfterVerify(config, target, stored.firstBytes), "after_verify");
}

/** The files of a batch by what verifying them found, each list in the files' order. */
export interface Verified<T extends CompletingFile> {
  verified: { target: T; attributes: VerifiedAttributes | undefined }[];
  /** Nothing to clean up: the client retries, uploads again, or is told why. */
  failed: { target: T; error: CloudropError }[];
  /** These uploads are over: the caller cleans up after them. */
  refused: { target: T; error: CloudropError; cleanup: Cleanup }[];
}

/**
 * `verifyFile` for the files of a batch, at most `verifyConcurrency` at once. A throw, which a hand-written storage
 * driver may do, fails that file alone, as it fails a `/complete`.
 */
export async function verifyFiles<T extends CompletingFile>(
  config: ServerConfig,
  files: readonly T[],
): Promise<Verified<T>> {
  const verdicts: Verdict[] = [];
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const index = next++;
      const file = files[index] as T;
      verdicts[index] = await verifyFile(config, file).catch((error: unknown): Verdict => {
        config.logger.error(`cloudrop: could not verify file ${file.token.id} on route "${file.route.name}".`, error);
        return { kind: "failed", error: noted(serverError(), { stage: "verify", cause: error }) };
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(config.verifyConcurrency, files.length) }, worker));
  const sorted: Verified<T> = { verified: [], failed: [], refused: [] };
  for (const [index, target] of files.entries()) {
    const verdict = verdicts[index] as Verdict;
    if (verdict.kind === "verified") sorted.verified.push({ target, attributes: verdict.attributes });
    else if (verdict.kind === "failed") sorted.failed.push({ target, error: verdict.error });
    else sorted.refused.push({ target, error: verdict.error, cleanup: verdict.cleanup });
  }
  return sorted;
}

/** The fields cloudrop sets on every completion context; the authorize JSON's own fields sit beside them. */
export interface CompletionFields {
  request: Request;
  file: UploadedFile;
  metadata: unknown;
  fileMetadata?: unknown;
  verifiedAttributes?: VerifiedAttributes;
}

/**
 * `verifiedAttributes` is what the plugins' afterVerify reported for this file, when any did. The two fields 1.1 added
 * are set only when there is a value: a 1.0 route that spreads the rest of its context gets the keys it always got
 * (M14-F9).
 */
export function completeContext(
  { request, token, file }: CompletingFile,
  verifiedAttributes?: VerifiedAttributes,
): CompletionFields {
  const { metadata, fileMetadata } = token;
  return {
    // /upload checked that authorize returned a plain object; the token carries its JSON snapshot.
    ...(token.owner as object),
    request,
    file,
    metadata,
    ...(fileMetadata !== undefined && { fileMetadata }),
    ...(verifiedAttributes && { verifiedAttributes }),
  };
}
