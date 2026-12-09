// Every message the client writes. Each is a fixed sentence, at most with an HTTP status: never a URL, a token or what
// the storage service answered (spec §7.7).

import { CloudropError } from "../errors.ts";
import { retryAfterOf, waitAtLeast } from "../retry-after.ts";

/** `error` as the error of one file of a job: the same answer and wait, with `file` set and the original as its cause. */
export const withFile = (error: CloudropError, { id, file }: { id: string; file: File }): CloudropError =>
  // The spread copies the error's own fields (retryable, status, storageCode, parts, content), never its message, cause
  // or wait, which is not enumerable.
  waitAtLeast(
    new CloudropError(error.code, error.message, { ...error, file: { id, name: file.name }, cause: error }),
    retryAfterOf(error),
  );

export const aborted = (): CloudropError =>
  new CloudropError("ABORTED", "The upload was cancelled. Start it again to upload the file.");

/** start(), upload() and resume() after close(), before any request (M8-L1). */
export const clientClosed = (): CloudropError =>
  new CloudropError(
    "CLIENT_CLOSED",
    "This upload client was closed, so it starts no more uploads. Use a new client, such as the one of the user who is signed in now.",
  );

// The next three end a resume() before any request (resume design §2.1); storageUnavailable, below, answers
// resumable(), discard() and forget() when the browser's storage fails, never an upload.
export const uploadInUse = (): CloudropError =>
  new CloudropError(
    "UPLOAD_IN_USE",
    "This upload is being sent in this browser, in this tab or another. Finish or cancel it there, then try again.",
  );

export const notResumable = (): CloudropError =>
  new CloudropError(
    "NOT_FOUND",
    "This upload can no longer be resumed: it finished, was cancelled or expired. Start it again.",
  );

export const notSameFile = (): CloudropError =>
  new CloudropError(
    "INVALID_INPUT",
    "This is not the file the upload started with. Pick the same file again to resume it.",
  );

/** resume() without a file, when the source store has none for the upload (M14-C13). */
export const noSource = (): CloudropError =>
  new CloudropError(
    "INVALID_INPUT",
    "This browser no longer keeps this upload's file. Ask for the file again and pass it to resume().",
    { details: { reason: "no_local_source" } },
  );

// The next two end a discard() before any request (M3-U93); uploadInUse above does too.
export const notListed = (): CloudropError =>
  new CloudropError(
    "NOT_FOUND",
    "This upload is no longer in this browser's list: it finished, or was cancelled or discarded. Read the list again.",
  );

export const lockRefused = (): CloudropError =>
  new CloudropError(
    "BROWSER_STORAGE_ERROR",
    "The browser did not let this page lock the upload, so it was left as it was. Reload the page, then try again.",
  );

export const storageUnavailable = (): CloudropError =>
  new CloudropError(
    "BROWSER_STORAGE_ERROR",
    "The browser's storage for unfinished uploads could not be read or written. Uploads still work; resuming after a reload may not.",
  );

export const serverUnreachable = (): CloudropError =>
  new CloudropError("NETWORK_ERROR", "The upload server could not be reached. Check the connection, then try again.", {
    retryable: true,
  });

// The errors of requests that never left the page. Kept beside the error rather than as a field of CloudropError, which
// is public and would promise it.
const unsent = new WeakSet<CloudropError>();

/**
 * False only when the client gave `error`'s request up before sending it; a request that was sent may have reached the
 * server whatever came back. Only a /complete that left the page may have finished its file (M11-R82).
 */
export const wasSent = (error: CloudropError): boolean => !unsent.has(error);

function notSent(message: string, cause: unknown): CloudropError {
  const error = new CloudropError("NETWORK_ERROR", message, { retryable: true, cause });
  unsent.add(error);
  return error;
}

/** The headers option threw, rejected, gave what Headers refuses, or took longer than the request may (M8-L6). */
export const headersFailed = (cause: unknown): CloudropError =>
  notSent(
    "The headers option gave no headers for a request to the upload server, so it was not sent. Check the function passed as headers, then try again.",
    cause,
  );

/** The account option threw, rejected, gave what is not an account, or took longer than the request may (M10-A). */
export const accountFailed = (cause: unknown): CloudropError =>
  notSent(
    "The account option gave no account for a request to the upload server, so it was not sent. Check the function passed as account, then try again.",
    cause,
  );

// A page cannot tell a network failure from R2 refusing the URL itself (a bad signature, an expired URL): those answers
// carry no CORS headers (docs/research/r2-spike-findings.md, "Browser refusals and checksums, 2026-11-16"). A bucket
// CORS rule that misses the page's origin or a signed header fails the preflight instead, before any byte leaves, and
// ends as bucketBlocked below when every attempt failed so (M12-E7, M12-R60); on the fetch path it still ends here.
export const bucketUnreachable = (): CloudropError =>
  new CloudropError(
    "NETWORK_ERROR",
    "The file could not reach the storage service, or the storage service refused it. Try again, and contact the site owner if it keeps failing.",
    { retryable: true },
  );

/**
 * Every attempt of one PUT failed before the browser reported a byte sent, around a renewal the upload server answered
 * (M12-E7, M12-R60). Retryable, keeping the ticket: Firefox reports a dropped connection or a bad signature this way
 * too, and retry() passes once the rule, the network or the credentials are fixed.
 */
export const bucketBlocked = (): CloudropError =>
  new CloudropError(
    "BUCKET_BLOCKED",
    "The browser blocked every attempt to send the file to the storage service, while the upload server answers. The usual cause is the bucket's CORS rule: it must allow PUT from this page's origin with the headers cloudrop signs (run npx cloudrop doctor --origin <this origin>). A firewall or browser extension can block it the same way, and some browsers report a connection that keeps dropping, or a bad signature (wrong storage credentials, or the server's clock off), the same way too. Retry once it is fixed.",
    { retryable: true },
  );

/** A proxy's rate-limit page in front of the app: it passes, so it is retried (rulings S-4, S-7). */
export const serverBusy = (): CloudropError =>
  new CloudropError("RATE_LIMITED", "The upload server is busy. Try again in a moment.", { retryable: true });

/**
 * A non-JSON answer or one of the wrong shape: a wrong basePath, a proxy's page, or another cloudrop version. Worth
 * retrying from 500 on.
 */
export const unreadableAnswer = (status: number): CloudropError =>
  new CloudropError(
    "SERVER_ERROR",
    `The upload server sent an answer this client cannot read (HTTP ${status}). Check that basePath points at the cloudrop handler and that the server runs the same cloudrop version.`,
    { retryable: status >= 500 },
  );

export const signatureMismatch = (): CloudropError =>
  new CloudropError(
    "UPLOAD_REJECTED",
    "The storage service refused the file because its bytes do not match what the server signed. Pick the file again and start a new upload.",
  );

export const linkRefused = (): CloudropError =>
  new CloudropError(
    "UPLOAD_REJECTED",
    "The storage service refused the upload link, also after it was renewed. Check the server's clock and the storage credentials' permissions, then start the upload again.",
  );

export const uploadRejected = (status: number): CloudropError =>
  new CloudropError(
    "UPLOAD_REJECTED",
    `The storage service refused the file (HTTP ${status}). Start the upload again, and contact the site owner if it keeps failing.`,
  );

/** A resumed upload whose ticket can no longer sign the parts it lacks; the server's wording (M9-H3). */
export const uploadExpired = (): CloudropError =>
  new CloudropError("UPLOAD_EXPIRED", "This upload expired. Start it again to upload the file.");

/** A part sent to a multipart upload the bucket no longer has; the server's wording in completedBefore (M9-H4). */
export const uploadGone = (): CloudropError =>
  new CloudropError("NO_SUCH_UPLOAD", "This upload was aborted or has expired. Start it again.");

// The next two repeat the server's wording for the same conditions (storageFailure in server/http.ts), which the
// client cannot import.
export const storageBusy = (): CloudropError =>
  new CloudropError("RATE_LIMITED", "The storage service is busy. Try again in a moment.", { retryable: true });

export const storageDown = (): CloudropError =>
  new CloudropError("STORAGE_ERROR", "The storage service failed. Try again in a moment.", { retryable: true });
