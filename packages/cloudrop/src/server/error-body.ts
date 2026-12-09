// What of an error leaves the server (spec §7.4): the body every refusal and every rejected file is sent as. Each field
// is copied by its own rule, because a callback or a plugin in plain JavaScript is not held to the types.

import type { CloudropError, ErrorDetails } from "../errors.ts";
import { type ErrorBody, isRefusedKind } from "../protocol/types.ts";

/** A MIME type's longest form: RFC 6838 §4.2 allows the type and the subtype 127 characters each. */
const MAX_TYPE_LENGTH = 255;
const REASONS = ["mismatch", "refused", "not-accepted"] as const;
const isType = (value: unknown): boolean => typeof value === "string" && value.length <= MAX_TYPE_LENGTH;

/** A sub-reason is an identifier, never a sentence: no spaces, so no prose, path or stack fits (M14-F2). */
const DETAIL_REASON = /^[a-z0-9:_-]{1,64}$/i;
const DETAIL_SCOPE = /^[a-z0-9_-]{1,32}$/i;
const DETAIL_UNITS: readonly unknown[] = ["bytes", "files", "seconds"];
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * The details a client may be sent: each field only when it fits its form, copied one by one, so no other key of the
 * object and no value of another shape leaves the server. Undefined when nothing fits (M14-F2).
 */
function sentDetails(given: unknown): ErrorDetails | undefined {
  if (typeof given !== "object" || given === null) return undefined;
  const { reason, limit, actual, unit, scope } = given as Record<string, unknown>;
  const details: ErrorDetails = {};
  if (typeof reason === "string" && DETAIL_REASON.test(reason)) details.reason = reason;
  if (isCount(limit)) details.limit = limit;
  if (isCount(actual)) details.actual = actual;
  if (DETAIL_UNITS.includes(unit)) details.unit = unit as ErrorDetails["unit"];
  if (typeof scope === "string" && DETAIL_SCOPE.test(scope)) details.scope = scope;
  return Object.keys(details).length > 0 ? details : undefined;
}

/**
 * Only the code, message, retryable flag, part numbers, a type refusal's `content` and the `details` leave the server:
 * never a cause, stack or storage code. `retryable` is sent as a boolean and the part numbers only with PARTS_MISSING,
 * or the client could not read the body (M12-R34, M12-R31). `content` is sent as two MIME types, one of three reasons
 * and, with "refused", a kind of the closed set, copied field by field, or not at all: a plugin in plain JavaScript can
 * put a file's key or a whole object there (M11-K3, M11-R137, M12-E6). A kind alone that does not fit is dropped and
 * the rest kept. `details` follows the same rule, field by field (M14-F2).
 */
export function errorBody(error: CloudropError): ErrorBody {
  const body: ErrorBody = { code: error.code, message: error.message, retryable: error.retryable === true };
  if (error.code === "PARTS_MISSING" && Array.isArray(error.parts))
    body.parts = error.parts.filter((part) => Number.isSafeInteger(part) && part > 0);
  const { content } = error;
  // The types say what these fields are; a plugin in plain JavaScript is not held to them.
  const typed = content && isType(content.declared) && (content.detected === undefined || isType(content.detected));
  if (typed && REASONS.includes(content.reason)) {
    const { declared, detected, reason, kind } = content;
    body.content = { declared, detected, reason };
    if (reason === "refused" && isRefusedKind(kind)) body.content.kind = kind;
  }
  const details = sentDetails(error.details);
  if (details) body.details = details;
  return body;
}
