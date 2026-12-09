// Contract: M14-F2. An error's `details` reaches the client field by field, each only in its own form, so a callback or
// a plugin in plain JavaScript cannot send prose, a key, a stack or an object through it.

import { describe, expect, it } from "vitest";
import { CloudropError, type ErrorDetails } from "../errors.ts";
import { errorBody } from "./error-body.ts";

const sent = (details: unknown): unknown =>
  errorBody(new CloudropError("QUOTA_EXCEEDED", "Full.", { details: details as ErrorDetails })).details;

describe("errorBody details", () => {
  it("sends every field that fits its form", () => {
    const details = {
      reason: "album_locked:exported",
      limit: 0,
      actual: 5_368_709_120,
      unit: "bytes",
      scope: "container",
    };
    expect(sent(details)).toEqual(details);
  });

  it.for<{ name: string; details: unknown; kept: unknown }>([
    {
      name: "a reason that is a sentence, a path or a stack line",
      details: { reason: "at upload (/srv/app/quota.ts:12)", limit: 10 },
      kept: { limit: 10 },
    },
    {
      name: "a reason over 64 characters",
      details: { reason: "r".repeat(65), unit: "files" },
      kept: { unit: "files" },
    },
    {
      name: "a scope with a slash",
      details: { scope: "users/42", reason: "max_files_reached" },
      kept: { reason: "max_files_reached" },
    },
    {
      name: "a limit and a value that are negative, fractional or a string",
      details: { limit: -1, actual: 1.5, unit: "bytes" },
      kept: { unit: "bytes" },
    },
    { name: "a count that is a numeric string", details: { limit: "10", actual: 11 }, kept: { actual: 11 } },
    { name: "a unit outside the three", details: { unit: "rows", limit: 3 }, kept: { limit: 3 } },
    {
      name: "keys it does not know, such as a file key or the owner",
      details: { reason: "quota_exceeded", key: "users/42/a.png", owner: { id: "u1" }, token: "t" },
      kept: { reason: "quota_exceeded" },
    },
  ])("drops $name and keeps the rest", ({ details, kept }) => {
    expect(sent(details)).toEqual(kept);
  });

  it.for<{ name: string; details: unknown }>([
    { name: "nothing that fits", details: { reason: "two words", note: "x" } },
    { name: "a string", details: "quota_exceeded" },
    { name: "null", details: null },
  ])("sends no details at all for $name", ({ details }) => {
    expect(errorBody(new CloudropError("FORBIDDEN", "No.", { details: details as ErrorDetails }))).toEqual({
      code: "FORBIDDEN",
      message: "No.",
      retryable: false,
    });
  });
});
