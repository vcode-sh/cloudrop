// Boundary and refusal cases for the row decoder every driver's numbers and times pass through.

import { describe, expect, test } from "vitest";
import { toDate, toSafeInteger } from "./records.ts";

describe("toSafeInteger", () => {
  test("reads a bigint at 2^53 - 1", () => {
    expect(toSafeInteger(9007199254740991n, "size")).toBe(9007199254740991);
  });

  test.each([
    { name: "decimal text past 2^53", value: "9007199254740993", returned: '"9007199254740993"' },
    { name: "fractional text", value: "1.5", returned: '"1.5"' },
  ])("refuses $name, naming the value and the column", ({ value, returned }) => {
    expect(() => toSafeInteger(value, "reserved_bytes")).toThrow(
      new Error(`The database returned ${returned} for reserved_bytes; expected a whole number up to 2^53.`),
    );
  });
});

describe("toDate", () => {
  const time = new Date("2026-11-17T10:20:30.123Z");

  test("reads ISO text", () => {
    expect(toDate("2026-11-17T10:20:30.123Z", "created_at")).toEqual(time);
  });

  test("refuses text that is not a time", () => {
    expect(() => toDate("yesterday", "created_at")).toThrow(
      new Error('The database returned "yesterday" for created_at; expected a time.'),
    );
  });
});
