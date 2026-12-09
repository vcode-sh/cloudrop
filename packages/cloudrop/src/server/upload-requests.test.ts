import { describe, expect, it } from "vitest";
import type { FileTicket, SingleTicket } from "../protocol/types.ts";
import { MiB } from "../rules.ts";
import { serverFixture } from "../testing/server-fixture.ts";
import { avatar, files, png, upload } from "../testing/upload-fixture.ts";
import type { CloudropPlugin } from "./plugins.ts";
import { allowAnyone, route } from "./route.ts";

describe("POST /upload: policy", () => {
  it("accepts a file of exactly maxSize and refuses one byte more, per file", async () => {
    const fixture = serverFixture({ avatar });
    const { body } = await upload(fixture, {
      route: "avatar",
      files: [png(MiB, "exact.png"), png(MiB + 1, "over.png")],
      metadata: { albumId: "a1" },
    });
    expect(body.files.map((ticket: FileTicket) => (ticket.kind === "rejected" ? ticket.error : ticket.kind))).toEqual([
      "single",
      {
        code: "FILE_TOO_LARGE",
        message: "This file is over the 1 MiB limit. Pick a smaller file.",
        retryable: false,
        // The limit and the size as data, for an app that words the refusal itself (M14-F1).
        details: { limit: MiB, actual: MiB + 1, unit: "bytes", scope: "file" },
      },
    ]);
  });

  it("refuses an extension that contradicts the type", async () => {
    const { body } = await upload(serverFixture({ avatar }), {
      route: "avatar",
      files: [{ name: "a.html", size: 1, type: "image/png" }],
      metadata: { albumId: "a1" },
    });
    expect(body.files[0]).toEqual({
      kind: "rejected",
      error: {
        code: "FILE_TYPE_NOT_ALLOWED",
        message:
          "The file name ends in .html, which does not match its type image/png. Rename the file or pick another.",
        retryable: false,
      },
    });
  });

  it("takes maxFiles files and refuses one more", async () => {
    const fixture = serverFixture({ avatar });
    const two = await upload(fixture, { route: "avatar", files: [png(), png()], metadata: { albumId: "a1" } });
    const three = await upload(fixture, { route: "avatar", files: [png(), png(), png()], metadata: { albumId: "a1" } });
    expect([two.status, three.status, three.body.error]).toEqual([
      200,
      400,
      {
        code: "TOO_MANY_FILES",
        message: "This upload takes at most 2 files at once. Send fewer.",
        retryable: false,
        details: { limit: 2, actual: 3, unit: "files" },
      },
    ]);
  });
});

describe("POST /upload: malformed requests from plain JavaScript", () => {
  const fileRule =
    'needs a name of 1 to 255 characters, a size in bytes and a type, such as { "name": "a.png", "size": 1024, "type": "image/png" }.';
  it.for<{ name: string; body: unknown; code: string; message: string }>([
    // A plain-object lookup would find Object.prototype here.
    {
      name: "an inherited property as route",
      body: { route: "__proto__", files: [png()] },
      code: "UNKNOWN_ROUTE",
      message: 'There is no upload route named "__proto__". Check the route name.',
    },
    {
      name: "no files",
      body: { route: "files", files: [] },
      code: "INVALID_INPUT",
      message: 'Send at least one file as { "name", "size", "type" }.',
    },
    {
      name: "a negative size",
      body: { route: "files", files: [png(-1)] },
      code: "INVALID_INPUT",
      message: `File 1 ${fileRule}`,
    },
  ])("refuses $name", async ({ body, code, message }) => {
    const result = await upload(serverFixture({ files }), body);
    expect(result.body.error).toEqual({ code, message, retryable: false });
  });
});

describe("POST /upload: keys", () => {
  it("answers a prefix that would escape its folder with a generic 500 and logs why", async () => {
    // The prefix often holds user data (an id, a team name); a traversal there is a server bug, never a user's key.
    const escaping = route(
      { accept: "*/*", maxSize: "1GB", authorize: allowAnyone },
      { prefix: () => "users/../admin" },
    );
    const fixture = serverFixture({ files: escaping });
    const { status, body } = await upload(fixture, { route: "files", files: [png()] });
    expect({ status, code: body.error?.code }).toEqual({ status: 500, code: "SERVER_ERROR" });
    expect(String(fixture.logger.errors[0]?.error)).toBe(
      "TypeError: Route \"files\" built an unusable key: The object key contains a '.' or '..' segment. Use plain path segments.",
    );
  });
});

describe("POST /upload: storage failures and plugins", () => {
  it("hands beforeUpload only the accepted files, with their keys", async () => {
    const seen: { name: string; key: string }[] = [];
    const recorder: CloudropPlugin = {
      id: "recorder",
      server: {
        beforeUpload: ({ files: accepted }) => void seen.push(...accepted.map(({ name, key }) => ({ name, key }))),
      },
    };
    const fixture = serverFixture({ avatar }, { plugins: [recorder] });
    const { body } = await upload(fixture, {
      route: "avatar",
      files: [png(1, "ok.png"), png(1, "bad.gif")],
      metadata: { albumId: "a1" },
    });
    expect(seen).toEqual([{ name: "ok.png", key: (body.files[0] as SingleTicket).key }]);
  });
});
