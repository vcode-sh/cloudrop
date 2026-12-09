// The readers of createCloudrop's own options, one per option: each throws INVALID_CONFIG naming the option and the fix.

import { configError } from "../errors.ts";
import { BODY_BYTES_LIMIT, type Endpoint, LARGE_BODY_BYTES, MAX_BODY_BYTES } from "../protocol/types.ts";
import type { StorageDriver } from "../storage/driver.ts";
import { r2 } from "../storage/presets.ts";
import type { RouteConfig } from "./config.ts";
import type { OnEvent } from "./events.ts";
import { readOrigins } from "./origins.ts";
import type { CloudropPlugin, Logger } from "./plugins.ts";
import type { Awaitable, Route } from "./route.ts";
import { isFunction } from "./route-config.ts";
import { parseSize, type Size } from "./size.ts";

export const ROUTE_NAME: RegExp = /^[A-Za-z0-9_-]{1,64}$/;
// No "." or ".." segment: the URL parser resolves them away, so the handler would never match a request.
const BASE_PATH = /^(\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)+$/;
/** The most of a file's first bytes a plugin may ask for: what one small ranged read answers (M14-S4). */
const MAX_FIRST_BYTES = 4096;
const PLUGIN_HOOKS = ["beforeUpload", "afterVerify", "onAbort", "extendRoute"] as const;
/** The most objects one `/complete-batch` verifies at once, whatever `verifyConcurrency` asks for. */
const MAX_VERIFY_CONCURRENCY = 32;
const DEFAULT_VERIFY_CONCURRENCY = 8;

/** Dynamic check for cross-origin requests; `origin` is already validated as an exact browser origin. */
export type TrustedOriginCheck = (origin: string, request: Request) => Awaitable<boolean>;

/** Configured trusted origins: either a static set (also used by `api.checkBucket`) or a dynamic predicate. */
export interface TrustedOrigins {
  readonly list: readonly string[];
  allows(origin: string, request: Request): Awaitable<boolean>;
}

export function readTrustedOrigins(given: unknown): TrustedOrigins {
  if (typeof given === "function") {
    return { list: [], allows: given as TrustedOriginCheck };
  }
  const read = readOrigins(given ?? []);
  if ("problem" in read) throw configError(`trustedOrigins: ${read.problem}`);
  const allowed = new Set(read.origins);
  return { list: read.origins, allows: (origin) => allowed.has(origin) };
}

export function readStorage(given: StorageDriver | undefined): StorageDriver {
  // r2() reads its settings lazily (M4-F17), so a build without secrets can still construct the server (M12-A9).
  const storage = given ?? r2();
  if (!isFunction(storage.presignPut) || !Number.isSafeInteger(storage.rules?.maxObjectSize)) {
    throw configError(
      "storage must be a storage driver, such as r2({ bucket }) or s3({ ... }). Leave it out to use r2() with the CLOUDROP_R2_* variables.",
    );
  }
  return storage;
}

export function readRouteEntries(routes: unknown): [string, Route][] {
  const entries = typeof routes === "object" && !Array.isArray(routes) ? Object.entries(routes ?? {}) : [];
  if (entries.length === 0) throw configError("Pass at least one route: routes: { avatar: route({ ... }) }.");
  const badName = entries.find(([name]) => !ROUTE_NAME.test(name));
  if (badName) {
    throw configError(
      `Route name ${JSON.stringify(badName[0].slice(0, 64))} may use only letters, digits, - and _ (at most 64), such as avatar or post-image.`,
    );
  }
  return entries;
}

export function readBasePath(given: unknown): string {
  const basePath = given ?? "/api/cloudrop";
  if (typeof basePath !== "string" || !BASE_PATH.test(basePath)) {
    throw configError('basePath must be a path such as "/api/cloudrop": a leading slash, no trailing slash, no query.');
  }
  return basePath;
}

export function readThreshold(threshold: Size | undefined): number | undefined {
  const multipartThreshold = threshold === undefined ? undefined : parseSize(threshold);
  if (multipartThreshold === null) {
    throw configError('multipartThreshold must be a whole number of bytes or a size such as "64MB".');
  }
  return multipartThreshold;
}

export function readPlugins(given: readonly CloudropPlugin[] | undefined): readonly CloudropPlugin[] {
  const plugins = given ?? [];
  if (!Array.isArray(plugins)) throw configError("plugins must be a list, such as plugins: [contentChecks()].");
  const ids = plugins.map((plugin) => plugin?.id);
  if (!ids.every((id) => typeof id === "string" && id !== "") || new Set(ids).size !== ids.length) {
    throw configError("Every plugin needs its own id. Pass each plugin once.");
  }
  for (const { id, server } of plugins) {
    const hooks: Record<string, unknown> = server ?? {};
    if (
      typeof hooks !== "object" ||
      !PLUGIN_HOOKS.every((hook) => hooks[hook] === undefined || isFunction(hooks[hook]))
    ) {
      throw configError(
        `Plugin "${id}": server takes only functions for beforeUpload, afterVerify, onAbort and extendRoute.`,
      );
    }
    const { firstBytes } = hooks;
    if (
      firstBytes !== undefined &&
      !(Number.isInteger(firstBytes) && (firstBytes as number) >= 1 && (firstBytes as number) <= MAX_FIRST_BYTES)
    ) {
      throw configError(
        `Plugin "${id}": server.firstBytes must be a whole number from 1 to ${MAX_FIRST_BYTES}, the most of a file the server reads for afterVerify.`,
      );
    }
  }
  return plugins;
}

export function readLogger(given: Logger | undefined): Logger {
  const logger = given ?? console;
  // The handler reports every failure through the logger; a missing method would make it throw instead of answering.
  if (typeof logger?.error !== "function" || typeof logger.warn !== "function") {
    throw configError(
      "logger needs error(message, error) and warn(message) methods, such as console or a pino logger.",
    );
  }
  return logger;
}

export function readMaxBodyBytes(given: unknown): number | undefined {
  if (given === undefined) return undefined;
  if (!Number.isSafeInteger(given) || (given as number) < MAX_BODY_BYTES || (given as number) > BODY_BYTES_LIMIT) {
    throw configError(
      `maxBodyBytes must be a whole number of bytes from ${MAX_BODY_BYTES} (64 KiB) to ${BODY_BYTES_LIMIT} (1 MiB), such as 524288.`,
    );
  }
  return given as number;
}

export function readVerifyConcurrency(given: unknown): number {
  const concurrency = given ?? DEFAULT_VERIFY_CONCURRENCY;
  if (
    !Number.isInteger(concurrency) ||
    (concurrency as number) < 1 ||
    (concurrency as number) > MAX_VERIFY_CONCURRENCY
  ) {
    throw configError(`verifyConcurrency must be a whole number from 1 to ${MAX_VERIFY_CONCURRENCY}, such as 8.`);
  }
  return concurrency as number;
}

export function readOnEvent(given: unknown): OnEvent | undefined {
  if (given !== undefined && !isFunction(given)) {
    throw configError("onEvent must be a function that takes an event, such as (event) => metrics.record(event).");
  }
  return given as OnEvent | undefined;
}

/**
 * Each endpoint's cap in bytes (spec §7.3, M14-F4). `/complete-batch` reads 256 KiB; `/upload` reads 64 KiB plus room
 * for the largest route with `fileMetadata` up to 256 KiB. `maxBodyBytes` replaces both.
 */
export function bodyLimits(
  maxBodyBytes: number | undefined,
  routes: readonly RouteConfig[],
): Readonly<Record<Endpoint, number>> {
  const perFile = routes.map((route) => (route.definition.fileMetadata ? route.maxFiles * route.fileMetadataBytes : 0));
  const upload = Math.min(LARGE_BODY_BYTES, MAX_BODY_BYTES + Math.max(0, ...perFile));
  return {
    upload: maxBodyBytes ?? upload,
    "complete-batch": maxBodyBytes ?? LARGE_BODY_BYTES,
    sign: MAX_BODY_BYTES,
    complete: MAX_BODY_BYTES,
    abort: MAX_BODY_BYTES,
    "abort-batch": maxBodyBytes ?? LARGE_BODY_BYTES,
  };
}
