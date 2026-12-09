// createCloudrop's options, checked once at construction. Every mistake here throws INVALID_CONFIG with the option's
// name and the fix, so a misconfigured server fails at startup instead of on a user's first upload. Settings from the
// environment are the exception: environment.ts reads them on the first request.

import { CloudropError, fail, type Result } from "../errors.ts";
import type { Endpoint } from "../protocol/types.ts";
import type { StorageDriver } from "../storage/driver.ts";
import {
  bodyLimits,
  readBasePath,
  readLogger,
  readMaxBodyBytes,
  readOnEvent,
  readPlugins,
  readRouteEntries,
  readStorage,
  readThreshold,
  readTrustedOrigins,
  readVerifyConcurrency,
  type TrustedOriginCheck,
  type TrustedOrigins,
} from "./config-readers.ts";

export type { TrustedOriginCheck } from "./config-readers.ts";

import { environmentReader } from "./environment.ts";
import type { OnEvent } from "./events.ts";
import type { CloudropPlugin, Logger } from "./plugins.ts";
import type { Route, RouteDefinition } from "./route.ts";
import { readRoute } from "./route-config.ts";
import type { AuthOf } from "./route-types.ts";
import type { Size } from "./size.ts";
import { readStoreConfig, readStorePaths, type StoreConfig, type StoreOptions, unownedRoutes } from "./store-config.ts";
import type { StorePaths } from "./store-paths.ts";
import type { TokenKeys } from "./token.ts";

export interface CloudropOptions<TRoutes extends Record<string, Route>> extends StoreOptions {
  /**
   * `r2({ bucket })` or `s3({ ... })`. Default: `r2()`, which reads CLOUDROP_R2_BUCKET, CLOUDROP_R2_ACCOUNT_ID,
   * CLOUDROP_R2_ACCESS_KEY_ID and CLOUDROP_R2_SECRET_ACCESS_KEY on the first request (in development, at start).
   */
  storage?: StorageDriver;
  routes: TRoutes;
  /**
   * HMAC secrets for upload tokens, each at least 32 characters. The first signs; every one verifies, so put a new
   * secret first and keep the old one until its tokens expire (24 hours, or the longest `tokenTtlSeconds` of your
   * routes). Use a different secret for every deployment:
   * a token verifies wherever its secret is configured. Default: env CLOUDROP_SECRET.
   */
  secret?: string | readonly string[];
  /** Where the handler is mounted. Default "/api/cloudrop". */
  basePath?: string;
  /**
   * Exact origins, such as `"https://app.example.com"`, or a predicate `(origin, request) => boolean | Promise<boolean>`
   * allowed to call the handler cross-origin with credentials. Wildcard strings are refused; use a predicate for
   * multi-tenant subdomains or dev LAN origins. Behind a proxy that terminates TLS or rewrites Host, allow the app's
   * public origin here too: no forwarded header is trusted.
   */
  trustedOrigins?: readonly string[] | TrustedOriginCheck;
  /** Files larger than this use multipart. Default 64 MiB. */
  multipartThreshold?: Size;
  /** Each plugin's `auth` type must fit every route's authorize result; its hooks get the token's JSON form. */
  plugins?: readonly NoInfer<CloudropPlugin<AuthOf<TRoutes>>>[];
  /** Where failures inside the handler and configuration warnings go. Default: console. */
  logger?: Logger;
  /**
   * The most bytes `/upload` and `/complete-batch` read of a request body, 65536 (64 KiB) to 1048576 (1 MiB). Default:
   * 262144 (256 KiB) for `/complete-batch`; for `/upload` 64 KiB, plus room for the per-file metadata of the largest
   * route that declares `fileMetadata`, up to 256 KiB. Raise it for batches of many files with long tokens or rich
   * metadata. `/sign`, `/complete` and `/abort` carry one token and always read 64 KiB.
   */
  maxBodyBytes?: number;
  /**
   * How many files of one `/complete-batch` the server verifies in the storage at once, 1 to 32. Default 8. Each is a
   * storage request or two, made while no database connection is held.
   */
  verifyConcurrency?: number;
  /**
   * Told what the server did, as data: an `/upload` answered, a file completed, a completion failed and at which
   * stage, an upload ended. For metrics, traces and a record of failures. Like `logger`, it cannot break an answer: a
   * throw or a rejected promise is logged and dropped, and the answer does not wait for it. An event never carries a
   * token, a signed URL or a credential.
   */
  onEvent?: OnEvent;
}

export interface RouteConfig {
  name: string;
  definition: RouteDefinition;
  accept: readonly string[];
  maxSize: number;
  maxFiles: number;
  visibility: "public" | "private";
  /** Each completion deletes the owner's previous files on the route. */
  replace: boolean;
  /** The most bytes one file's `fileMetadata` may take as JSON; read only on a route with that schema. */
  fileMetadataBytes: number;
  tokenTtlSeconds: number;
  urlTtlSeconds: number;
  /** Null: a failed completion may be retried for as long as its token lives. */
  confirmationRetryWindowMs: number | null;
  multipartThreshold: number | undefined;
  deferMultipart: boolean;
}

export interface ServerConfig extends StoreConfig {
  /**
   * The store's code, carried by the store object (M12-S1): set with a store, so the endpoints call it, never import
   * it. A store without it makes `ready` fail.
   */
  paths: StorePaths | undefined;
  storage: StorageDriver;
  routes: ReadonlyMap<string, RouteConfig>;
  /**
   * Reads the settings that come from the environment, again on each call until they are complete: the token keys, or
   * INVALID_CONFIG naming what is missing. Awaited before every endpoint and api call.
   */
  ready: () => Promise<Result<TokenKeys>>;
  basePath: string;
  trustedOrigins: TrustedOrigins;
  multipartThreshold: number | undefined;
  plugins: readonly CloudropPlugin[];
  /** Largest `firstBytes` requested by any plugin, or 0 when none asks for initial bytes. */
  maxFirstBytes: number;
  logger: Logger;
  /** How many bytes of a request body each endpoint reads. */
  bodyLimits: Readonly<Record<Endpoint, number>>;
  verifyConcurrency: number;
  /** Call it through `emit` (events.ts), which contains it. */
  onEvent: OnEvent | undefined;
}

/** A plugin may refuse a route by throwing; anything but a CloudropError becomes INVALID_CONFIG, with it as the cause. */
function extendRoute(plugin: CloudropPlugin, route: RouteConfig): void {
  try {
    plugin.server?.extendRoute?.({ name: route.name, definition: route.definition });
  } catch (error) {
    if (error instanceof CloudropError) throw error;
    throw new CloudropError(
      "INVALID_CONFIG",
      `Plugin "${plugin.id}": extendRoute failed for route "${route.name}". Its cause says why; fix the plugin or the route.`,
      { cause: error },
    );
  }
}

/**
 * Plugins and the logger hear about a configuration only once every check has passed. A store without its code is
 * logged here, at start, as well as on the first request that fails because of it (M12-S2).
 */
function announce(config: ServerConfig, storeProblem: CloudropError | null): void {
  const { routes, plugins, storage, logger } = config;
  if (storeProblem) {
    logger.error(
      `cloudrop: every request and api call fails until this is fixed. ${storeProblem.message}`,
      storeProblem,
    );
  }
  const unowned = unownedRoutes(config);
  if (unowned.length > 0) {
    logger.warn(
      `cloudrop: quota is set, but routes ${unowned.join(", ")} define no owner, so their uploads count against no limit. Add owner to those routes.`,
    );
  }
  for (const route of routes.values()) {
    for (const plugin of plugins) extendRoute(plugin, route);
    if (route.visibility === "private" && storage.publicUrl) {
      logger.warn(
        `cloudrop: route "${route.name}" is private, but the storage has a publicUrl, so anyone who learns a key can read the file. Serve private files from a bucket without a public domain.`,
      );
    }
  }
}

export function readConfig<TRoutes extends Record<string, Route>>(given: CloudropOptions<TRoutes>): ServerConfig {
  const options: Partial<CloudropOptions<TRoutes>> = given ?? {};
  // Each reader throws on its own option's mistake, in this order; announce runs only once all of them have passed.
  const storage = readStorage(options.storage);
  const entries = readRouteEntries(options.routes);
  const basePath = readBasePath(options.basePath);
  const multipartThreshold = readThreshold(options.multipartThreshold);
  // The type of `plugins` checked each one against the routes; from here on the handler runs them untyped.
  const plugins = readPlugins(options.plugins as readonly CloudropPlugin[] | undefined);
  const logger = readLogger(options.logger);
  const environment = environmentReader(options.secret, storage);
  const trustedOrigins = readTrustedOrigins(options.trustedOrigins);
  const maxBodyBytes = readMaxBodyBytes(options.maxBodyBytes);
  const verifyConcurrency = readVerifyConcurrency(options.verifyConcurrency);
  const onEvent = readOnEvent(options.onEvent);
  const routes = new Map(entries.map(([name, route]) => [name, readRoute(name, route, storage)]));
  const store = readStoreConfig(options, [...routes.values()]);
  const paths = readStorePaths(store.store);
  // A store without its code fails like a missing setting: every request and api call answers it (M12-S2).
  const ready = paths.error ? async () => fail(paths.error) : environment;
  const config = {
    storage,
    routes,
    ready,
    basePath,
    trustedOrigins,
    multipartThreshold,
    plugins,
    maxFirstBytes: Math.max(0, ...plugins.map((plugin) => plugin.server?.firstBytes ?? 0)),
    logger,
    bodyLimits: bodyLimits(maxBodyBytes, [...routes.values()]),
    verifyConcurrency,
    onEvent,
    ...store,
    paths: paths.data ?? undefined,
  };
  announce(config, paths.error);
  return config;
}

/** The configuration an endpoint runs with: the environment has been read, so the token keys are known. */
export interface EndpointConfig extends ServerConfig {
  tokenKeys: TokenKeys;
}

/** What every endpoint receives: the request (for authorize and hooks), its parsed JSON body and the configuration. */
export interface EndpointInput {
  request: Request;
  body: unknown;
  config: EndpointConfig;
}
