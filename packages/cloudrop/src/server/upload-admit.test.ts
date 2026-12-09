// Contract: M14-S2. A file passes the route's own checks, then each plugin's beforeUpload, then the route's `admit`,
// before anything is reserved or signed. A plugin and `admit` may each refuse single files; a plugin that accepted a
// file another step then refuses is told through onAbort.
// Oracle: each file's ticket, the store's rows, and what each plugin and `admit` were shown and told.

import { describe, expect, it } from "vitest";
import { CloudropError } from "../errors.ts";
import { storeFixture } from "../testing/store-fixture.ts";
import type { CloudropPlugin } from "./plugins.ts";
import { rateLimited, route } from "./route.ts";

const authorize = () => ({ userId: "u1" });
const owner = ({ userId }: { userId: string }) => userId;
const text = (name: string, size = 5) => ({ name, size, type: "text/plain" });

/** A plugin that records the files its beforeUpload was shown and the onAbort calls it got, as "reason name". */
function witness(id: string, events: string[]): CloudropPlugin {
  return {
    id,
    server: {
      beforeUpload: ({ files }) => void events.push(`${id} saw ${files.map((file) => file.name).join(",")}`),
      onAbort: ({ reason, file }) => void events.push(`${id} ${reason} ${file.name}`),
    },
  };
}

async function upload(fixture: ReturnType<typeof storeFixture>, files: unknown[]) {
  const response = await fixture.post("upload", { route: "album", files });
  const body = (await response.json()) as { files?: { kind: string; error?: unknown }[]; error?: unknown };
  return {
    status: response.status,
    retryAfter: response.headers.get("retry-after"),
    error: body.error,
    files: body.files?.map((file) => file.error ?? file.kind),
    rows: (await fixture.store.raw.files()).map((row) => row.name).toSorted(),
  };
}

describe("POST /upload: admit", () => {
  // An album of 25 bytes: a file over the album's own file limit is refused alone, and the first file that does not
  // fit closes the album for every file after it, so a batch is never cherry-picked out of order.
  it("refuses single files in request order, with details, and reserves only the admitted ones", async () => {
    const events: string[] = [];
    const shown: unknown[] = [];
    const full = () =>
      new CloudropError("QUOTA_EXCEEDED", "This album is full.", {
        details: { reason: "album_quota_exceeded", limit: 25, unit: "bytes", scope: "container" },
      });
    const album = route(
      { accept: "text/plain", maxSize: "1MB", maxFiles: 5, authorize },
      {
        owner,
        admit: ({ files, userId }) => {
          shown.push(userId, ...files.map(({ name, size, key }) => ({ name, size, keyed: key.startsWith("album/") })));
          let used = 0;
          let closed = false;
          return files.map(({ size }) => {
            if (size > 20) return new CloudropError("FILE_TOO_LARGE", "Files in this album take 20 bytes at most.");
            closed ||= used + size > 25;
            if (closed) return full();
            used += size;
            return "allow";
          });
        },
      },
    );
    const fixture = storeFixture({ album }, { plugins: [witness("first", events), witness("second", events)] });
    const quota = {
      code: "QUOTA_EXCEEDED",
      message: "This album is full.",
      retryable: false,
      details: { reason: "album_quota_exceeded", limit: 25, unit: "bytes", scope: "container" },
    };
    const sent = [text("a", 10), text("b", 30), text("c", 10), text("d", 10), text("e", 1)];
    expect(await upload(fixture, sent)).toEqual({
      status: 200,
      retryAfter: null,
      error: undefined,
      files: [
        "single",
        { code: "FILE_TOO_LARGE", message: "Files in this album take 20 bytes at most.", retryable: false },
        "single",
        quota,
        quota,
      ],
      rows: ["a", "c"],
    });
    expect(shown).toEqual(["u1", ...sent.map(({ name, size }) => ({ name, size, keyed: true }))]);
    // Every plugin had accepted the files `admit` then refused.
    expect(events).toEqual([
      "first saw a,b,c,d,e",
      "second saw a,b,c,d,e",
      ...["first", "second"].flatMap((id) => ["b", "d", "e"].map((name) => `${id} rejected ${name}`)),
    ]);
  });

  it("refuses the whole request with the one error admit returns, and releases every file on every plugin", async () => {
    const events: string[] = [];
    const album = route({ accept: "text/plain", maxSize: "1MB", authorize }, { owner, admit: () => rateLimited(7) });
    const fixture = storeFixture({ album }, { plugins: [witness("first", events)] });
    expect(await upload(fixture, [text("a"), text("b")])).toEqual({
      status: 429,
      retryAfter: "7",
      error: { code: "RATE_LIMITED", message: "Too many upload requests. Try again in 7 seconds.", retryable: true },
      files: undefined,
      rows: [],
    });
    expect(events).toEqual(["first saw a,b", "first rejected a", "first rejected b"]);
  });

  it("answers 500 and releases the plugins when admit returns fewer verdicts than files", async () => {
    const events: string[] = [];
    const album = route({ accept: "text/plain", maxSize: "1MB", authorize }, { owner, admit: () => ["allow"] });
    const fixture = storeFixture({ album }, { plugins: [witness("first", events)] });
    const answer = await upload(fixture, [text("a"), text("b")]);
    expect([answer.status, answer.rows, events]).toEqual([
      500,
      [],
      ["first saw a,b", "first failed a", "first failed b"],
    ]);
    expect(String(fixture.logger.errors[0]?.error)).toContain('Route "album": admit must return one verdict per file');
  });
});

describe("POST /upload: a plugin refuses single files", () => {
  it("refuses them alone, hides them from later plugins and admit, and releases them on earlier plugins", async () => {
    const events: string[] = [];
    const admitted: string[] = [];
    const picky: CloudropPlugin = {
      id: "picky",
      server: {
        beforeUpload: ({ files }) =>
          new Map(
            files
              .filter((file) => file.name !== "a")
              .map((file) => [
                file.id,
                // /upload cannot send NOT_FOUND: that file is answered the generic failure, and the bug is logged.
                new CloudropError(file.name === "b" ? "FORBIDDEN" : "NOT_FOUND", `No ${file.name} here.`, {
                  details: { reason: "name_taken" },
                }),
              ]),
          ),
        onAbort: ({ file }) => void events.push(`picky released ${file.name}`),
      },
    };
    const album = route(
      { accept: "text/plain", maxSize: "1MB", authorize },
      {
        owner,
        admit: ({ files }) => {
          admitted.push(...files.map((file) => file.name));
          return files.map(() => "allow" as const);
        },
      },
    );
    const plugins = [witness("first", events), picky, witness("last", events)];
    const fixture = storeFixture({ album }, { plugins });
    expect(await upload(fixture, [text("a"), text("b"), text("c")])).toEqual({
      status: 200,
      retryAfter: null,
      error: undefined,
      files: [
        "single",
        { code: "FORBIDDEN", message: "No b here.", retryable: false, details: { reason: "name_taken" } },
        {
          code: "SERVER_ERROR",
          message: "The server could not handle the upload. Contact the site owner if this keeps happening.",
          retryable: false,
        },
      ],
      rows: ["a"],
    });
    expect([events, admitted]).toEqual([
      ["first saw a,b,c", "first rejected b", "first rejected c", "last saw a"],
      ["a"],
    ]);
    expect(fixture.logger.errors.map((entry) => entry.message)).toEqual([
      "cloudrop: a plugin's beforeUpload returned NOT_FOUND, which /upload cannot send. Return one of UNAUTHORIZED, FORBIDDEN, QUOTA_EXCEEDED, RATE_LIMITED, FILE_TOO_LARGE, FILE_TYPE_NOT_ALLOWED, TOO_MANY_FILES, INVALID_METADATA, INVALID_INPUT, SERVER_ERROR.",
    ]);
  });

  it("answers 500 and releases the earlier plugins when beforeUpload returns something else", async () => {
    const events: string[] = [];
    const broken = { id: "broken", server: { beforeUpload: () => ({ refused: true }) } } as unknown as CloudropPlugin;
    const album = route({ accept: "text/plain", maxSize: "1MB", authorize }, { owner });
    const fixture = storeFixture({ album }, { plugins: [witness("first", events), broken] });
    const answer = await upload(fixture, [text("a")]);
    expect([answer.status, answer.rows, events]).toEqual([500, [], ["first saw a", "first failed a"]]);
  });
});
