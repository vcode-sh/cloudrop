// What `authorize` returns to refuse an upload, and how the handler recognises and answers it.

import { CloudropError, type CloudropErrorCode, type ErrorDetails } from "../errors.ts";
import { isPlainObject } from "../input.ts";
import { MAX_RETRY_AFTER_SECONDS, retryAfterOf, waitAtLeast } from "../retry-after.ts";
import { serverError } from "./http.ts";
import type { Logger } from "./plugins.ts";

// Symbol.for, not Symbol(): two copies of cloudrop in one app must recognise each other's refusals, or one would read
// as a signed-in user.
const DENIED: unique symbol = Symbol.for("cloudrop.unauthorized");

/**
 * Returned by `authorize` to refuse an upload: `unauthorized()` answers UNAUTHORIZED (401), `forbidden()` FORBIDDEN
 * (403), with `message` and, when it was given some, `details`.
 */
export interface Refusal {
  readonly [DENIED]: true;
  /** Absent on a refusal from a copy of cloudrop that predates forbidden(): it means UNAUTHORIZED. */
  readonly code?: "UNAUTHORIZED" | "FORBIDDEN";
  readonly message: string;
  /** What the refusal is about, as data, sent to the client as the error's `details`. */
  readonly details?: ErrorDetails;
}

const SIGN_IN_MESSAGE = "Sign in to upload files here.";
const NOT_ALLOWED_MESSAGE =
  "You are not allowed to upload files here. Ask the site owner for access if you think this is wrong.";

const refuse = (code: "UNAUTHORIZED" | "FORBIDDEN", message: string, details: ErrorDetails | undefined): Refusal => ({
  [DENIED]: true,
  code,
  message,
  ...(details && { details }),
});

/**
 * For a caller who is not signed in. `details` reaches the client as `error.details`, for an app that words the
 * refusal itself: `unauthorized("Your session has ended.", { details: { reason: "session_expired" } })`.
 */
export function unauthorized(message: string = SIGN_IN_MESSAGE, options?: { details?: ErrorDetails }): Refusal {
  return refuse("UNAUTHORIZED", message, options?.details);
}

/**
 * For a signed-in caller who may not upload this: a quota, a plan or a role. `details` reaches the client as
 * `error.details`, for an app that words the refusal itself or branches on why:
 * `forbidden("This album is locked.", { details: { reason: "album_locked:exported" } })`.
 */
export function forbidden(message: string = NOT_ALLOWED_MESSAGE, options?: { details?: ErrorDetails }): Refusal {
  return refuse("FORBIDDEN", message, options?.details);
}

/** Only a plain object carrying the brand refuses: a Response or an Error is never read as a refusal or as a user. */
export function isRefusal(value: unknown): value is Refusal {
  return isPlainObject(value) && (value as Partial<Refusal>)[DENIED] === true;
}

/** A refusal built by plain JavaScript or another copy of cloudrop may lack a code or a message; it still refuses. */
export function refusalError(refusal: Refusal): CloudropError {
  const forbids = refusal.code === "FORBIDDEN";
  const fallback = forbids ? NOT_ALLOWED_MESSAGE : SIGN_IN_MESSAGE;
  const message = typeof refusal.message === "string" && refusal.message !== "" ? refusal.message : fallback;
  // The answer's allow-list copies the details field by field, so a refusal built by hand cannot send anything else.
  return new CloudropError(forbids ? "FORBIDDEN" : "UNAUTHORIZED", message, { details: refusal.details });
}

/**
 * For a caller who sends too many uploads: RATE_LIMITED, retryable, answered 429 with `Retry-After` of `seconds`
 * rounded up, at least 1 and at most a day. The client waits that long before it asks again, or, past its own 20-second
 * cap, leaves the file failed and retryable for the app's `retry()`.
 */
export function rateLimited(seconds: number, message?: string): CloudropError {
  if (!Number.isFinite(seconds) || seconds < 0) {
    // A string from plain JavaScript is named as one: "It got 30." would read as though 30 were fine.
    const got =
      typeof seconds === "number"
        ? String(seconds)
        : typeof seconds === "string"
          ? `the string ${JSON.stringify(seconds)}`
          : `a value of type ${typeof seconds}`;
    throw new TypeError(`rateLimited(seconds) takes a number of seconds of 0 or more, such as 30. It got ${got}.`);
  }
  // The header's cap, so the default message says the wait the header sends (M12-E3).
  const wait = Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(seconds)));
  const text = message ?? `Too many upload requests. Try again in ${wait} ${wait === 1 ? "second" : "seconds"}.`;
  return waitAtLeast(new CloudropError("RATE_LIMITED", text, { retryable: true }), wait * 1000);
}

/**
 * The codes each endpoint's hooks may refuse with. At /upload, `authorize`, a plugin's `beforeUpload` and the route's
 * `admit` (spec 1.0 §2a, M12-E1, M14-S2). At /complete and /complete-batch, a plugin's `afterVerify`, the route's
 * `onComplete` and `onCompleteBatch`, and a replacing completion's `onDelete`: what those hooks can say about a stored
 * file or its owner, such as contentChecks()'s FILE_TYPE_NOT_ALLOWED (M12-R31, M14-S5).
 */
const REFUSALS = {
  "/upload": [
    "UNAUTHORIZED",
    "FORBIDDEN",
    "QUOTA_EXCEEDED",
    "RATE_LIMITED",
    "FILE_TOO_LARGE",
    "FILE_TYPE_NOT_ALLOWED",
    "TOO_MANY_FILES",
    "INVALID_METADATA",
    "INVALID_INPUT",
    "SERVER_ERROR",
  ],
  "/complete": [
    "UNAUTHORIZED",
    "FORBIDDEN",
    "QUOTA_EXCEEDED",
    "RATE_LIMITED",
    "FILE_TOO_LARGE",
    "FILE_TYPE_NOT_ALLOWED",
    "INVALID_METADATA",
    "VERIFICATION_FAILED",
    "SERVER_ERROR",
  ],
} satisfies Record<string, readonly CloudropErrorCode[]>;

/**
 * The answer to a request to `endpoint` that `source` refused with `error`: rebuilt from its code, message, retryable
 * flag, content, details and wait, so its parts, file and cause stay on the server. RATE_LIMITED is always retryable. Any other
 * code than the endpoint's is a bug of the app's, answered as the generic 500 and logged with the codes it may use.
 */
function rebuilt(endpoint: keyof typeof REFUSALS, error: CloudropError, source: string, logger: Logger): CloudropError {
  const allowed: readonly CloudropErrorCode[] = REFUSALS[endpoint];
  if (!allowed.includes(error.code)) {
    logger.error(
      `cloudrop: ${source} returned ${error.code}, which ${endpoint} cannot send. Return one of ${allowed.join(", ")}.`,
      error,
    );
    return serverError();
  }
  const { code, message, content, details } = error;
  // RATE_LIMITED always says "try again later": a hand-built one without retryable would never be retried (M12-E1).
  const retryable = error.retryable === true || code === "RATE_LIMITED";
  return waitAtLeast(new CloudropError(code, message, { retryable, content, details }), retryAfterOf(error));
}

/** The answer to an /upload, or to one of its files, that `source` (authorize, a plugin, admit) refused with `error`. */
export const uploadRefusal = (error: CloudropError, source: string, logger: Logger): CloudropError =>
  rebuilt("/upload", error, source, logger);

/** The answer to a completion that `source` (a plugin's afterVerify, onComplete, onDelete) refused with `error`. */
export const completeRefusal = (error: CloudropError, source: string, logger: Logger): CloudropError =>
  rebuilt("/complete", error, source, logger);
