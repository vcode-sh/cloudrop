// Contract: M14-S1. Each file of an /upload carries metadata of its own, judged by the route's `fileMetadata` schema: a
// file that fails is refused alone, and the schema's output reaches every callback and plugin that sees the file.
// Oracle: what the callbacks were handed, the token's payload, the store's row and each file's ticket.

import { describe, expect, it } from "vitest";
import { complete, completeBatch } from "../testing/complete-fixture.ts";
import { tokenPayload } from "../testing/server-fixture.ts";
import { hello, storeFixture } from "../testing/store-fixture.ts";
import type { CloudropPlugin } from "./plugins.ts";
import { route } from "./route.ts";
import type { StandardSchema } from "./schema.ts";

/** Takes `{ width }` and answers `{ width, wide }`, so the schema's output is told apart from what the client sent. */
const frame: StandardSchema<{ width: number }, { width: number; wide: boolean }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => {
      const width = (value as { width?: unknown } | null)?.width;
      return typeof width === "number"
        ? { value: { width, wide: width > 1000 } }
        : { issues: [{ message: "Expected a number", path: ["width"] }] };
    },
  },
};

const text = (name: string, metadata?: unknown) => ({ name, size: 5, type: "text/plain", metadata });
const authorize = () => ({ userId: "u1" });
const invalid = { kind: "rejected", error: expect.objectContaining({ code: "INVALID_METADATA", retryable: false }) };

async function kinds(fixture: ReturnType<typeof storeFixture>, files: unknown[]) {
  const response = await fixture.post("upload", { route: "photos", files });
  const body = (await response.json()) as { files: { kind: string; error?: unknown }[] };
  return body.files.map((file) => (file.kind === "rejected" ? file : file.kind));
}

describe("POST /upload: per-file metadata", () => {
  it("hands the schema's output to prefix, admit, the plugins, the token, the row and the completion callbacks", async () => {
    const seen: Record<string, unknown> = {};
    const witness: CloudropPlugin = {
      id: "witness",
      server: {
        beforeUpload: ({ files }) => {
          seen.beforeUpload = files.map((file) => file.fileMetadata);
        },
        afterVerify: ({ fileMetadata }) => {
          seen.afterVerify = fileMetadata;
        },
      },
    };
    const photos = route(
      { accept: "text/plain", maxSize: "1MB", fileMetadata: frame, authorize },
      {
        prefix: ({ fileMetadata }) => (fileMetadata.wide ? "wide" : "narrow"),
        admit: ({ files }) => {
          seen.admit = files.map((file) => file.fileMetadata);
          return files.map(() => "allow" as const);
        },
        owner: ({ userId }) => userId,
        onComplete: ({ fileMetadata }) => fileMetadata,
        afterComplete: ({ fileMetadata, data }) => {
          seen.afterComplete = [fileMetadata, data];
        },
      },
    );
    const fixture = storeFixture({ photos }, { plugins: [witness] });
    const response = await fixture.post("upload", {
      route: "photos",
      files: [text("a.txt", { width: 2000 }), text("b.txt", { width: 10 })],
    });
    const [first, second] = ((await response.json()) as { files: { key: string; token: string; put: never }[] }).files;
    if (!(first && second)) throw new Error("expected two tickets");
    await fixture.send(first.put, hello);
    const completed = await complete(fixture, first.token);
    const wide = { width: 2000, wide: true };
    const narrow = { width: 10, wide: false };
    expect({
      keys: [first.key.split("/")[0], second.key.split("/")[0]],
      token: tokenPayload(second.token).fileMetadata,
      rows: (await fixture.store.raw.files()).map((row) => row.fileMetadata).toSorted(),
      data: completed.body.data,
      seen,
    }).toEqual({
      keys: ["wide", "narrow"],
      token: narrow,
      rows: ['{"width":10,"wide":false}', '{"width":2000,"wide":true}'],
      data: wide,
      seen: { beforeUpload: [wide, narrow], admit: [wide, narrow], afterVerify: wide, afterComplete: [wide, wide] },
    });
  });

  it("refuses file 2 of 5 alone when its metadata fails the schema, and reserves the other four", async () => {
    const photos = route({ accept: "text/plain", maxSize: "1MB", fileMetadata: frame, authorize });
    const fixture = storeFixture({ photos });
    const files = ["a", "b", "c", "d", "e"].map((name) => text(`${name}.txt`, { width: name === "b" ? "wide" : 1 }));
    expect(await kinds(fixture, files)).toEqual(["single", invalid, "single", "single", "single"]);
    expect((await fixture.store.raw.files()).map((row) => row.name).toSorted()).toEqual([
      "a.txt",
      "c.txt",
      "d.txt",
      "e.txt",
    ]);
  });

  // '{"width":1,"wide":false}' is 24 bytes: the cap counts the schema's output as JSON, to the byte.
  it.for([
    { name: "takes metadata of exactly maxFileMetadataBytes", cap: 24, expected: ["single"] },
    { name: "refuses metadata one byte over maxFileMetadataBytes", cap: 23, expected: [invalid] },
  ])("$name", async ({ cap, expected }) => {
    const photos = route({
      accept: "text/plain",
      maxSize: "1MB",
      fileMetadata: frame,
      maxFileMetadataBytes: cap,
      authorize,
    });
    expect(await kinds(storeFixture({ photos }), [text("a.txt", { width: 1 })])).toEqual(expected);
  });

  it("refuses alone metadata nested more than 32 levels, before the schema sees it", async () => {
    const validated: unknown[] = [];
    const recording: typeof frame = {
      "~standard": {
        ...frame["~standard"],
        validate: (value) => {
          validated.push(value);
          return frame["~standard"].validate(value);
        },
      },
    };
    const photos = route({ accept: "text/plain", maxSize: "1MB", fileMetadata: recording, authorize });
    const deep: unknown = JSON.parse(`${"[".repeat(33)}1${"]".repeat(33)}`);
    const answered = await kinds(storeFixture({ photos }), [text("a.txt", deep), text("b.txt", { width: 1 })]);
    expect([answered, validated]).toEqual([[invalid, "single"], [{ width: 1 }]]);
  });

  it("refuses alone a file that sends metadata to a route without the schema", async () => {
    const photos = route({ accept: "text/plain", maxSize: "1MB", authorize });
    const fixture = storeFixture({ photos });
    expect(await kinds(fixture, [text("a.txt"), text("b.txt", { width: 1 })])).toEqual(["single", invalid]);
  });

  it("hands fileMetadata to key(), onCompleteBatch, and afterCompleteBatch", async () => {
    const seen: unknown[] = [];
    const photos = route(
      { accept: "text/plain", maxSize: "1MB", fileMetadata: frame, authorize },
      {
        key: ({ fileMetadata, file }) => `${fileMetadata.wide ? "w" : "n"}/${file.name}`,
        onCompleteBatch: ({ items }) =>
          items.map(({ fileMetadata }) => ({ ok: true as const, data: fileMetadata.width })),
        afterCompleteBatch: ({ items }) => void seen.push(items.map((item) => [item.fileMetadata, item.data])),
      },
    );
    const fixture = storeFixture({ photos });
    const response = await fixture.post("upload", {
      route: "photos",
      files: [text("a.txt", { width: 2000 }), text("b.txt", { width: 10 })],
    });
    const tickets = ((await response.json()) as { files: { key: string; token: string; put: never }[] }).files;
    for (const ticket of tickets) await fixture.send(ticket.put, hello);
    const batch = await completeBatch(
      fixture,
      tickets.map((t) => t.token),
    );

    expect({
      keys: tickets.map((t) => t.key),
      results: batch.results?.map((r) => (r.kind === "completed" ? r.data : r.error.code)),
      seen,
    }).toEqual({
      keys: ["w/a.txt", "n/b.txt"],
      results: [2000, 10],
      seen: [
        [
          [{ width: 2000, wide: true }, 2000],
          [{ width: 10, wide: false }, 10],
        ],
      ],
    });
  });
});
