// POST /upload with a store (M5 spec §5.2): a row per accepted file is written, its bytes reserved against the owner's
// quota, before any URL is signed or multipart upload created. A file whose row cannot be written is not started.

import { CloudropError, fail, ok, quotaExceeded, type Result } from "../errors.ts";
import type { RouteConfig, ServerConfig } from "./config.ts";
import { storageFailure } from "./http.ts";
import { isOwnerOrId, MAX_OWNER_LENGTH } from "./owner-files.ts";
import type { PluginFile } from "./plugins.ts";
import { objectOptions } from "./presign.ts";
import type { OwnerContext } from "./route-context.ts";
import type { CloudropStore, FileRecord } from "./store.ts";
import { cancelled, storeCall } from "./store-calls.ts";
import type { UploadTokenPayload } from "./token.ts";

/** The route's owner for this upload: who its files count against. A bad value is the route's bug. */
export async function readOwner(route: RouteConfig, context: OwnerContext<object, unknown>): Promise<string | null> {
  if (!route.definition.owner) return null;
  const owner: unknown = await route.definition.owner(context);
  // The file API takes the same owners, for the same reasons (isOwnerOrId).
  if (owner === null || isOwnerOrId(owner)) return owner;
  throw new TypeError(
    `Route "${route.name}": owner must return null or a string of 1 to ${MAX_OWNER_LENGTH} characters without NUL (U+0000) or a lone surrogate.`,
  );
}

/** A file of an owner `eraseOwner` marked (M12-O2): the account is going away, so nothing of it may be stored again. */
const beingErased = (): CloudropError =>
  new CloudropError("FORBIDDEN", "This account is being erased, so it can no longer upload files.", {
    details: { reason: "account_erasing" },
  });

const quotaUnavailable = (): CloudropError =>
  new CloudropError("SERVER_ERROR", "The server could not check your storage limit. Try again in a moment.", {
    retryable: true,
  });

/** The owner's limit in bytes, or null for none. A lookup that fails refuses the upload: a quota fails closed. */
async function readLimit(
  config: ServerConfig,
  route: RouteConfig,
  owner: string | null,
): Promise<Result<number | null>> {
  if (owner === null || !config.quota) return ok(null);
  try {
    const limit = await config.quota(owner);
    if (limit === null || (Number.isSafeInteger(limit) && limit >= 0)) return ok(limit);
    throw new TypeError(`quota must return null or a whole number of bytes, got ${String(limit)}.`);
  } catch (error) {
    config.logger.error(`cloudrop: the quota lookup failed for an upload on route "${route.name}".`, error);
    return fail(quotaUnavailable());
  }
}

/**
 * With a store, writes the accepted files' rows in one call. Answers the files that must not start, by id: each file
 * over the quota, every file of an owner being erased, or every file when the limit or the rows could not be read or
 * written. Without a store, none.
 */
export async function reserveFiles(
  config: ServerConfig,
  input: {
    route: RouteConfig;
    owner: string | null;
    files: readonly PluginFile[];
    metadataJson: string | undefined;
    /** Each file's own metadata as JSON, by file id; nothing for a file without any. */
    fileMetadataJson: ReadonlyMap<string, string | undefined>;
    exp: number;
    /** The request's idempotency key: a retry supersedes the owner's rows of an attempt whose answer was lost. */
    requestKey: string | null;
  },
): Promise<ReadonlyMap<string, CloudropError>> {
  const { store } = config;
  const { route, owner, files } = input;
  if (!store || files.length === 0) return new Map();
  const everyFile = (error: CloudropError) => new Map(files.map((file) => [file.id, error]));
  const limit = await readLimit(config, route, owner);
  if (limit.error) return everyFile(limit.error);
  const metadata = input.metadataJson ?? null;
  const rows = files.map(({ id, key, name, type, size }) => {
    const own = input.fileMetadataJson.get(id);
    // Only a file that has some: a row of a 1.0 route is written with the fields it always had (M14-F8).
    return { id, route: route.name, key, name, type, size, metadata, ...(own !== undefined && { fileMetadata: own }) };
  });
  const expiresAt = new Date(input.exp * 1000);
  // Only owned rows are superseded (M5-T105): owner-less rows hold no quota, and on a route without owner a reused key
  // would otherwise end other users' uploads.
  const requestKey = owner === null ? null : input.requestKey;
  const reserved = await storeCall(config.logger, `reserve the files of an upload on route "${route.name}"`, () =>
    store.reserve({ owner, limit: limit.data, expiresAt, requestKey, files: rows }, new Date()),
  );
  if (reserved.error) return everyFile(reserved.error);
  const refusals = files.flatMap((file, index) => {
    const outcome = reserved.data[index];
    if (outcome === "reserved") return [];
    const refusal = outcome === "erased" ? beingErased() : quotaExceeded(limit.data ?? undefined, file.size);
    return [[file.id, refusal] as const];
  });
  return new Map(refusals);
}

/** Stores a new multipart upload's id on its row. An error means the upload must be aborted and the file not started. */
export async function attachUpload(
  config: ServerConfig,
  store: CloudropStore<unknown>,
  token: UploadTokenPayload & { uploadId: string },
): Promise<CloudropError | null> {
  const attached = await storeCall(
    config.logger,
    `attach the upload of file ${token.id} on route "${token.route}"`,
    () => store.attach(token.id, token.uploadId, new Date()),
  );
  if (attached.error) return attached.error;
  // Only a row that is no longer pending refuses: a sign-out revoked it after the reserve.
  return attached.data ? null : cancelled();
}

/**
 * The upload id of a deferred multipart upload (M14-S12): the row's, or that of an upload created now and recorded on
 * the row. `attach` takes an id only for a pending row that has none, so of two first `/sign`s at once one is refused:
 * it aborts the upload it created and signs for the row's, and the storage keeps one upload per file. An `attach` that
 * throws may have written, so the upload it was given is aborted only when the row, read again, holds another or none.
 */
export async function deferredUpload(
  config: ServerConfig,
  store: CloudropStore<unknown>,
  token: UploadTokenPayload,
  row: FileRecord,
): Promise<Result<string>> {
  if (row.uploadId) return ok(row.uploadId);
  const { storage, logger } = config;
  const what = `file ${token.id} on route "${token.route}"`;
  const created = await storage.createMultipart(token.key, objectOptions(token));
  if (created.error) return fail(storageFailure(created.error, logger));
  const { uploadId } = created.data;
  const attached = await storeCall(logger, `attach the upload of ${what}`, () =>
    store.attach(token.id, uploadId, new Date()),
  );
  if (attached.data) return ok(uploadId);
  // attach refused the id, or threw, though its write may have landed: the row says which upload it holds.
  const current = await storeCall(logger, `get ${what}`, () => store.get(token.id));
  // After a throw, a row that holds this upload, or cannot be read, keeps it: the sweep ends it with the row.
  const kept = attached.error && (current.error || current.data?.uploadId === uploadId);
  if (!kept) {
    // Not recorded on the row, so nothing could ever abort it: it must not stay open in the bucket.
    const aborted = await storage.abortMultipart(token.key, uploadId);
    if (aborted.error) logger.error(`cloudrop: could not abort the unrecorded upload of ${what}.`, aborted.error);
  }
  if (current.error) return current;
  // A row that is no longer pending was cancelled or revoked meanwhile.
  if (current.data?.status !== "pending") return fail(cancelled());
  if (current.data.uploadId) return ok(current.data.uploadId);
  return attached.error ? attached : fail(cancelled());
}

/** Ends the rows of reserved files whose uploads could not start, as failed, best effort. */
export async function endUnstarted(config: ServerConfig, reserved: readonly PluginFile[]): Promise<void> {
  const { store, logger } = config;
  if (!store) return;
  await Promise.all(
    reserved.map((file) =>
      storeCall(logger, `end the unstarted file ${file.id}`, () => store.end(file.id, "pending", "failed", new Date())),
    ),
  );
}
