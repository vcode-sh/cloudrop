// cloudrop.handler: Request in, Response out, never a throw. Routing, method, origin, content type and body cap are
// checked here once, before any endpoint runs.

import { CloudropError, type Result } from "../errors.ts";
import { isPlainObject } from "../input.ts";
import type { Endpoint } from "../protocol/types.ts";
import { handleAbort, handleAbortBatch } from "./abort.ts";
import { developmentBucketCheck } from "./bucket-check.ts";
import { handleComplete } from "./complete.ts";
import { handleCompleteBatch } from "./complete-batch.ts";
import type { EndpointInput, ServerConfig } from "./config.ts";
import { contain, emit } from "./events.ts";
import {
  checkOrigin,
  errorResponse,
  hasKnownCode,
  isJsonRequest,
  jsonResponse,
  originNotAllowed,
  preflight,
  type ResponseHeaders,
  readJson,
  retryAfterHeaders,
  serverError,
  statusOf,
} from "./http.ts";
import { isExactOrigin } from "./origins.ts";
import type { Logger } from "./plugins.ts";
import { handleSign } from "./sign.ts";
import { handleUpload } from "./upload.ts";

type EndpointHandler = (input: EndpointInput) => Promise<Result<object>>;

const ENDPOINTS = {
  upload: handleUpload,
  sign: handleSign,
  complete: handleComplete,
  "complete-batch": handleCompleteBatch,
  abort: handleAbort,
  "abort-batch": handleAbortBatch,
} satisfies Record<Endpoint, EndpointHandler>;

function endpointOf(request: Request, basePath: string): keyof typeof ENDPOINTS | null {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith(`${basePath}/`)) return null;
  const name = pathname.slice(basePath.length + 1);
  // hasOwn, not `in`: "constructor" and "toString" are not endpoints.
  return Object.hasOwn(ENDPOINTS, name) ? (name as keyof typeof ENDPOINTS) : null;
}

/**
 * The application's logger, unable to break an answer: a logger that throws, or returns a rejected promise, while
 * reporting a failure must not turn the handler's Response into a rejection or an unhandled rejection.
 */
function contained(logger: Logger): Logger {
  // No report: there is nowhere left to report a failing logger.
  return {
    error: (message, error) => contain(() => logger.error(message, error)),
    warn: (message) => contain(() => logger.warn(message)),
  };
}

interface Reporters {
  /** A refused origin, of a POST or of its preflight, that may be the app's own behind a proxy. */
  origin(request: Request): void;
  /** Settings still missing from the environment. */
  notReady(error: CloudropError): void;
  /** Development-only bucket check for the resolved browser origin (null when untrusted or originless). */
  devBucket(origin: string | null): void;
}

/** Known route name from an `/upload` body for `request.refused`; never echoes unknown client text. */
function routeOf(endpoint: Endpoint | null, body: unknown, config: ServerConfig): string | null {
  if (endpoint !== "upload" || !isPlainObject(body) || typeof body.route !== "string") return null;
  return config.routes.has(body.route) ? body.route : null;
}

function refused(
  config: ServerConfig,
  startedAt: number,
  endpoint: Endpoint | null,
  route: string | null,
  error: CloudropError,
  headers?: ResponseHeaders,
): Response {
  const sent = hasKnownCode(error) ? error : serverError();
  emit(config, {
    type: "request.refused",
    endpoint,
    route,
    code: sent.code,
    status: statusOf(sent),
    retryable: sent.retryable,
    durationMs: Date.now() - startedAt,
  });
  return errorResponse(sent, headers);
}

async function runEndpoint(
  endpoint: Endpoint,
  request: Request,
  body: unknown,
  cors: ResponseHeaders,
  config: ServerConfig,
  report: Reporters,
  startedAt: number,
): Promise<Response> {
  const route = routeOf(endpoint, body, config);
  try {
    const ready = await config.ready();
    if (ready.error) {
      report.notReady(ready.error);
      // Retryable: the environment is read again on each request, so a fix recovers the uploads in flight (M4-F16).
      const notReady = new CloudropError("SERVER_ERROR", "The upload server is not ready. Try again in a moment.", {
        retryable: true,
      });
      return refused(config, startedAt, endpoint, route, notReady, cors);
    }
    const result = await ENDPOINTS[endpoint]({
      request,
      body,
      config: { ...config, tokenKeys: ready.data },
    });
    // An /upload that refused files storage could not start answers the wait the storage asked for (M12-E5).
    if (!result.error) {
      return jsonResponse(result.data, 200, { ...cors, ...retryAfterHeaders(result.data, cors) });
    }
    if (!hasKnownCode(result.error)) {
      config.logger.error(
        `cloudrop: /${endpoint} failed with an error code the server cannot send, so the client got a generic 500. Return a CloudropError with one of cloudrop's server codes, not a client-only code such as ABORTED.`,
        result.error,
      );
    }
    // /complete already emits upload.complete_failed for every endpoint failure; every other endpoint emits request.refused.
    return endpoint === "complete"
      ? errorResponse(result.error, cors)
      : refused(config, startedAt, endpoint, route, result.error, cors);
  } catch (error) {
    // A throw here is a bug in the application's callbacks, a plugin, or cloudrop: the details go to the log only.
    config.logger.error(`cloudrop: /${endpoint} failed on the server.`, error);
    return refused(config, startedAt, endpoint, route, serverError(), cors);
  }
}

async function answer(request: Request, config: ServerConfig, report: Reporters): Promise<Response> {
  const startedAt = Date.now();
  const endpoint = endpointOf(request, config.basePath);
  const deny = (error: CloudropError, headers?: ResponseHeaders) =>
    refused(config, startedAt, endpoint, null, error, headers);
  if (endpoint === null) {
    report.devBucket(null);
    return deny(new CloudropError("NOT_FOUND", "There is no cloudrop endpoint at this path. Check basePath."));
  }
  if (request.method !== "POST" && request.method !== "OPTIONS") {
    report.devBucket(null);
    return deny(new CloudropError("METHOD_NOT_ALLOWED", "Send this request as POST."), { allow: "POST, OPTIONS" });
  }
  const origin = await checkOrigin(request, config.trustedOrigins, config.logger);
  report.devBucket(origin.allowed ? origin.browserOrigin : null);
  if (!origin.allowed) {
    if (!origin.error) report.origin(request);
    return deny(origin.error ?? originNotAllowed());
  }
  if (request.method === "OPTIONS") {
    if (request.headers.get("access-control-request-method") !== "POST") {
      return deny(
        new CloudropError(
          "METHOD_NOT_ALLOWED",
          "This OPTIONS request is not a CORS preflight for POST. Send the request as POST.",
        ),
        { allow: "POST, OPTIONS" },
      );
    }
    return preflight(request, origin.cors);
  }
  if (!isJsonRequest(request)) {
    return deny(
      new CloudropError("UNSUPPORTED_MEDIA_TYPE", "Send the request body as JSON with Content-Type: application/json."),
      origin.cors,
    );
  }
  const body = await readJson(request, config.bodyLimits[endpoint]);
  if (body.error) return deny(body.error, origin.cors);
  return runEndpoint(endpoint, request, body.data, origin.cors, config, report, startedAt);
}

/** Enough for the few origins an operator needs to see, too few for a flood of cross-site requests to matter. */
const MAX_HINTED_ORIGINS = 16;

/**
 * Warns once per refused origin, for at most MAX_HINTED_ORIGINS origins per handler. Behind a proxy that terminates
 * TLS or rewrites Host, the app's own pages look cross-origin. Refusing them is right (no forwarded header is
 * trusted), but the fix, listing the public origin in trustedOrigins, is not obvious from a 403.
 */
function originHint(logger: Logger): (request: Request) => void {
  const hinted = new Set<string>();
  return (request) => {
    const origin = request.headers.get("origin");
    // Only an exact origin is echoed: any other value is client text.
    if (!isExactOrigin(origin) || hinted.has(origin) || hinted.size >= MAX_HINTED_ORIGINS) return;
    hinted.add(origin);
    logger.warn(
      `cloudrop: refused a request from ${origin}, but this server sees its own origin as ${new URL(request.url).origin}. If a proxy terminates TLS or rewrites Host, add the app's public origin to trustedOrigins.`,
    );
  };
}

/**
 * Logs a missing environment setting once, not on every request it fails; again only when the problem changes, such as
 * after a partial fix.
 */
function notReadyReport(logger: Logger): (error: CloudropError) => void {
  let reported: string | undefined;
  return (error) => {
    if (error.message === reported) return;
    reported = error.message;
    logger.error(`cloudrop: every request answers 500 until this is fixed. ${error.message}`, error);
  };
}

export function createHandler(given: ServerConfig): (request: Request) => Promise<Response> {
  const config = { ...given, logger: contained(given.logger) };
  const report: Reporters = {
    origin: originHint(config.logger),
    notReady: notReadyReport(config.logger),
    devBucket: developmentBucketCheck(config),
  };
  return async (request) => {
    try {
      return await answer(request, config, report);
    } catch (error) {
      // The endpoints catch their own failures: what lands here is an input that is not a Request.
      config.logger.error("cloudrop: the handler failed before any endpoint ran. Pass it a Fetch API Request.", error);
      return errorResponse(serverError());
    }
  };
}
