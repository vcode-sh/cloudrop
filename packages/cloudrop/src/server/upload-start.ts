// One accepted file's ticket (spec §5.2): the multipart upload when the file needs one now, the first URLs and the
// token. And what is released when a file that was accepted could not be started.

import type { CloudropError } from "../errors.ts";
import { planUpload } from "../plan.ts";
import { type FileTicket, PARTS_PER_SIGN } from "../protocol/types.ts";
import { retryAfterOf, waitAtLeast } from "../retry-after.ts";
import type { EndpointConfig, RouteConfig, ServerConfig } from "./config.ts";
import { errorBody } from "./error-body.ts";
import { serverError, storageFailure } from "./http.ts";
import { abortContexts, uploadsEnded } from "./plugin-hooks.ts";
import type { PluginFile } from "./plugins.ts";
import { objectOptions, presignParts, presignSingle } from "./presign.ts";
import { type MultipartToken, signToken, type UploadTokenPayload } from "./token.ts";

/** A token's fields before the upload is planned: everything but what only a multipart upload has. */
export type TokenBase = Omit<UploadTokenPayload, "uploadId" | "partSize" | "deferred">;

/** One file's ticket: create the multipart upload if needed, sign the first URLs and the token. */
async function startFile(config: EndpointConfig, route: RouteConfig, base: TokenBase): Promise<FileTicket> {
  const { storage, logger } = config;
  const { signing } = config.tokenKeys;
  const expiresAt = new Date(base.exp * 1000).toISOString();
  const ticket = { id: base.id, key: base.key, expiresAt };
  // The ticket keeps the wait the storage asked for, which the 200 answers as Retry-After (M12-E5).
  const rejected = (error: CloudropError): FileTicket => {
    const failure = storageFailure(error, logger);
    return waitAtLeast({ kind: "rejected", error: errorBody(failure) }, retryAfterOf(failure));
  };
  const plan = planUpload(base.size, storage.rules, { multipartThreshold: config.multipartThreshold });
  if (plan.kind === "single") {
    const [put, token] = await Promise.all([presignSingle(storage, base, route), signToken(base, signing)]);
    return put.error ? rejected(put.error) : { kind: "single", ...ticket, token, put: put.data };
  }
  const { partSize, partCount } = plan;
  if (route.deferMultipart) {
    // No upload in the storage yet: the first /sign creates it and records it on the file's row (M14-S12).
    const token = await signToken({ ...base, partSize, deferred: true }, signing);
    return { kind: "multipart-deferred", ...ticket, token, partSize, partCount };
  }
  const created = await storage.createMultipart(base.key, objectOptions(base));
  if (created.error) return rejected(created.error);
  const token: MultipartToken = { ...base, uploadId: created.data.uploadId, partSize };
  const first = Array.from({ length: Math.min(PARTS_PER_SIGN, partCount) }, (_, index) => index + 1);
  const abort = () => storage.abortMultipart(token.key, token.uploadId);
  // A row that cannot record the upload could never abort it later: abort it now and start nothing.
  const { store, paths } = config;
  const unattached = store && paths && token.stored ? await paths.upload.attachUpload(config, store, token) : null;
  if (unattached) {
    await abort();
    return { kind: "rejected", error: errorBody(unattached) };
  }
  const [parts, signed] = await Promise.all([
    presignParts(storage, token, first, route),
    signToken(token, signing),
  ]).catch(
    // A custom driver's presignPart may throw: the upload created above must not stay open in the bucket.
    async (error: unknown) => {
      await abort();
      throw error;
    },
  );
  if (parts.error) {
    await abort();
    return rejected(parts.error);
  }
  return { kind: "multipart", ...ticket, token: signed, partSize, partCount, parts: parts.data };
}

/** A custom StorageDriver may throw: that file is rejected and released like a storage failure, and the others go on. */
export async function startFileSafely(
  config: EndpointConfig,
  route: RouteConfig,
  base: TokenBase,
): Promise<FileTicket> {
  try {
    return await startFile(config, route, base);
  } catch (error) {
    config.logger.error(`cloudrop: could not start the upload of file ${base.id} on route "${base.route}".`, error);
    return { kind: "rejected", error: errorBody(serverError()) };
  }
}

/**
 * Releases what was reserved for admitted files that were not started. Their plugins hear "rejected" for a file over
 * its quota and "failed" otherwise; a reserved row whose upload could not start ends as failed, best effort.
 */
export async function releaseUnstarted(
  config: ServerConfig,
  shared: { route: string; metadata: unknown; auth: unknown },
  unstarted: readonly PluginFile[],
  refusals: ReadonlyMap<string, CloudropError>,
): Promise<void> {
  const overQuota = unstarted.filter((file) => refusals.get(file.id)?.code === "QUOTA_EXCEEDED");
  const failed = unstarted.filter((file) => !overQuota.includes(file));
  await config.paths?.upload.endUnstarted(
    config,
    failed.filter(({ id }) => !refusals.has(id)),
  );
  await uploadsEnded(config, abortContexts(shared, overQuota, "rejected"));
  await uploadsEnded(config, abortContexts(shared, failed, "failed"));
}
