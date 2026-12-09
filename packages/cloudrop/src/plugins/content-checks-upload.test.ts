import { describe, expect, it } from "vitest";
import type { RefusedKind } from "../errors.ts";
import type { FileDescriptor } from "../protocol/types.ts";
import { allowAnyone, route } from "../server/route.ts";
import { serverFixture } from "../testing/server-fixture.ts";
import { type ContentCheckOptions, contentChecks } from "./content-checks.ts";

/** Asks /upload for tickets for `files` on a route that accepts `accept`: each file's ticket kind, or its refusal. */
async function ask(accept: string | string[], files: Omit<FileDescriptor, "size">[], options?: ContentCheckOptions) {
  const uploads = route({ accept, maxSize: "1MB", authorize: allowAnyone });
  const fixture = serverFixture({ uploads }, { plugins: [contentChecks(options)] });
  const response = await fixture.post("upload", {
    route: "uploads",
    files: files.map((file) => ({ ...file, size: 10 })),
  });
  const body = (await response.json()) as { files: { kind: string; error?: unknown }[] };
  return {
    status: response.status,
    files: body.files.map(({ kind, error }) => error ?? kind),
    stored: fixture.fake.keys(),
  };
}

/** A file refused alone (M14-S3): the request is answered 200, and this file's ticket is its refusal. */
const refused = (type: string, kind: RefusedKind) => ({
  code: "FILE_TYPE_NOT_ALLOWED",
  message: `This file was sent as ${type}, which this upload does not accept. Pick another file.`,
  retryable: false,
  // No bytes exist yet, so the declared type is all a refusal names (M11-K2), with its kind (M12-E6).
  content: { declared: type, reason: "refused", kind },
});

describe("contentChecks at /upload: the declared type, before anything is signed", () => {
  it.for([
    {
      name: "a web page on a route that accepts anything",
      accept: "*/*",
      type: "text/html",
      expected: refused("text/html", "web-page"),
    },
    {
      name: "an SVG on a route that accepts every image",
      accept: "image/*",
      type: "image/svg+xml",
      expected: refused("image/svg+xml", "svg"),
    },
    {
      name: "an SVG on a route that names its type",
      accept: "image/svg+xml",
      type: "image/svg+xml",
      expected: "single",
    },
  ])("$name", async ({ accept, type, expected }) => {
    expect(await ask(accept, [{ name: "file", type }])).toEqual({ status: 200, files: [expected], stored: [] });
  });

  it("refuses a web page alone among the files of a request, and signs the others", async () => {
    const files = [
      { name: "a.png", type: "image/png" },
      { name: "a.html", type: "text/html" },
      { name: "b.png", type: "image/png" },
    ];
    expect((await ask("*/*", files)).files).toEqual(["single", refused("text/html", "web-page"), "single"]);
  });

  it("deny wins over allow on a route that accepts it", async () => {
    const options = { allow: ["text/html"], deny: ["text/*"] };
    expect((await ask("text/html", [{ name: "a.html", type: "text/html" }], options)).files).toEqual([
      refused("text/html", "web-page"),
    ]);
  });

  it("deny refuses a type by its declared type alone", async () => {
    const options = { deny: ["application/zip"] };
    expect((await ask("*/*", [{ name: "a.zip", type: "application/zip" }], options)).files).toEqual([
      refused("application/zip", "denied"),
    ]);
  });
});
