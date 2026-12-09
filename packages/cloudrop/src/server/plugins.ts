// The server half of the plugin contract (spec §8): the hooks plugins can use. How the handler runs them is in
// plugin-hooks.ts; the plugins cloudrop ships are in cloudrop/plugins (src/plugins.ts).

import type { CloudropError } from "../errors.ts";
import type { Jsonified } from "../protocol/jsonified.ts";
import type { UploadedFile } from "../protocol/types.ts";
import type { StorageDriver } from "../storage/driver.ts";
import type { Awaitable, RouteDefinition } from "./route.ts";

/**
 * A file the server has accepted and given a key, before any byte is uploaded.
 *
 * Experimental, outside semver: a minor release may change the plugin API (docs/stability.md in this package).
 *
 * @beta
 */
export interface PluginFile {
  id: string;
  key: string;
  name: string;
  size: number;
  type: string;
  /** This file's own metadata, as the route's `fileMetadata` schema returned it; absent on a route without one. */
  fileMetadata?: unknown;
}

/**
 * What `beforeUpload` receives.
 *
 * Experimental, outside semver: a minor release may change the plugin API (docs/stability.md in this package).
 *
 * @beta
 */
export interface BeforeUploadContext<TAuth = unknown> {
  /** The `/upload` request, for its headers and `url`. Its body is already read: `request.json()` throws. */
  request: Request;
  route: string;
  /** The route's `accept`, which every file in `files` has passed: ["image/*", "application/pdf"]. */
  accept: readonly string[];
  files: readonly PluginFile[];
  metadata: unknown;
  /** The JSON snapshot of `authorize`'s result that the upload token carries: a Date is its ISO string here. */
  auth: Jsonified<TAuth>;
}

/**
 * What `afterVerify` receives.
 *
 * Experimental, outside semver: a minor release may change the plugin API (docs/stability.md in this package).
 *
 * @beta
 */
export interface AfterVerifyContext<TAuth = unknown> {
  /** The `/complete` request, for its headers and `url`. Its body is already read: `request.json()` throws. */
  request: Request;
  route: string;
  /** The route's `accept`, as the server checked the declared type against it: ["image/*", "application/pdf"]. */
  accept: readonly string[];
  file: UploadedFile;
  metadata: unknown;
  /** This file's own metadata, as the upload token carries it; undefined on a route without a `fileMetadata` schema. */
  fileMetadata: unknown;
  /** The JSON snapshot of `authorize`'s result that the upload token carries: a Date is its ISO string here. */
  auth: Jsonified<TAuth>;
  storage: StorageDriver;
  /**
   * The file's first bytes, as many as the plugins' `firstBytes` asked for (fewer when the file is shorter), when the
   * server read them while it verified the file: a single PUT on a storage with `peek`. Absent otherwise: read them
   * with `storage.getRange`.
   */
  firstBytes?: Uint8Array;
}

/**
 * What `afterVerify` may answer instead of a refusal: facts it read from the stored file, which the route's
 * `onComplete` receives as `verifiedAttributes`, merged over those of the plugins before it.
 *
 * Experimental, outside semver: a minor release may change the plugin API (docs/stability.md in this package).
 *
 * @beta
 */
export interface VerifiedFile {
  attributes?: Readonly<Record<string, unknown>>;
}

/**
 * What `onAbort` receives.
 *
 * Experimental, outside semver: a minor release may change the plugin API (docs/stability.md in this package).
 *
 * @beta
 */
export interface AbortContext<TAuth = unknown> {
  route: string;
  file: PluginFile;
  metadata: unknown;
  /**
   * The JSON snapshot of `authorize`'s result that the upload token carries: a Date is its ISO string here. Null when
   * the upload ended without its token, which only "expired" can: `api.expireUpload` and the sweep have the file's row,
   * which keeps no snapshot. Release by `file.id` then.
   */
  auth: Jsonified<TAuth> | null;
  /**
   * "aborted": the client called /abort. "rejected": a check refused the file. "failed": the server could not start it.
   * "expired": `api.expireUpload` or a passed `confirmationRetryWindowMs` ended it.
   */
  reason: "aborted" | "rejected" | "failed" | "expired";
}

/**
 * The server hooks a plugin can use.
 *
 * Experimental, outside semver: a minor release may change the plugin API (docs/stability.md in this package).
 *
 * @beta
 */
export interface ServerHooks<TAuth = unknown> {
  /**
   * Runs in `/upload` after authorization and policy, before the route's `admit` and before anything is signed. Return
   * an error to refuse every file, or a map from a file's `id` to the error that file is refused with, while the
   * others go on; the plugins after this one, and `admit`, no longer see a refused file.
   */
  beforeUpload?(
    context: BeforeUploadContext<TAuth>,
  ): Awaitable<CloudropError | ReadonlyMap<string, CloudropError> | null | undefined>;
  /**
   * How many of a file's first bytes `afterVerify` reads, 1 to 4096. With it, the server hands them over as
   * `firstBytes` whenever it can read them in the request that verifies the file, saving the plugin a storage read.
   */
  readonly firstBytes?: number;
  /**
   * Runs in `/complete` and `/complete-batch`, once per file, after verification, before `onComplete`. An error that is
   * not retryable deletes the object and reaches the client. A retryable one, such as `rateLimited(5)`, reaches the
   * client and keeps the object, as a throw does, so the client's retry can complete the file. Answer `{ attributes }`
   * to hand `onComplete` what was read from the file.
   */
  afterVerify?(context: AfterVerifyContext<TAuth>): Awaitable<CloudropError | VerifiedFile | null | undefined>;
  /**
   * Runs when a file this plugin's `beforeUpload` accepted is refused, cannot be started, is rejected at `/complete` or
   * is ended through an `/abort` that keeps nothing: after a cancel, or after a failure no `/complete` may have
   * finished, which the client cleans up at once; and when `api.expireUpload` or a passed `confirmationRetryWindowMs`
   * ends it. Release a reservation here. Nothing runs when an abandoned upload's token expires, so a reservation also
   * needs its own expiry. It can run more than once for one file; make it
   * idempotent by `file.id`. Without a store the server keeps no record of an upload it ended, so every `/complete` of
   * a multipart upload the bucket no longer has runs it again with "rejected", also after an `/abort` that ran it.
   */
  onAbort?(context: AbortContext<TAuth>): Awaitable<void>;
  /**
   * Runs once per route in `createCloudrop`; throw a CloudropError with INVALID_CONFIG to refuse the route.
   *
   * Experimental, outside semver, with the rest of the plugin API.
   *
   * @beta
   */
  extendRoute?(route: { name: string; definition: RouteDefinition }): void;
}

/**
 * A plugin typed for the authorize result it reads, such as `CloudropPlugin<{ userId: string }>`: createCloudrop
 * refuses it beside a route whose `authorize` can answer without that shape. `CloudropPlugin` alone reads
 * `auth` as unknown and fits every server.
 *
 * Experimental, outside semver: a minor release may change the plugin API (docs/stability.md in this package).
 *
 * @beta
 */
export interface CloudropPlugin<TAuth = unknown> {
  id: string;
  server?: ServerHooks<TAuth>;
  /**
   * Type-only, never set: a function property, not a method, so it is checked contravariantly and a plugin for
   * `{ userId: string }` does not fit a server whose routes may authorize without one.
   */
  readonly "~auth"?: (auth: Jsonified<TAuth>) => void;
}

export interface Logger {
  error(message: string, error?: unknown): void;
  warn(message: string): void;
}
