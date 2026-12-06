import { describe, expect, it } from "vitest";
import {
  checksumProblem,
  cursorProblem,
  expiryProblem,
  keyProblem,
  limitProblem,
  objectOptionsProblem,
  partNumberProblem,
  partsProblem,
  prefixProblem,
  rangeProblem,
  sizeProblem,
  uploadIdProblem,
} from "./validate.ts";

describe("keyProblem", () => {
  it("accepts an ordinary key", () => {
    expect(keyProblem("users/42/avatars/01JD3K.png")).toBeNull();
  });

  it.each([
    ["empty", "", "The object key is empty. Pass a non-empty key."],
    ["a leading slash", "/leading", "The object key starts with a slash. Remove the leading slash."],
    ["a '..' in the middle", "a/../b", "The object key contains a '.' or '..' segment. Use plain path segments."],
  ])("rejects %s", (_name, key, message) => {
    expect(keyProblem(key)).toBe(message);
  });

  it("rejects control characters", () => {
    const message = "The object key contains control characters. Remove them.";
    expect(keyProblem("tab\there")).toBe(message);
    expect(keyProblem("del\u007fhere")).toBe(message);
  });

  it("measures the key in UTF-8 bytes: 512 two-byte characters fit, 513 do not", () => {
    expect(keyProblem("é".repeat(512))).toBeNull();
    expect(keyProblem("é".repeat(513))).toBe("The object key is longer than 1024 bytes. Use a shorter key.");
  });

  it("rejects a lone surrogate, which cannot be encoded into a URL", () => {
    expect(keyProblem("a\uD800b")).toBe(
      "The object key is not valid Unicode (it has a lone surrogate). Remove or replace that character.",
    );
  });
});

describe("objectOptionsProblem", () => {
  it("accepts printable ASCII content types and RFC 8187 encoded dispositions", () => {
    expect(objectOptionsProblem({ type: "text/plain; charset=utf-8" })).toBeNull();
    expect(objectOptionsProblem({ disposition: "attachment; filename*=UTF-8''%C5%82%C3%B3d%C5%BA.txt" })).toBeNull();
  });

  it("rejects a non-ASCII content type", () => {
    expect(objectOptionsProblem({ type: "text/plain; name=é" })).toBe(
      'The content type must be printable ASCII, such as "text/plain; charset=utf-8".',
    );
  });

  it("rejects a line feed in the disposition", () => {
    expect(objectOptionsProblem({ disposition: "inline\nx-forged: 1" })).toBe(
      "The content disposition must be printable ASCII. Percent-encode other characters, for example filename*=UTF-8''r%C3%A9sum%C3%A9.txt.",
    );
  });

  it("accepts valid metadata", () => {
    expect(objectOptionsProblem({ metadata: { "cloudrop-id": "01JD3K" } })).toBeNull();
  });

  it("rejects non-ASCII or control characters in metadata values", () => {
    const message = 'Metadata value for "a" must be printable ASCII. Encode other text first.';
    expect(objectOptionsProblem({ metadata: { a: "é" } })).toBe(message);
    expect(objectOptionsProblem({ metadata: { a: "a\nb" } })).toBe(message);
  });

  it("rejects leading or trailing spaces in metadata values, which Headers would trim", () => {
    const message = 'Metadata value for "a" must not start or end with a space. Trim it.';
    expect(objectOptionsProblem({ metadata: { a: " x" } })).toBe(message);
    expect(objectOptionsProblem({ metadata: { a: "x " } })).toBe(message);
  });

  it("rejects an invalid metadata name without echoing it", () => {
    const message = "A metadata name may contain only lowercase letters, digits and hyphens. Rename it.";
    expect(objectOptionsProblem({ metadata: { "Owner\nforged log line": "x" } })).toBe(message);
    expect(objectOptionsProblem({ metadata: { Owner: "x" } })).toBe(message);
  });

  it("counts name plus value bytes across all entries against the 2 KiB limit", () => {
    const message = "Metadata exceeds 2 KiB. Store large values in your database instead.";
    expect(objectOptionsProblem({ metadata: { a: "x".repeat(2047) } })).toBeNull();
    expect(objectOptionsProblem({ metadata: { a: "x".repeat(2048) } })).toBe(message);
    expect(objectOptionsProblem({ metadata: { a: "x".repeat(1500), b: "x".repeat(1500) } })).toBe(message);
  });
});

describe("numeric checks", () => {
  it("accepts sizes from 0 up to the limit", () => {
    expect(sizeProblem(0, 10)).toBeNull();
    expect(sizeProblem(10, 10)).toBeNull();
  });

  it("rejects sizes over the limit or negative", () => {
    expect(sizeProblem(11, 10)).toBe("Size is over the limit of 10 bytes. Upload a smaller file or split it.");
    expect(sizeProblem(-1, 10)).toBe("Size must be a whole number of bytes, zero or more.");
  });

  it("accepts expiries from 1 second up to 7 days", () => {
    expect(expiryProblem(1, 604_800)).toBeNull();
    expect(expiryProblem(604_800, 604_800)).toBeNull();
  });

  it("rejects expiries over 7 days or NaN", () => {
    const message = "Expiry must be a whole number of seconds between 1 and 604800.";
    expect(expiryProblem(604_801, 604_800)).toBe(message);
    expect(expiryProblem(Number.NaN, 604_800)).toBe(message);
  });

  it("accepts part numbers from 1 up to 10,000", () => {
    expect(partNumberProblem(1, 10_000)).toBeNull();
    expect(partNumberProblem(10_000, 10_000)).toBeNull();
  });

  it("rejects part numbers below 1 or above 10,000", () => {
    const message = "Part number must be between 1 and 10000.";
    expect(partNumberProblem(0, 10_000)).toBe(message);
    expect(partNumberProblem(10_001, 10_000)).toBe(message);
  });

  it("accepts a one-byte range", () => {
    expect(rangeProblem(0, 0)).toBeNull();
  });

  it("rejects reversed or negative ranges", () => {
    const message = "The byte range must satisfy 0 <= start <= end.";
    expect(rangeProblem(5, 4)).toBe(message);
    expect(rangeProblem(-1, 4)).toBe(message);
  });
});

describe("request token checks", () => {
  it("accepts a valid CRC32C checksum and undefined", () => {
    // CRC32C of "123456789" is 0xE3069283 (the published check value).
    expect(checksumProblem("4waSgw==")).toBeNull();
    expect(checksumProblem(undefined)).toBeNull();
  });

  it("rejects a non-canonical CRC32C sixth character or wrong byte count", () => {
    const message =
      'The CRC32C checksum must be the base64 of 4 bytes, such as "4waSgw==". Compute it from the exact bytes you send.';
    // A sixth character with set low bits encodes data that 4 bytes cannot hold.
    expect(checksumProblem("4waSgx==")).toBe(message);
    expect(checksumProblem("4waSgwAA")).toBe(message);
  });

  it("validates upload IDs", () => {
    const message = "The upload ID is empty or malformed. Pass the uploadId that createMultipart returned.";
    expect(uploadIdProblem("fake/upload+1==")).toBeNull();
    expect(uploadIdProblem("")).toBe(message);
    expect(uploadIdProblem("a b")).toBe(message);
  });

  it("rejects an empty list cursor", () => {
    expect(cursorProblem("")).toBe("The list cursor is empty or malformed. Pass the nextCursor of the previous page.");
  });

  it("rejects a list prefix with a lone surrogate", () => {
    expect(prefixProblem("a\uDC00")).toBe(
      "The list prefix is not valid Unicode (it has a lone surrogate). Remove or replace that character.",
    );
  });

  it("validates page sizes between 1 and 1000", () => {
    const message = "The page size must be between 1 and 1000.";
    expect(limitProblem(1)).toBeNull();
    expect(limitProblem(1000)).toBeNull();
    expect(limitProblem(0)).toBe(message);
    expect(limitProblem(1001)).toBe(message);
  });

  it("rejects empty part lists or parts without an ETag", () => {
    const message =
      "Pass at least one part, each with a part number between 1 and 10000 and the ETag the storage returned for it.";
    expect(partsProblem([], 10_000)).toBe(message);
    expect(partsProblem([{ partNumber: 1, etag: "" }], 10_000)).toBe(message);
  });
});
