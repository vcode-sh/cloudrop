// The steps both /complete paths share once the bucket holds the upload: the file the client is sent, the plugins'
// afterVerify, onComplete's context, and onComplete itself with its result as JSON.

import { CloudropError, fail, ok, type Result } from "../errors.ts";
import type { UploadedFile } from "../protocol/types.ts";
import { encodeKeyPath } from "../storage/sigv4.ts";
import type { Verdict } from "./complete-verify.ts";
import type { RouteConfig, ServerConfig } from "./config.ts";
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

/**
 * afterVerify on every plugin. A refusal is rebuilt as /complete may send it (M12-R31). A non-retryable one discards
 * the object. A retryable one, a code /complete cannot send, and a throw keep it: "not now" and a plugin's bug are no
 * verdict on the file, and the client's retry completes it (M12-R30).
 */
export async function checkAfterVerify(
  request: Request,
  config: ServerConfig,
  { token, route, file }: { token: UploadTokenPayload; route: RouteConfig; file: UploadedFile },
): Promise<Verdict> {
  const { metadata, fileMetadata, owner: auth } = token;
  let refused: CloudropError | undefined;
  try {
    const { storage } = config;
    const context = { request, route: route.name, accept: route.accept, file, metadata, fileMetadata, auth, storage };
    refused = await runAfterVerify(config.plugins, context);
  } catch (error) {
    config.logger.error(`cloudrop: a plugin's afterVerify failed for route "${route.name}".`, error);
    return { kind: "failed", error: unfinished() };
  }
  if (!refused) return { kind: "verified" };
  const answer = completeRefusal(refused, "a plugin's afterVerify", config.logger);
  // A changed code is the generic 500 for a code /complete cannot send, already logged: kept, as after a throw.
  const kept = answer.retryable || answer.code !== refused.code;
  return kept ? { kind: "failed", error: answer } : { kind: "refused", error: answer, cleanup: "delete" };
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
  request: Request,
  token: UploadTokenPayload,
  file: UploadedFile,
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

/**
 * The route's onComplete, when it has one, and its result as JSON: `json` is undefined for a result JSON leaves out
 * (undefined, a function). A throw, or a result JSON cannot encode, is logged and answered as unfinished: encoded here,
 * not when the answer is sent, so the failure is reported as onComplete's.
 */
export async function runOnComplete(
  logger: Logger,
  route: RouteConfig,
  context: CompletionFields,
): Promise<Result<{ data: unknown; json: string | undefined }>> {
  const { onComplete } = route.definition;
  let data: unknown;
  try {
    data = await onComplete?.(context);
  } catch (error) {
    logger.error(`cloudrop: onComplete failed for route "${route.name}".`, error);
    return fail(unfinished());
  }
  try {
    return ok({ data, json: JSON.stringify(data) });
  } catch (error) {
    logger.error(
      `cloudrop: onComplete for route "${route.name}" returned a value JSON cannot encode (a BigInt or a cycle).`,
      error,
    );
    return fail(unfinished());
  }
}
