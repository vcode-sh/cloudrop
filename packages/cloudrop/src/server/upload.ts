// POST /upload (spec §5): bounds, metadata, authorize, policy, plugins, admit, then one ticket per file. Nothing is
// signed before authorize has passed and the policy has accepted the file.

import { CloudropError, fail, ok, type Result } from "../errors.ts";
import { planUpload } from "../plan.ts";
import { type FileTicket, PARTS_PER_SIGN, type UploadResponse } from "../protocol/types.ts";
import { retryAfterOf, waitAtLeast } from "../retry-after.ts";
import type { EndpointConfig, EndpointInput, RouteConfig, ServerConfig } from "./config.ts";
import { errorBody } from "./error-body.ts";
import { emit } from "./events.ts";
import { serverError, storageFailure } from "./http.ts";
import { abortContexts, uploadsEnded } from "./plugin-hooks.ts";
import type { PluginFile } from "./plugins.ts";
import { nowSeconds, objectOptions, presignParts, presignSingle } from "./presign.ts";
import { validateFileMetadata, validateMetadata } from "./schema.ts";
import { type MultipartToken, signToken, type UploadTokenPayload } from "./token.ts";
import { admitFiles, readAuth } from "./upload-admission.ts";
import { accountChanged, prepareFile, readRequest } from "./upload-request.ts";

type TokenBase = Omit<UploadTokenPayload, "uploadId" | "partSize" | "deferred">;

const isFile = (file: PluginFile | CloudropError): file is PluginFile => !(file instanceof CloudropError);
/** A refused file's ticket. It keeps the wait a refusal such as `rateLimited()` asks for, which the 200 answers. */
const rejected = (error: CloudropError): FileTicket =>
  waitAtLeast({ kind: "rejected", error: errorBody(error) }, retryAfterOf(error));

/** One file's ticket: create the multipart upload if needed, sign the first URLs and the token. */
async function startFile(config: EndpointConfig, route: RouteConfig, base: TokenBase): Promise<FileTicket> {
  const { storage, logger } = config;
  const { signing } = config.tokenKeys;
  const ticket = { id: base.id, key: base.key, expiresAt: new Date(base.exp * 1000).toISOString() };
  const storageRejected = (error: CloudropError): FileTicket => rejected(storageFailure(error, logger));
  const plan = planUpload(base.size, storage.rules, {
    multipartThreshold: route.multipartThreshold ?? config.multipartThreshold,
  });
  if (plan.kind === "single") {
    const [put, token] = await Promise.all([presignSingle(storage, base, route), signToken(base, signing)]);
    return put.error ? storageRejected(put.error) : { kind: "single", ...ticket, token, put: put.data };
  }
  const { partSize, partCount } = plan;
  if (route.deferMultipart) {
    // No upload in the storage yet: the first /sign creates it and records it on the file's row (M14-S12).
    const token = await signToken({ ...base, partSize, deferred: true }, signing);
    return { kind: "multipart-deferred", ...ticket, token, partSize, partCount };
  }
  const created = await storage.createMultipart(base.key, objectOptions(base));
  if (created.error) return storageRejected(created.error);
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
    return storageRejected(parts.error);
  }
  return { kind: "multipart", ...ticket, token: signed, partSize, partCount, parts: parts.data };
}

/** A custom StorageDriver may throw: that file is rejected and released like a storage failure, and the others go on. */
async function startFileSafely(config: EndpointConfig, route: RouteConfig, base: TokenBase): Promise<FileTicket> {
  try {
    return await startFile(config, route, base);
  } catch (error) {
    config.logger.error(`cloudrop: could not start the upload of file ${base.id} on route "${base.route}".`, error);
    return { kind: "rejected", error: errorBody(serverError()) };
  }
}

/**
 * Releases what was reserved for admitted files that were not started. Policy refusals (quota exceeded, account
 * erasing) report "rejected"; storage or store failures report "failed", and reserved rows that failed to start end as
 * failed, best effort.
 */
async function releaseUnstarted(
  config: ServerConfig,
  shared: { route: string; metadata: unknown; auth: unknown },
  unstarted: readonly PluginFile[],
  refusals: ReadonlyMap<string, CloudropError>,
): Promise<void> {
  const isPolicyRefusal = (file: PluginFile) => {
    const code = refusals.get(file.id)?.code;
    return code === "QUOTA_EXCEEDED" || code === "FORBIDDEN";
  };
  const policyRefused = unstarted.filter(isPolicyRefusal);
  const failed = unstarted.filter((file) => !isPolicyRefusal(file));
  await config.paths?.upload.endUnstarted(
    config,
    failed.filter(({ id }) => !refusals.has(id)),
  );
  await uploadsEnded(config, abortContexts(shared, policyRefused, "rejected"));
  await uploadsEnded(config, abortContexts(shared, failed, "failed"));
}

export async function handleUpload({ request, body, config }: EndpointInput): Promise<Result<UploadResponse>> {
  const startedAt = Date.now();
  const parsed = readRequest(body, config);
  if (parsed.error) return parsed;
  const { route, files } = parsed.data;
  const validated = await validateMetadata(route.definition.metadata, parsed.data.metadata);
  if (validated.error) return validated;
  const { value: metadata, json: metadataJson } = validated.data;
  const answered = readAuth(route.name, await route.definition.authorize({ request, metadata }), config.logger);
  if (answered.error) return answered;
  const { auth, ownerJson } = answered.data;
  const owner: unknown = JSON.parse(ownerJson);
  // Plugin hooks see the same snapshot as onComplete, never the live object (M12-T5), in a copy of their own.
  const pluginAuth: unknown = config.plugins.length > 0 ? JSON.parse(ownerJson) : owner;
  const signedMetadata: unknown = metadataJson === undefined ? undefined : JSON.parse(metadataJson);
  // Each file's own metadata is judged alone: a file that fails its schema is refused, and the others go on (M14-S1).
  const own = await Promise.all(files.map((file) => validateFileMetadata(route, file.metadata)));
  const prepared = files.map(
    (file, index) =>
      own[index]?.error ?? prepareFile(route, file, { request, metadata, auth, fileMetadata: own[index]?.data?.value }),
  );
  // The JSON taken when the schema answered is what the token and the row carry, as for the request's metadata.
  const ownJson = new Map(prepared.flatMap((file, index) => (isFile(file) ? [[file.id, own[index]?.data?.json]] : [])));
  const accepted = prepared.filter(isFile);
  const { store, paths } = config;
  // Like prefix, a bad owner is the route's bug, found before any plugin reserves anything.
  const rowOwner =
    paths && accepted.length > 0 ? await paths.upload.readOwner(route, { ...auth, request, metadata }) : null;
  // Only an owner a store records can be compared: without one the header is ignored.
  const changed = rowOwner === null ? null : accountChanged(request, rowOwner);
  if (changed) return fail(changed);
  const admission = await admitFiles(config, { route, request, metadata, auth, pluginAuth, files: accepted });
  if (admission.error) return admission;
  const turnedAway = admission.data;
  const admitted = accepted.filter((file) => !turnedAway.has(file.id));
  const exp = nowSeconds() + route.tokenTtlSeconds;
  const unreserved =
    (await paths?.upload.reserveFiles(config, {
      route,
      owner: rowOwner,
      files: admitted,
      metadataJson,
      fileMetadataJson: ownJson,
      exp,
      requestKey: parsed.data.idempotencyKey,
    })) ?? new Map<string, CloudropError>();
  const started = await Promise.all(
    admitted.map((file): FileTicket | Promise<FileTicket> => {
      const refused = unreserved.get(file.id);
      if (refused) return rejected(refused);
      const fileJson = ownJson.get(file.id);
      return startFileSafely(config, route, {
        v: 1,
        route: route.name,
        id: file.id,
        key: file.key,
        name: file.name,
        size: file.size,
        type: file.type,
        owner,
        metadata: signedMetadata,
        ...(fileJson !== undefined && { fileMetadata: JSON.parse(fileJson) as unknown }),
        exp,
        ...(store && { stored: true as const }),
      });
    }),
  );
  const byId = new Map(admitted.map((file, index) => [file.id, started[index] as FileTicket]));
  const tickets = prepared.map((file) =>
    isFile(file) ? (byId.get(file.id) ?? rejected(turnedAway.get(file.id) as CloudropError)) : rejected(file),
  );
  // Files that were admitted but could not be started: release what plugins and the store reserved for them.
  const shared = { route: route.name, metadata, auth: pluginAuth };
  const unstarted = admitted.filter((file) => byId.get(file.id)?.kind === "rejected");
  await releaseUnstarted(config, shared, unstarted, unreserved);
  // The plugins a refused file had passed were told when it was refused; onEvent hears of it here (M14-S8).
  for (const fileId of turnedAway.keys()) {
    emit(config, { type: "upload.aborted", route: route.name, fileId, reason: "rejected" });
  }
  const rejectedCount = tickets.filter((ticket) => ticket.kind === "rejected").length;
  emit(config, {
    type: "upload.started",
    route: route.name,
    owner: rowOwner,
    acceptedCount: tickets.length - rejectedCount,
    rejectedCount,
    durationMs: Date.now() - startedAt,
  });
  // A retryable storage failure carries a wait, and so may a refusal of one file. The client waits out the longest.
  return ok(waitAtLeast({ files: tickets }, Math.max(0, ...tickets.map(retryAfterOf))));
}
