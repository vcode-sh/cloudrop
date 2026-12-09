import { type CloudropError, fail, ok, type Result } from "../../errors.ts";
import { invalidInput } from "../../input.ts";
import { MiB } from "../../rules.ts";
import type { ListedObject, ObjectInfo, PeekingDriver } from "../driver.ts";
import {
  bodyProblem,
  checksumProblem,
  cursorProblem,
  keyListProblem,
  keyProblem,
  limitProblem,
  MAX_LIST_PAGE,
  objectOptionsProblem,
  prefixProblem,
  rangeProblem,
  sizeProblem,
} from "../validate.ts";
import { xmlBlocks, xmlText, xmlValue } from "../xml.ts";
import { objectUrl, type S3Context } from "./context.ts";
import { META_PREFIX, orEmpty, writeHeaders } from "./options.ts";
import { allOk, etagIn, etagOf, incompleteResponse, validDate, wholeNumber } from "./responses.ts";
import { REQUEST_TIMEOUT_MS, send, sendForXml } from "./transport.ts";

const encoder = new TextEncoder();
const DELETE_CONCURRENCY = 16;

/** `sizeHeader` is the answer's own word for the object's whole size: its Content-Length, or a range's total. */
function readObjectInfo(key: string, headers: Headers, sizeHeader: string | null): Result<ObjectInfo> {
  // A missing size would read as an empty object, and a copy would then copy nothing. A missing ETag would make a
  // copy send an empty x-amz-copy-source-if-match.
  if (sizeHeader === null) return fail(incompleteResponse("content length"));
  const size = wholeNumber(sizeHeader);
  if (size === undefined) return fail(incompleteResponse("valid content length"));
  const etag = etagOf(headers);
  if (etag === "") return fail(incompleteResponse("ETag"));
  const uploadedAt = validDate(headers.get("last-modified"));
  if (uploadedAt === undefined) return fail(incompleteResponse("valid last-modified date"));
  const metadata: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (name.startsWith(META_PREFIX)) metadata[name.slice(META_PREFIX.length)] = value;
  });
  return ok({
    key,
    size,
    type: headers.get("content-type") ?? undefined,
    disposition: headers.get("content-disposition") ?? undefined,
    etag,
    uploadedAt,
    metadata,
    checksumCrc64nvme: headers.get("x-amz-checksum-crc64nvme") ?? undefined,
  });
}

const RANGE_FROM_START = /^bytes 0-(\d+)\/(\d+)$/;

/** A ranged answer as `peek` reports it. "bytes 0-4095/8192": must start at 0, end < total, and carry end + 1 bytes (spike Q13). */
function readPeeked(
  key: string,
  answer: { headers: Headers; body: Uint8Array },
): Result<{ info: ObjectInfo; bytes: Uint8Array }> {
  const match = RANGE_FROM_START.exec(answer.headers.get("content-range") ?? "");
  const end = match ? wholeNumber(match[1]) : undefined;
  const total = match ? wholeNumber(match[2]) : undefined;
  if (end === undefined || total === undefined || end >= total || answer.body.length !== end + 1) {
    return fail(incompleteResponse("valid content range"));
  }
  const info = readObjectInfo(key, answer.headers, String(total));
  return info.error ? info : ok({ info: info.data, bytes: answer.body });
}

/** A string is sent as UTF-8 and an ArrayBuffer as its bytes; a Blob or byte view goes as it is. */
function toPayload(body: Uint8Array<ArrayBuffer> | ArrayBuffer | string | Blob): Uint8Array<ArrayBuffer> | Blob {
  if (typeof body === "string") return encoder.encode(body);
  return body instanceof ArrayBuffer ? new Uint8Array(body) : body;
}

function readListedObject(block: string): Result<ListedObject> {
  const key = xmlText(block, "Key");
  if (!key) return fail(incompleteResponse("object key"));
  const size = wholeNumber(xmlValue(block, "Size"));
  if (size === undefined) return fail(incompleteResponse("valid object size"));
  const uploadedAt = validDate(xmlValue(block, "LastModified"));
  if (uploadedAt === undefined) return fail(incompleteResponse("valid last-modified date"));
  return ok({ key, size, etag: etagIn(block), uploadedAt });
}

function readListing(xml: string): Result<{ items: ListedObject[]; nextCursor: string | null }> {
  // Any other 200 (a web page, say) would read as an empty, final listing: deletePrefix would report a verified
  // erasure of files that are still stored.
  if (!xml.includes("<ListBucketResult")) return fail(incompleteResponse("object listing"));
  const listed = allOk(xmlBlocks(xml, "Contents").map(readListedObject));
  if (listed.error) return listed;
  const items = listed.data;
  if (xmlValue(xml, "IsTruncated") !== "true") return ok({ items, nextCursor: null });
  // Ending the listing here would silently skip the rest of the prefix.
  const nextCursor = xmlText(xml, "NextContinuationToken");
  return nextCursor ? ok({ items, nextCursor }) : fail(incompleteResponse("continuation token"));
}

async function forEachConcurrently<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  // One iterator shared by every worker, so each item is taken exactly once, in order.
  const queue = items.values();
  const worker = async (): Promise<void> => {
    for (const item of queue) await task(item);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

type ObjectMethods = Pick<PeekingDriver, "head" | "getRange" | "peek" | "put" | "delete" | "deleteMany" | "list">;

export function objectMethods(ctx: S3Context): ObjectMethods {
  const { rules } = ctx;
  const methods: ObjectMethods = {
    async head(key) {
      const problem = keyProblem(key);
      if (problem) return fail(invalidInput(problem));
      const result = await send(ctx, "HEAD", objectUrl(ctx, key), { headers: { "x-amz-checksum-mode": "ENABLED" } });
      if (result.error) return result.error.code === "NOT_FOUND" ? ok(null) : result;
      return readObjectInfo(key, result.data.headers, result.data.headers.get("content-length"));
    },

    async peek(key, end) {
      const problem = keyProblem(key) ?? rangeProblem(0, end);
      if (problem) return fail(invalidInput(problem));
      const result = await send(ctx, "GET", objectUrl(ctx, key), {
        headers: { range: `bytes=0-${end}` },
        maxBytes: end + 1,
      });
      if (!result.error) return readPeeked(key, result.data);
      if (result.error.code === "NOT_FOUND") return ok(null);
      if (result.error.status !== 416) return result;
      // An empty object has no first byte: R2 and RustFS answer 416 to any range of it (measured), so HEAD reads it.
      const head = await methods.head(key);
      if (head.error) return head;
      return ok(head.data && { info: head.data, bytes: new Uint8Array() });
    },

    async getRange(key, start, end) {
      const problem = keyProblem(key) ?? rangeProblem(start, end);
      if (problem) return fail(invalidInput(problem));
      const result = await send(ctx, "GET", objectUrl(ctx, key), {
        headers: { range: `bytes=${start}-${end}` },
        maxBytes: end - start + 1,
      });
      if (result.error) return result;
      return ok(result.data.body);
    },

    async put(key, body, given) {
      const options = orEmpty(given);
      const problem =
        keyProblem(key) ??
        bodyProblem(body) ??
        objectOptionsProblem(options) ??
        checksumProblem(options.checksumCrc32c);
      if (problem) return fail(invalidInput(problem));
      const payload = toPayload(body);
      const size = payload instanceof Blob ? payload.size : payload.length;
      const tooLarge = sizeProblem(size, rules.maxSinglePutSize);
      if (tooLarge) return fail(invalidInput(tooLarge));
      const result = await send(ctx, "PUT", objectUrl(ctx, key), {
        headers: writeHeaders(options),
        body: payload,
        // Assumes the link to the storage moves at least 1 MiB/s.
        timeoutMs: REQUEST_TIMEOUT_MS + Math.ceil(size / MiB) * 1000,
      });
      if (result.error) return result;
      const etag = etagOf(result.data.headers);
      return etag ? ok({ etag }) : fail(incompleteResponse("ETag"));
    },

    async delete(key) {
      const problem = keyProblem(key);
      if (problem) return fail(invalidInput(problem));
      const result = await send(ctx, "DELETE", objectUrl(ctx, key));
      if (result.error && result.error.code !== "NOT_FOUND") return result;
      return ok(undefined);
    },

    async deleteMany(keys) {
      const problem = keyListProblem(keys);
      if (problem) return fail(invalidInput(problem));
      const deleted: string[] = [];
      const failed: { key: string; error: CloudropError }[] = [];
      await forEachConcurrently(keys, DELETE_CONCURRENCY, async (key) => {
        const result = await methods.delete(key);
        if (result.error) failed.push({ key, error: result.error });
        else deleted.push(key);
      });
      return ok({ deleted, failed });
    },

    async list(prefix, given) {
      const { cursor, limit = MAX_LIST_PAGE } = orEmpty(given);
      const problem =
        prefixProblem(prefix) ?? limitProblem(limit) ?? (cursor === undefined ? null : cursorProblem(cursor));
      if (problem) return fail(invalidInput(problem));
      const url = new URL(ctx.bucketUrl);
      url.searchParams.set("list-type", "2");
      url.searchParams.set("prefix", prefix);
      url.searchParams.set("max-keys", String(limit));
      if (cursor !== undefined) url.searchParams.set("continuation-token", cursor);
      const result = await sendForXml(ctx, "GET", url);
      return result.error ? result : readListing(result.data);
    },
  };
  return methods;
}
