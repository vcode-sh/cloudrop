import { describe, expect, it } from "vitest";
import type { RefusedKind } from "../errors.ts";
import type { FileDescriptor } from "../protocol/types.ts";
import { allowAnyone, route } from "../server/route.ts";
import { serverFixture } from "../testing/server-fixture.ts";
import { type ContentCheckOptions, contentChecks } from "./content-checks.ts";

/** Asks /upload for tickets for `files` on a route that accepts `accept`; reports the answer and the tickets' kinds. */
async function ask(accept: string | string[], files: Omit<FileDescriptor, "size">[], options?: ContentCheckOptions) {
  const uploads = route({ accept, maxSize: "1MB", authorize: allowAnyone });
  const fixture = serverFixture({ uploads }, { plugins: [contentChecks(options)] });
  const response = await fixture.post("upload", {
    route: "uploads",
    files: files.map((file) => ({ ...file, size: 10 })),
  });
  const body = await response.json();
  return {
    status: response.status,
    error: body.error ?? null,
    tickets: body.files?.map(({ kind }: { kind: string }) => kind) ?? [],
  };
}

const refused = (type: string, kind: RefusedKind) => ({
  status: 400,
  error: {
    code: "FILE_TYPE_NOT_ALLOWED",
    message: `One of the files was sent as ${type}, which this upload does not accept. Pick another file.`,
    retryable: false,
    // No bytes exist yet, so the declared type is all a refusal names (M11-K2), with its kind (M12-E6).
    content: { declared: type, reason: "refused", kind },
  },
  tickets: [],
});
const signed = { status: 200, error: null, tickets: ["single"] };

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
    { name: "an SVG on a route that names its type", accept: "image/svg+xml", type: "image/svg+xml", expected: signed },
  ])("$name", async ({ accept, type, expected }) => {
    expect(await ask(accept, [{ name: "file", type }])).toEqual(expected);
  });

  it("refuses the whole request when one of its files is refused", async () => {
    const files = [
      { name: "a.png", type: "image/png" },
      { name: "a.html", type: "text/html" },
    ];
    expect(await ask("*/*", files)).toEqual(refused("text/html", "web-page"));
  });

  it("deny wins over allow on a route that accepts it", async () => {
    const options = { allow: ["text/html"], deny: ["text/*"] };
    expect(await ask("text/html", [{ name: "a.html", type: "text/html" }], options)).toEqual(
      refused("text/html", "web-page"),
    );
  });

  it("deny refuses a type by its declared type alone", async () => {
    const options = { deny: ["application/zip"] };
    expect(await ask("*/*", [{ name: "a.zip", type: "application/zip" }], options)).toEqual(
      refused("application/zip", "denied"),
    );
  });
});

// Opt-in (M14-S3): the refused file's ticket is its own refusal, and the request's other files are signed.
describe('contentChecks at /upload with uploadRefusal: "file"', () => {
  it("refuses each such file alone, with its own content, and signs the others", async () => {
    const uploads = route({ accept: "*/*", maxSize: "1MB", authorize: allowAnyone });
    const plugin = contentChecks({ uploadRefusal: "file", deny: ["application/zip"] });
    const fixture = serverFixture({ uploads }, { plugins: [plugin] });
    const types = ["image/png", "text/html", "application/zip", "image/png"];
    const response = await fixture.post("upload", {
      route: "uploads",
      files: types.map((type, index) => ({ name: `file-${index}`, type, size: 10 })),
    });
    const body = (await response.json()) as { files: { kind: string; error?: { content?: unknown } }[] };
    expect([response.status, body.files.map(({ kind, error }) => error?.content ?? kind)]).toEqual([
      200,
      [
        "single",
        { declared: "text/html", reason: "refused", kind: "web-page" },
        { declared: "application/zip", reason: "refused", kind: "denied" },
        "single",
      ],
    ]);
  });
});
