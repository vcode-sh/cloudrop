import { describe, expect, it } from "vitest";
import { parseSize, type Size } from "./size.ts";

describe("parseSize", () => {
  it("reads 5MB as 5,242,880 bytes", () => {
    expect(parseSize("5MB")).toBe(5_242_880);
  });

  it.for<{ name: string; size: Size }>([
    // 0.1 KB is 102.4 bytes: rounding it either way would silently change the limit.
    { name: "a fraction of a byte", size: "0.1KB" },
    // A double cannot hold this decimal (1536.0000000000001024 bytes), so multiplying floats would round to whole bytes.
    { name: "a fraction a double cannot see", size: "1.5000000000000001KB" },
    { name: "a size at 2^53 bytes", size: "9007199254740992B" },
  ])("rejects $name", ({ size }) => {
    expect(parseSize(size)).toBeNull();
  });
});
