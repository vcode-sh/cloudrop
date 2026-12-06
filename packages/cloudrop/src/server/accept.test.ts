import { describe, expect, it } from "vitest";
import { matchAccept, normalizeType } from "./accept.ts";

describe("normalizeType", () => {
  it("stores a file the browser could not type as application/octet-stream", () => {
    expect(normalizeType("")).toBe("application/octet-stream");
  });

  // Blob.type keeps parameters, but a parameter signed and stored as part of the type would dodge the
  // inline/attachment rule, so only the lowercased essence is kept (M9-H1).
  it("lowercases and keeps only the essence", () => {
    expect(normalizeType("Image/PNG ; x=1")).toBe("image/png");
  });

  it.for([
    { name: "a line break", type: "image/png\r\nx-amz-meta-a: b" },
    { name: "a wildcard", type: "image/*" },
  ])("rejects a type with $name", ({ type }) => {
    expect(normalizeType(type)).toBeNull();
  });
});

describe("matchAccept", () => {
  it("keeps an extension that agrees with the type, in lower case", () => {
    expect(matchAccept(["image/*"], "image/jpeg", "Holiday.JPEG")).toEqual({ ext: ".jpeg" });
  });

  it("gives a known type its usual extension when the name has none", () => {
    expect(matchAccept(["image/png"], "image/png", "clipboard")).toEqual({ ext: ".png" });
  });

  it("refuses an extension that contradicts a known type", () => {
    expect(matchAccept(["image/*"], "image/png", "payload.html")).toEqual({
      problem: "The file name ends in .html, which does not match its type image/png. Rename the file or pick another.",
    });
  });

  it("does not echo an extension with markup back to the client", () => {
    expect(matchAccept(["image/*"], "image/png", "a.<img src=x onerror=1>")).toEqual({
      problem: "The file name's extension does not match its type image/png. Rename the file or pick another.",
    });
  });

  it("refuses a contradictory extension hidden by trailing dots and spaces", () => {
    expect(matchAccept(["image/png"], "image/png", "payload.html. .")).toEqual({
      problem: "The file name ends in .html, which does not match its type image/png. Rename the file or pick another.",
    });
  });

  it("refuses a type outside the list, naming it", () => {
    expect(matchAccept(["image/png", "image/jpeg"], "image/gif", "a.gif")).toEqual({
      problem: "This upload does not accept image/gif files.",
    });
  });

  it("does not let image/* match a type that only starts with the same letters", () => {
    // A prefix check on "image" instead of "image/" would accept "imagex/evil".
    expect(matchAccept(["image/*"], "imagex/evil", "a.evil")).toEqual({
      problem: "This upload does not accept imagex/evil files.",
    });
  });

  it("keeps the extension of a known type out of the key of a file declared as something else", () => {
    expect(matchAccept(["*/*"], "application/octet-stream", "payload.html")).toEqual({ ext: "" });
  });
});
