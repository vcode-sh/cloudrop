import { describe, expect, it } from "vitest";
import { allowAnyone, route } from "../server/route.ts";
import { contentOutcome } from "../testing/content-check-fixture.ts";
import { bytes, PROGRAM } from "../testing/file-samples.ts";
import { serverFixture } from "../testing/server-fixture.ts";
import { contentChecks } from "./content-checks.ts";

/** A representative refused kind (M10-K3) with several of the MIME aliases it goes by. */
const WINDOWS_PROGRAM_NAMES = [
  "application/vnd.microsoft.portable-executable",
  "application/x-msdownload",
  "application/x-msdos-program",
];

/** The kinds of the tickets /upload gives a request with one file per type, or the refusal's message. */
async function tickets(types: readonly string[], allow: string[]): Promise<string[]> {
  const uploads = route({ accept: "*/*", maxSize: "1MB", maxFiles: 20, authorize: allowAnyone });
  const fixture = serverFixture({ uploads }, { plugins: [contentChecks({ allow })] });
  const files = types.map((type, index) => ({ name: `file-${index}`, type, size: 10 }));
  const body = await (await fixture.post("upload", { route: "uploads", files })).json();
  return body.files?.map(({ kind }: { kind: string }) => kind) ?? [body.error.message];
}

describe("contentChecks: allow at /upload covers a kind by any of its names (M11-R134)", () => {
  it("a Windows program, allowed by each of its names, is signed as every one of them", async () => {
    const answers = await Promise.all(WINDOWS_PROGRAM_NAMES.map((name) => tickets(WINDOWS_PROGRAM_NAMES, [name])));
    expect(answers).toEqual(WINDOWS_PROGRAM_NAMES.map(() => WINDOWS_PROGRAM_NAMES.map(() => "single")));
  });

  it("an allowed kind lets no other kind through", async () => {
    expect(await tickets(["application/x-elf"], ["application/x-msdownload"])).toEqual([
      "One of the files was sent as application/x-elf, which this upload does not accept. Pick another file.",
    ]);
  });
});

const SCRIPT = bytes("#!/bin/sh\necho hi\n");

describe("contentChecks: allow at /complete covers the content by any of its names (M11-R134)", () => {
  it("a Windows program, allowed by each of its names, passes sent as every one of them", async () => {
    const pairs = WINDOWS_PROGRAM_NAMES.flatMap((allowed) => WINDOWS_PROGRAM_NAMES.map((sent) => ({ allowed, sent })));
    const outcomes = await Promise.all(
      pairs.map(({ allowed, sent }) =>
        contentOutcome({
          accept: "*/*",
          file: { name: "file", type: sent },
          body: PROGRAM,
          options: { allow: [allowed] },
        }),
      ),
    );
    const refused = pairs.filter((_, index) => outcomes[index]?.status !== 200);
    expect(refused).toEqual([]);
  });

  it("refuses content of an allowed kind sent as a type of another kind", async () => {
    const outcome = await contentOutcome({
      accept: "*/*",
      file: { name: "file", type: "application/x-elf" },
      body: PROGRAM,
      options: { allow: ["application/x-msdownload", "application/x-elf"] },
    });
    expect(outcome.error).toEqual({
      code: "FILE_TYPE_NOT_ALLOWED",
      message:
        "This file is a program, but it was sent as application/x-elf. Give it the right extension, or pick another file.",
      retryable: false,
      content: {
        declared: "application/x-elf",
        detected: "application/vnd.microsoft.portable-executable",
        reason: "mismatch",
      },
    });
  });
});

const UNTYPED = "application/octet-stream";

// The route's entries stand for the types an untyped container can be (M11-R133). A script is no container: "text/*"
// is what it does not contradict once scripts are allowed, never what it is.
describe("contentChecks: an untyped script is judged as a script on a route that takes text (M11-R255)", () => {
  it.for([
    {
      name: "is refused where only web pages are allowed",
      accept: ["text/html", UNTYPED],
      allow: ["text/html"],
      content: { reason: "refused", kind: "script" },
    },
    {
      name: "is not accepted where scripts are allowed and the route names no script type",
      accept: ["text/plain", UNTYPED],
      allow: ["text/x-shellscript"],
      content: { reason: "not-accepted" },
    },
  ])("$name", async ({ accept, allow, content }) => {
    const outcome = await contentOutcome({ accept, file: { name: "run", type: "" }, body: SCRIPT, options: { allow } });
    expect(outcome.error).toEqual({
      code: "FILE_TYPE_NOT_ALLOWED",
      message: "This file is a script, which this upload does not accept. Pick another file.",
      retryable: false,
      content: { declared: UNTYPED, detected: "text/x-shellscript", ...content },
    });
  });
});
