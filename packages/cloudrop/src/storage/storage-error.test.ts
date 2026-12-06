import { describe, expect, it } from "vitest";
import { storageError } from "./storage-error.ts";

const xml = (code: string) => `<?xml version="1.0"?><Error><Code>${code}</Code><Message>raw text</Message></Error>`;

describe("storageError", () => {
  it.each([
    [404, xml("NoSuchUpload"), "NO_SUCH_UPLOAD", false, "NoSuchUpload"],
    [404, xml("NoSuchKey"), "NOT_FOUND", false, "NoSuchKey"],
    [404, xml("NoSuchBucket"), "STORAGE_ERROR", false, "NoSuchBucket"],
    [412, xml("PreconditionFailed"), "ALREADY_EXISTS", false, "PreconditionFailed"],
    [400, xml("InvalidPart"), "INVALID_PART", false, "InvalidPart"],
    [400, xml("BadDigest"), "CHECKSUM_MISMATCH", false, "BadDigest"],
    [403, xml("SignatureDoesNotMatch"), "STORAGE_DENIED", false, "SignatureDoesNotMatch"],
    [403, xml("RequestTimeTooSkewed"), "STORAGE_DENIED", false, "RequestTimeTooSkewed"],
    [403, xml("ExpiredRequest"), "STORAGE_DENIED", false, "ExpiredRequest"],
    // R2 answers an unknown access key with 401: a bare one to HEAD, "Unauthorized" in the body otherwise (M9-H5).
    [401, xml("Unauthorized"), "STORAGE_DENIED", false, "Unauthorized"],
    [429, xml("ServiceUnavailable"), "RATE_LIMITED", true, "ServiceUnavailable"],
    [503, "", "RATE_LIMITED", true, undefined],
    [500, xml("InternalError"), "STORAGE_ERROR", true, "InternalError"],
    [501, xml("NotImplemented"), "STORAGE_ERROR", false, "NotImplemented"],
    [504, "<html><body>Gateway Timeout</body></html>", "STORAGE_ERROR", true, undefined],
    // AWS sends the code RequestTimeout with 400, and its SDKs retry it.
    [400, xml("RequestTimeout"), "STORAGE_ERROR", true, "RequestTimeout"],
    // A PutObject may be sent again, a multipart upload must be started again: not the same request, so not retryable.
    [409, xml("ConditionalRequestConflict"), "STORAGE_ERROR", false, "ConditionalRequestConflict"],
    [409, xml("OperationAborted"), "STORAGE_ERROR", true, "OperationAborted"],
    [416, xml("InvalidRange"), "STORAGE_ERROR", false, "InvalidRange"],
    [301, xml("PermanentRedirect"), "STORAGE_ERROR", false, "PermanentRedirect"],
    [400, xml("AuthorizationHeaderMalformed"), "STORAGE_ERROR", false, "AuthorizationHeaderMalformed"],
    [400, `<Error><Code>${"A".repeat(65)}</Code></Error>`, "STORAGE_ERROR", false, undefined],
  ] as const)("maps HTTP %i %s to %s", (status, body, expected, retryable, storageCode) => {
    const error = storageError(status, body);
    expect(error.code).toBe(expected);
    expect(error.retryable).toBe(retryable);
    expect(error.status).toBe(status);
    expect(error.storageCode).toBe(storageCode);
  });

  // M12-E3: the wait travels on the error, so the handler answers it, the client honours it and the app reads it as
  // `retryAfter` (M12-R70). A refusal that is final has nothing to wait for.
  it.each([
    { status: 503, header: "7", retryAfter: 7 },
    { status: 503, header: null, retryAfter: undefined },
    { status: 403, header: "7", retryAfter: undefined },
  ])("records a wait of $retryAfter s for HTTP $status with Retry-After $header", ({ status, header, retryAfter }) => {
    expect(storageError(status, xml("SlowDown"), 0, header).retryAfter).toBe(retryAfter);
  });

  it("never copies the storage service's message or code into the error message", () => {
    const { message } = storageError(400, xml("InvalidArgument"));
    expect(message).not.toContain("raw text");
    expect(message).not.toContain("InvalidArgument");
  });
});
