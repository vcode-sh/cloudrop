import { describe, expect, it } from "vitest";
import { type ContentCase, contentOutcome } from "../testing/content-check-fixture.ts";
import { bytes, zipEntry } from "../testing/file-samples.ts";

const refused = (message: string, content: { declared: string; detected: string; reason: string; kind?: string }) => ({
  status: 400,
  error: { code: "FILE_TYPE_NOT_ALLOWED", message, retryable: false, content },
  kept: false,
  aborted: ["rejected"],
});
const passed = { status: 200, error: null, kept: true, aborted: [] };
const UNTYPED = "application/octet-stream";

/** An EBML header with this DocType (RFC 8794 §8, §11.2.6): what MediaRecorder writes with "webm". */
const ebml = (docType: string) =>
  bytes(
    [0x1a, 0x45, 0xdf, 0xa3, 0x80 | (8 + docType.length), 0x42, 0x86, 0x81, 1, 0x42, 0x82, 0x80 | docType.length],
    docType,
  );
/** An ISO BMFF FileTypeBox with this major brand, compatible with it and with "isom". */
const ftyp = (major: string) => bytes([0, 0, 0, 24], "ftyp", major, [0, 0, 0, 0], major, "isom");
const WEBM = ebml("webm");
const ARCHIVE = zipEntry("notes.txt", "hello");
const WORD = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** A recording sent as `type` to a route that takes audio and denies video: the guide's own example. */
const audioOnly = (name: string, type: string, body: Uint8Array<ArrayBuffer>): ContentCase => ({
  accept: "audio/*",
  file: { name, type },
  body,
  options: { deny: ["video/*"] },
});

describe("contentChecks: a container's bytes do not say audio or video (M11-R133)", () => {
  it.for([
    { name: "a WebM recording, as MediaRecorder sends it", input: audioOnly("a.webm", "audio/webm", WEBM) },
    { name: "an audio MP4 with the major brand isom", input: audioOnly("a.m4a", "audio/mp4", ftyp("isom")) },
  ])("passes $name sent as a type its container can be", async ({ input }) => {
    expect(await contentOutcome(input)).toEqual(passed);
  });

  // Nobody said which of its types an untyped container is, so one denied type refuses it (M11-R136).
  it("an untyped WebM file is refused on a route that takes audio and denies video", async () => {
    const input = { ...audioOnly("a", "", WEBM), accept: ["audio/webm", UNTYPED] };
    expect(await contentOutcome(input)).toEqual(
      refused("This file is a WebM file, which this upload does not accept. Pick another file.", {
        declared: UNTYPED,
        detected: "video/webm",
        reason: "refused",
        kind: "denied",
      }),
    );
  });
});

/** An ID3v2.4 header (id3.org ID3v2.4.0 structure §3.1) with a tag of 16 bytes. */
const ID3 = bytes("ID3", [4, 0, 0, 0, 0, 0, 16], new Array(16).fill(0));

describe("contentChecks: an ID3 tag fronts MP3, AAC and FLAC files alike (M11-R135)", () => {
  // Windows gives .aac this type (IANA audio/vnd.dlna.adts), and Chromium has no type of its own for the extension.
  it("passes an AAC file from Chrome on Windows sent as audio/vnd.dlna.adts", async () => {
    expect(
      await contentOutcome({ accept: "audio/*", file: { name: "a", type: "audio/vnd.dlna.adts" }, body: ID3 }),
    ).toEqual(passed);
  });

  it("passes a tagged FLAC sent as audio/flac on a route that denies MP3", async () => {
    const input = {
      accept: "audio/*",
      file: { name: "a.flac", type: "audio/flac" },
      body: ID3,
      options: { deny: ["audio/mpeg"] },
    };
    expect(await contentOutcome(input)).toEqual(passed);
  });
});

describe("contentChecks: a ZIP whose entries name no package (M11-R133)", () => {
  // ZIP is what a Word file is: one whose Office folder lies past the bytes read is still the type it was sent as.
  it("passes sent as a Word document, on a route that denies ZIP archives", async () => {
    const input = {
      accept: WORD,
      file: { name: "a.docx", type: WORD },
      body: ARCHIVE,
      options: { deny: ["application/zip"] },
    };
    expect(await contentOutcome(input)).toEqual(passed);
  });

  // application/pdf is no package built on ZIP: the archive does not contradict it, and is still an archive.
  it("sent as a PDF, on a route that denies ZIP archives, is refused", async () => {
    const input = {
      accept: ["application/pdf", WORD],
      file: { name: "a.pdf", type: "application/pdf" },
      body: ARCHIVE,
      options: { deny: ["application/zip"] },
    };
    expect(await contentOutcome(input)).toEqual(
      refused("This file is a ZIP archive, which this upload does not accept. Pick another file.", {
        declared: "application/pdf",
        detected: "application/zip",
        reason: "refused",
        kind: "denied",
      }),
    );
  });
});

// Windows registers .zip as application/x-zip-compressed, and Chromium and Firefox ask the system before their own
// table says application/zip (net/base/mime_util.cc, kSecondaryMappings; nsExternalHelperAppService.cpp, extras).
describe("contentChecks: a package in a ZIP sent as the type Windows gives a .zip (M11-R253)", () => {
  it("passes an EPUB book", async () => {
    const body = zipEntry("mimetype", "application/epub+zip");
    const input = { accept: "*/*", file: { name: "a.zip", type: "application/x-zip-compressed" }, body };
    expect(await contentOutcome(input)).toEqual(passed);
  });
});
