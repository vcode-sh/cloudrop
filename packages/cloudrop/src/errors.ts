import { retryAfterSeconds } from "./retry-after.ts";

export type CloudropErrorCode =
  // Storage driver.
  | "INVALID_INPUT"
  | "INVALID_CONFIG"
  | "STORAGE_UNREACHABLE"
  | "STORAGE_DENIED"
  | "STORAGE_ERROR"
  | "RATE_LIMITED"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "NO_SUCH_UPLOAD"
  | "INVALID_PART"
  | "CHECKSUM_MISMATCH"
  // Upload endpoints (spec §5, §7).
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "ORIGIN_NOT_ALLOWED"
  | "METHOD_NOT_ALLOWED"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "BODY_TOO_LARGE"
  | "UNKNOWN_ROUTE"
  | "INVALID_METADATA"
  | "TOO_MANY_FILES"
  | "FILE_TOO_LARGE"
  | "FILE_TYPE_NOT_ALLOWED"
  // The client's account (M10-A): the page belongs to another account than the session's.
  | "ACCOUNT_CHANGED"
  // Database store (M5 spec §5.3): a file over its owner's quota.
  | "QUOTA_EXCEEDED"
  | "INVALID_TOKEN"
  | "UPLOAD_EXPIRED"
  | "NOT_UPLOADED"
  | "PARTS_MISSING"
  | "VERIFICATION_FAILED"
  | "SERVER_ERROR"
  // Client (spec §6.2): never sent by the server.
  | "UPLOAD_REJECTED"
  | "ABORTED"
  | "NETWORK_ERROR"
  // The browser could not reach the bucket while the upload server answers: usually its CORS rule (M12-E7).
  | "BUCKET_BLOCKED"
  | "UPLOAD_IN_USE"
  | "CLIENT_CLOSED"
  // The browser's own storage for resume records (IndexedDB) or its Web Locks failed: never the bucket (M12-A7).
  | "BROWSER_STORAGE_ERROR";

/** Codes only the client produces; the server's status table has no entry for them. */
export type ClientErrorCode =
  | "UPLOAD_REJECTED"
  | "ABORTED"
  | "NETWORK_ERROR"
  | "BUCKET_BLOCKED"
  | "UPLOAD_IN_USE"
  | "CLIENT_CLOSED"
  | "BROWSER_STORAGE_ERROR";

/**
 * What a file `contentChecks()` refused is: a web page, a program, a Windows installer, a script, an SVG image
 * or another XML type, or "denied" for a type only the app's `deny` refuses. A kind wins over "denied".
 */
export type RefusedKind = "web-page" | "program" | "installer" | "script" | "svg" | "xml" | "denied";

/** What a type check found in a file it refused. The two types are MIME types, never a name, key or byte. */
export interface ContentRefusal {
  /** The type the file was sent as. */
  declared: string;
  /**
   * The type the file's first bytes show, when they decided. Absent when the declared type alone was refused, as at
   * `/upload`, where no bytes exist yet.
   */
  detected?: string;
  /**
   * "mismatch": the content is another type than declared. "refused": `detected`, or `declared` without it, is a kind
   * this server refuses (a web page, a program, a script, an XML type the route does not name, a `deny` entry).
   * "not-accepted": the file was sent untyped and its content's type is not in the route's `accept`.
   */
  reason: "mismatch" | "refused" | "not-accepted";
  /**
   * With "refused" only: what the refused type is, for an app that words the refusal itself. A newer server may name a
   * kind this client does not know: it is left out, and `message` still explains the refusal.
   */
  kind?: RefusedKind;
}

/**
 * What an error is about, as data: for an app that words the error itself, in its users' language, or branches on why
 * it was refused. Every field is optional. The server sends only values that fit their field and drops the rest, so
 * `details` never carries prose, a key or a stack.
 */
export interface ErrorDetails {
  /**
   * The sub-reason, the server's or the app's own: 1 to 64 letters, digits, ":", "_" or "-", such as
   * "account_erasing", "quota_exceeded" or "album_locked:exported".
   */
  reason?: string;
  /** The limit that was passed: bytes for a size or a quota, a count for files. A whole number of 0 or more. */
  limit?: number;
  /** What was measured against the limit: the file's size, the number of files. A whole number of 0 or more. */
  actual?: number;
  /** What `limit` and `actual` count. */
  unit?: "bytes" | "files" | "seconds";
  /** Where the limit applies, such as "file", "account" or "container": 1 to 32 letters, digits, "_" or "-". */
  scope?: string;
}

export interface CloudropErrorOptions {
  retryable?: boolean;
  status?: number;
  storageCode?: string;
  /** PARTS_MISSING: the part numbers to upload again. */
  parts?: readonly number[];
  /** FILE_TYPE_NOT_ALLOWED: what the check found. Left out of an error with any other code. */
  content?: ContentRefusal;
  /** What the error is about, as data: a reason, a limit, the value measured against it. */
  details?: ErrorDetails;
  /** The file of a job this error belongs to. */
  file?: { id: string; name: string };
  cause?: unknown;
}

/** What `JSON.stringify` keeps of a CloudropError: what a client may be sent, the file and the wait. */
export interface CloudropErrorJson {
  name: "CloudropError";
  code: CloudropErrorCode;
  message: string;
  retryable: boolean;
  parts?: readonly number[];
  content?: ContentRefusal;
  details?: ErrorDetails;
  file?: { id: string; name: string };
  /** Whole seconds, as the `retryAfter` getter answers. */
  retryAfter?: number;
}

/**
 * Every CloudropError carries this registered symbol, so the server reads an error built by a second installed copy of
 * cloudrop (an adapter's or a plugin's own) as one of its own (M12-R2).
 */
const BRAND: unique symbol = Symbol.for("cloudrop.error");

export class CloudropError extends Error {
  readonly code: CloudropErrorCode;
  readonly retryable: boolean;
  /** The HTTP status the storage service answered, for logs. The handler's own answer takes its status from `code`. */
  readonly status: number | undefined;
  /** The storage service's own error code, for logs. Never shown to end users. */
  readonly storageCode: string | undefined;
  /**
   * PARTS_MISSING only: the part numbers the client must upload again before it retries `/complete`. With `content`,
   * the only fields besides `code`, `message` and `retryable` that reach the client. Undefined for every other code.
   */
  readonly parts: readonly number[] | undefined;
  /**
   * FILE_TYPE_NOT_ALLOWED from a type check such as `contentChecks()`: the type the file was sent as, the type its
   * bytes show and why it was refused, for an app that words the refusal itself. Undefined for every other error.
   */
  readonly content: ContentRefusal | undefined;
  /**
   * What the error is about, as data, for an app that words it itself: the limit and the size of FILE_TOO_LARGE, the
   * `reason` an app's own refusal gave. Reaches the client. Undefined when the error carries none.
   */
  readonly details: ErrorDetails | undefined;
  /** The file of a job this error belongs to; undefined for an error of the whole job or of the server. */
  readonly file: { id: string; name: string } | undefined;

  constructor(code: CloudropErrorCode, message: string, options: CloudropErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = "CloudropError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.status = options.status;
    this.storageCode = options.storageCode;
    this.parts = options.parts;
    this.content = code === "FILE_TYPE_NOT_ALLOWED" ? options.content : undefined;
    this.details = options.details;
    this.file = options.file;
    // Not enumerable, so logs, JSON and equality checks see the error's fields only.
    Object.defineProperty(this, BRAND, { value: true });
  }

  /**
   * How long to wait before trying again, in whole seconds (at most 86,400), when the answer said: the `Retry-After` of
   * a refusal such as `rateLimited(seconds)` or of a busy storage service. Undefined when no wait is known. On the
   * client, a wait over 20 seconds is not waited for: the file fails retryable, and this says when `retry()` may pass.
   */
  get retryAfter(): number | undefined {
    // Read from the one recorded wait the server answers and the client honours, never stored twice (M12-R70).
    return retryAfterSeconds(this);
  }

  /**
   * What `JSON.stringify(error)` and a copy kept in state hold: the fields a client may be sent, `file`, and
   * `retryAfter`, which is a getter and so is lost by a spread copy (`{ ...error }`). Never the storage's status or
   * code, nor the cause.
   */
  toJSON(): CloudropErrorJson {
    const { code, message, retryable, parts, content, details, file, retryAfter } = this;
    // JSON.stringify leaves out a key whose value is undefined, so an absent field stays absent.
    return { name: "CloudropError", code, message, retryable, parts, content, details, file, retryAfter };
  }
}

/** A CloudropError of this copy of cloudrop or of another copy from 1.0 on: `instanceof` sees only this copy's. */
export function isCloudropError(value: unknown): value is CloudropError {
  return value instanceof Error && (value as { [BRAND]?: true })[BRAND] === true;
}

export type Result<T> = { data: T; error: null } | { data: null; error: CloudropError };

export function ok<T>(data: T): Result<T> {
  return { data, error: null };
}

export function fail(error: CloudropError): { data: null; error: CloudropError } {
  return { data: null, error };
}

/**
 * One file refused at /upload because its owner's quota has no room for it (M5-T5): per file, not retryable. `limit` is
 * the owner's quota and `size` the file's, both in bytes, for the error's `details`.
 */
export function quotaExceeded(limit?: number, size?: number): CloudropError {
  return new CloudropError(
    "QUOTA_EXCEEDED",
    "Your storage limit is reached. Delete some files or ask for more space, then try again.",
    { details: { reason: "quota_exceeded", limit, actual: size, unit: "bytes", scope: "account" } },
  );
}

/** Construction-time configuration errors are thrown, never returned: they need a code change, not a retry. */
export function configError(message: string): CloudropError {
  return new CloudropError("INVALID_CONFIG", message);
}
