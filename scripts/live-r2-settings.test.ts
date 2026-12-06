import { describe, expect, it } from "vitest";
import { createRedactor } from "./live-r2-settings.ts";

// Fake values only: they merely have to look different from each other.
const FAKE_SECRET = "FakeSecretValueAbc123";

describe("createRedactor", () => {
  it("replaces every occurrence, longest value first, and counts them", () => {
    const redactor = createRedactor(["abc", "abcdef"]);
    expect(redactor.redact("x abcdef y abc")).toBe("x <redacted> y <redacted>");
    expect(redactor.count()).toBe(2);
  });

  it("replaces a presigned URL whole", () => {
    const redactor = createRedactor([FAKE_SECRET]);
    const line = "PUT https://h.example/k?X-Amz-Credential=zzz&X-Amz-Signature=yyy failed";
    expect(redactor.redact(line)).toBe("PUT <presigned URL> failed");
    expect(redactor.count()).toBe(1);
  });

  it("ignores empty values instead of splitting every character", () => {
    expect(createRedactor([""]).redact("plain")).toBe("plain");
  });
});
