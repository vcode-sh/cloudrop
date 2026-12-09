// POST /upload (spec §5): bounds, metadata, authorize, policy, plugins, admit, then one ticket per file. Nothing is
// signed before authorize has passed and the policy has accepted the file.

import { CloudropError, fail, ok, type Result } from "../errors.ts";
import type { FileTicket, UploadResponse } from "../protocol/types.ts";
import { retryAfterOf, waitAtLeast } from "../retry-after.ts";
import type { EndpointInput } from "./config.ts";
import { errorBody } from "./error-body.ts";
import { emit } from "./events.ts";
import { abortContexts } from "./plugin-hooks.ts";
import type { PluginFile } from "./plugins.ts";
import { nowSeconds } from "./presign.ts";
import { validateFileMetadata, validateMetadata } from "./schema.ts";
import { admitFiles, readAuth } from "./upload-admission.ts";
import { accountChanged, prepareFile, readRequest } from "./upload-request.ts";
import { releaseUnstarted, startFileSafely } from "./upload-start.ts";

const isFile = (file: PluginFile | CloudropError): file is PluginFile => !(file instanceof CloudropError);
/** A refused file's ticket. It keeps the wait a refusal such as `rateLimited()` asks for, which the 200 answers. */
const rejected = (error: CloudropError): FileTicket =>
  waitAtLeast({ kind: "rejected", error: errorBody(error) }, retryAfterOf(error));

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
  // Plugin hooks see the same snapshot as onComplete, never the live object (M12-T5), in a copy of their own: a hook
  // that writes to it must not change what the token signs.
  const pluginAuth: unknown = JSON.parse(ownerJson);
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
  const refusedFiles = accepted.filter((file) => turnedAway.has(file.id));
  for (const { route: name, file, reason } of abortContexts(shared, refusedFiles, "rejected")) {
    emit(config, { type: "upload.aborted", route: name, fileId: file.id, reason });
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
