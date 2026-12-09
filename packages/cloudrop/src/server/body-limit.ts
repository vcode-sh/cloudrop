// How large a request body each endpoint reads (spec §7.3, M14-F4). One token and a few part numbers fit in 64 KiB,
// as every body did in 1.0; only the two endpoints whose bodies grow with the number of files read more.

import { type Endpoint, LARGE_BODY_BYTES, MAX_BODY_BYTES } from "../protocol/types.ts";
import type { RouteConfig } from "./config.ts";

/**
 * Each endpoint's cap in bytes. `/complete-batch` reads 256 KiB. `/upload` reads 64 KiB, plus what the largest route
 * with `fileMetadata` can carry (`maxFiles` files of `maxFileMetadataBytes` each), up to 256 KiB: the route is named
 * inside the body, so the cap cannot depend on which one a request is for. `maxBodyBytes` replaces both.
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
  };
}
