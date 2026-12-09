// POST /sign (spec §5.2): new URLs for an upload in progress, at most PARTS_PER_SIGN per call. The token decides the
// key, the sizes and the part count; the request only says which parts.

import { type CloudropError, fail, ok, type Result } from "../errors.ts";
import { invalidInput } from "../input.ts";
import { countParts } from "../plan.ts";
import { PARTS_PER_SIGN, type SignResponse } from "../protocol/types.ts";
import type { EndpointConfig, EndpointInput } from "./config.ts";
import { emit } from "./events.ts";
import { storageFailure } from "./http.ts";
import { presignParts, presignSingle, signingTimeOver } from "./presign.ts";
import type { FileRecord } from "./store.ts";
import { invalidToken, type UploadTokenPayload, uploadExpired } from "./token.ts";
import { readTokenRequest } from "./token-request.ts";

const isPartList = (parts: unknown, count: number): parts is number[] =>
  Array.isArray(parts) &&
  parts.length >= 1 &&
  parts.length <= PARTS_PER_SIGN &&
  new Set(parts).size === parts.length &&
  parts.every((part) => Number.isInteger(part) && part >= 1 && part <= count);

/** The token's row, which must be pending to get new URLs (M5 spec §5.4); null for a token without one. */
async function pendingRow(config: EndpointConfig, token: UploadTokenPayload): Promise<Result<FileRecord | null>> {
  const { store, paths } = config;
  if (!store || !paths || !token.stored) return ok(null);
  const read = await paths.calls.fileCalls(store, config.logger, token).get();
  if (read.error) return read;
  const row = read.data;
  if (row?.status !== "pending") return fail(paths.calls.cancelled());
  if (row.confirmRetryUntil && row.confirmRetryUntil.getTime() < Date.now()) return fail(uploadExpired());
  return ok(row);
}

/** The upload the parts belong to: the token's, or for a deferred token the one its row holds (M14-S12). */
async function uploadIdOf(
  config: EndpointConfig,
  token: UploadTokenPayload,
  row: FileRecord | null,
): Promise<Result<string>> {
  const { store, paths } = config;
  // A deferred upload exists in the storage from its first /sign on.
  if (token.deferred && store && paths && row) return paths.upload.deferredUpload(config, store, token, row);
  return token.uploadId === undefined ? fail(invalidToken()) : ok(token.uploadId);
}

export async function handleSign({ body, config }: EndpointInput): Promise<Result<SignResponse>> {
  const startedAt = Date.now();
  // An expiry reached while signing is the client's to handle; anything else is a storage failure.
  const failure = (error: CloudropError) =>
    fail(error.code === "UPLOAD_EXPIRED" ? error : storageFailure(error, config.logger));
  const request = await readTokenRequest(body, config);
  if (request.error) return request;
  const { token, route } = request.data;
  // After the token verifies, never before.
  const row = await pendingRow(config, token);
  if (row.error) return row;
  // readTokenRequest has checked that the body is an object.
  const { parts } = body as { parts?: unknown };
  const { partSize } = token;
  if (partSize === undefined) {
    if (parts !== undefined) return fail(invalidInput("This upload is a single PUT: send { token } without parts."));
    const put = await presignSingle(config.storage, token, route);
    if (put.error) return failure(put.error);
    emit(config, {
      type: "sign.completed",
      route: token.route,
      fileId: token.id,
      kind: "single",
      partCount: 1,
      deferredCreated: false,
      durationMs: Date.now() - startedAt,
    });
    return ok({ put: put.data });
  }
  const count = countParts(token.size, partSize);
  if (!isPartList(parts, count)) {
    return fail(invalidInput(`Ask for 1 to ${PARTS_PER_SIGN} different part numbers, each from 1 to ${count}.`));
  }
  // Before the upload id, which a deferred token's first /sign creates: nothing is opened for a token that can no
  // longer be signed for.
  if (signingTimeOver(token, route)) return fail(uploadExpired());
  const deferredCreated = Boolean(token.deferred && row.data && row.data.uploadId === null);
  const uploadId = await uploadIdOf(config, token, row.data);
  if (uploadId.error) return uploadId;
  const signed = await presignParts(config.storage, { ...token, uploadId: uploadId.data, partSize }, parts, route);
  if (signed.error) return failure(signed.error);
  emit(config, {
    type: "sign.completed",
    route: token.route,
    fileId: token.id,
    kind: "parts",
    partCount: parts.length,
    deferredCreated,
    durationMs: Date.now() - startedAt,
  });
  return ok({ parts: signed.data });
}
