// Contract: M14-F3. A CloudropError kept as JSON (in state, in a log, across a worker boundary) holds what a client
// may be sent, its file and its wait, and never the storage's own status or code.

import { describe, expect, it } from "vitest";
import { CloudropError } from "./errors.ts";
import { waitAtLeast } from "./retry-after.ts";

describe("CloudropError as JSON", () => {
  it("keeps the wait, which a spread copy loses, and the details", () => {
    const error = waitAtLeast(
      new CloudropError("QUOTA_EXCEEDED", "The album is full.", {
        retryable: true,
        details: { reason: "album_quota_exceeded", limit: 500, unit: "files", scope: "container" },
        file: { id: "f1", name: "a.png" },
      }),
      4200,
    );
    expect({ ...error }).not.toHaveProperty("retryAfter");
    expect(JSON.parse(JSON.stringify(error))).toEqual({
      name: "CloudropError",
      code: "QUOTA_EXCEEDED",
      message: "The album is full.",
      retryable: true,
      details: { reason: "album_quota_exceeded", limit: 500, unit: "files", scope: "container" },
      file: { id: "f1", name: "a.png" },
      retryAfter: 5,
    });
  });

  it("leaves out the storage's status and code and the cause", () => {
    const error = new CloudropError("STORAGE_DENIED", "The storage refused the request.", {
      status: 403,
      storageCode: "SignatureDoesNotMatch",
      cause: new Error("Credential=AKIAEXAMPLE"),
    });
    expect(JSON.parse(JSON.stringify(error))).toEqual({
      name: "CloudropError",
      code: "STORAGE_DENIED",
      message: "The storage refused the request.",
      retryable: false,
    });
  });
});
