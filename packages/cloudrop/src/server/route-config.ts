// One route's options, checked once at construction. The first mistake found is the one reported.

import { configError } from "../errors.ts";
import type { StorageDriver } from "../storage/driver.ts";
import { formatBytes } from "../storage/validate.ts";
import { isAcceptEntry } from "./accept-entry.ts";
import type { RouteConfig } from "./config.ts";
import { ROUTE_CALLBACKS, type Route, type RouteDefinition } from "./route.ts";
import { parseSize } from "./size.ts";

const MAX_FILES_LIMIT = 100;
const DEFAULT_MAX_FILES = 10;

/** Seconds: 5 minutes to 7 days, the longest a storage signs a URL for; 24 hours by default, as in 1.0. */
const TOKEN_TTL = { min: 300, max: 604_800, default: 86_400 };
export const URL_TTL = { min: 60, max: 3600, default: 900 };
/** Bytes of JSON per file: the upload token carries it, so the cap bounds the token (M14-F5). */
const FILE_METADATA_BYTES = { min: 1, max: 4096, default: 2048 };

export const isFunction = (value: unknown): boolean => typeof value === "function";

function readAccept(where: string, definition: RouteDefinition): string[] {
  const accept = [definition.accept].flat();
  if (accept.length === 0 || !accept.every((entry) => typeof entry === "string" && isAcceptEntry(entry))) {
    throw configError(`${where}: accept takes MIME types in lower case, such as "image/png", "image/*" or "*/*".`);
  }
  return accept;
}

function readMaxSize(where: string, definition: RouteDefinition, storage: StorageDriver): number {
  const maxSize = parseSize(definition.maxSize);
  const limit = storage.rules.maxObjectSize;
  if (maxSize === null || maxSize < 1 || maxSize > limit) {
    throw configError(`${where}: maxSize must be between 1 byte and ${formatBytes(limit)}, such as 5242880 or "5MB".`);
  }
  return maxSize;
}

function readMaxFiles(where: string, definition: RouteDefinition): number {
  if (definition.replace === true) {
    if (definition.maxFiles !== undefined && definition.maxFiles !== 1) {
      throw configError(`${where}: replace keeps one file per owner, so maxFiles must be 1. Leave maxFiles out.`);
    }
    return 1;
  }
  const maxFiles = definition.maxFiles ?? DEFAULT_MAX_FILES;
  if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > MAX_FILES_LIMIT) {
    throw configError(`${where}: maxFiles must be a whole number from 1 to ${MAX_FILES_LIMIT}.`);
  }
  return maxFiles;
}

function checkCallbacks(where: string, definition: RouteDefinition): void {
  for (const schema of ["metadata", "fileMetadata"] as const) {
    if (definition[schema] !== undefined && !isFunction(definition[schema]?.["~standard"]?.validate)) {
      throw configError(`${where}: ${schema} must be a Standard Schema, such as a zod, valibot or arktype schema.`);
    }
  }
  for (const option of ROUTE_CALLBACKS) {
    if (definition[option] !== undefined && !isFunction(definition[option])) {
      throw configError(`${where}: ${option} must be a function.`);
    }
  }
  if (definition.prefix && definition.key) {
    throw configError(`${where}: pass prefix or key, not both. key builds the whole key; prefix only its folder.`);
  }
}

function readVisibility(where: string, definition: RouteDefinition, storage: StorageDriver): RouteConfig["visibility"] {
  const visibility = definition.visibility ?? (storage.publicUrl ? "public" : "private");
  if (visibility !== "public" && visibility !== "private") {
    throw configError(`${where}: visibility must be "public" or "private".`);
  }
  if (visibility === "public" && !storage.publicUrl) {
    throw configError(
      `${where} is public, but the storage has no publicUrl. Pass publicUrl to the storage preset, or make the route private.`,
    );
  }
  return visibility;
}

/** A whole number from `min` to `max`, or the default when the option is left out. */
function readWhole(
  where: string,
  option: string,
  given: unknown,
  range: { min: number; max: number; default: number },
) {
  const value = given ?? range.default;
  if (!Number.isSafeInteger(value) || (value as number) < range.min || (value as number) > range.max) {
    throw configError(`${where}: ${option} must be a whole number from ${range.min} to ${range.max}.`);
  }
  return value as number;
}

/** The route's lifetimes and per-file metadata cap (M14-F12): each a whole number within its bounds. */
function readLimits(where: string, definition: RouteDefinition) {
  if (definition.maxFileMetadataBytes !== undefined && definition.fileMetadata === undefined) {
    throw configError(
      `${where}: maxFileMetadataBytes needs fileMetadata, the schema it limits. Add it, or remove the limit.`,
    );
  }
  for (const option of ["replace", "deferMultipart"] as const) {
    if (definition[option] !== undefined && typeof definition[option] !== "boolean") {
      throw configError(`${where}: ${option} must be true or false.`);
    }
  }
  const tokenTtlSeconds = readWhole(where, "tokenTtlSeconds", definition.tokenTtlSeconds, TOKEN_TTL);
  const window = definition.confirmationRetryWindowMs;
  const multipartThreshold =
    definition.multipartThreshold === undefined ? undefined : parseSize(definition.multipartThreshold);
  if (multipartThreshold === null) {
    throw configError(`${where}: multipartThreshold must be a whole number of bytes or a size such as "20MB".`);
  }
  return {
    fileMetadataBytes: readWhole(where, "maxFileMetadataBytes", definition.maxFileMetadataBytes, FILE_METADATA_BYTES),
    tokenTtlSeconds,
    urlTtlSeconds: readWhole(where, "urlTtlSeconds", definition.urlTtlSeconds, URL_TTL),
    confirmationRetryWindowMs:
      window === undefined
        ? null
        : readWhole(where, "confirmationRetryWindowMs", window, { min: 1000, max: tokenTtlSeconds * 1000, default: 0 }),
    multipartThreshold,
    deferMultipart: definition.deferMultipart === true,
  };
}

export function readRoute(name: string, route: Route, storage: StorageDriver): RouteConfig {
  const where = `Route "${name}"`;
  const definition = (route as Partial<Route> | null)?.definition;
  if (typeof definition !== "object" || definition === null) {
    throw configError(`${where} is not a route. Wrap its options in route({ ... }).`);
  }
  if (!isFunction(definition.authorize)) {
    throw configError(`${where} needs authorize. Use authorize: allowAnyone for a route anyone may upload to.`);
  }
  const limits = readLimits(where, definition);
  const accept = readAccept(where, definition);
  const maxSize = readMaxSize(where, definition, storage);
  const maxFiles = readMaxFiles(where, definition);
  checkCallbacks(where, definition);
  const visibility = readVisibility(where, definition, storage);
  return { name, definition, accept, maxSize, maxFiles, visibility, replace: definition.replace === true, ...limits };
}
