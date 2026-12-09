# Plugins

`cloudrop/plugins` holds the plugins cloudrop ships for `createCloudrop({ plugins })`. They run on the server only and
add nothing to the client. There is one, `contentChecks()`, and a recipe for the check it does not make,
[scanning uploads for malware](#scanning-uploads). To write your own, see [Plugin hooks](server.md#plugin-hooks).

## contentChecks()

The browser declares a file's type, and `accept` checks that declaration, not the file. Without a check of the bytes,
a page can upload a web page or a program as `image/png`, and the bucket stores it with that type. `contentChecks()`
checks the declared type at `/upload`, before anything is signed, and the content at `/complete`, from the first 4 KiB
of the stored file.

```ts
import { createCloudrop, route } from "cloudrop";
import { contentChecks } from "cloudrop/plugins";

export const cloudrop = createCloudrop({
  routes: {
    avatar: route({ accept: "image/*", maxSize: "5MB", authorize }),
    document: route({ accept: ["application/pdf", "image/*"], maxSize: "50MB", authorize }),
  },
  plugins: [contentChecks()],
});
```

### What it refuses

At `/upload`, before anything is signed, a request with a file **sent as** one of these types:

1. **A web page, a program or a script.** `text/html`, `application/xhtml+xml`, the program types (such as
   `application/x-msdownload`), every JavaScript type WHATWG lists (`text/javascript`, `text/x-javascript`,
   `text/jscript` and the rest), the shell script types and `text/vbscript`, and Windows installers
   (`application/x-msi`) and HTML applications (`application/hta`, a web page that Windows runs as a program). Also `unknown/unknown` and `application/unknown`, which a
   browser sniffs and may render as a page, and `multipart/x-mixed-replace`, whose parts a browser renders each by its
   own type, an HTML part as a page. `allow` lets a kind through, by any of its names.
2. **An XML type the route does not name.** A browser renders XML, and runs the scripts an SVG or an XHTML element in
   it carries. `text/xml`, `application/xml`, `text/xsl` and every `+xml` type, `image/svg+xml` among them, pass only
   when the route's `accept` lists that exact type, such as `accept: ["image/png", "image/svg+xml"]`; `image/*` and
   `*/*` are not enough. `allow` lets a type through.

A refusal at `/upload` refuses the whole request, as it did in 1.0: none of its files is signed. With
`contentChecks({ uploadRefusal: "file" })`, new in 1.1, it refuses that file alone: its ticket is the refusal, and the
request's other files go on.

At `/complete`, a file whose **first bytes show**:

3. **A web page, a program, a script, or XML the route does not name**, whatever the file was sent as. The declared
   type is judged again here, for an upload signed before the plugin was installed or its lists changed. A script
   is a file whose text opens with a `#!` line; since 0.6.0 that line also counts behind a byte order mark or blank
   lines, where such a file showed no type before.
4. **A type that contradicts the declared type.** A JPEG sent as `image/png`, a PDF sent as `text/plain`, a ZIP sent as
   an image. A content type agrees with its common aliases: `audio/x-wav` with a WAV, `image/heif` with a HEIC, a
   Word template or a macro-enabled document with a Word file, a WebM, MP4, 3GP, Matroska or Ogg file with its
   audio and its video types. A Word, Excel, PowerPoint, OpenDocument or EPUB file is a ZIP, and agrees with
   `application/zip` and with `application/x-zip-compressed`, the type a browser on Windows gives a `.zip`: a zipped
   folder named `ppt/` reads as a PowerPoint file and still passes as an archive. A ZIP whose entries do not say what it is agrees with
   any `application/` or `model/` type, since many formats are ZIP archives (APK, JAR, Visio, 3MF); a ZIP sent as
   `application/pdf` passes for the same reason, while one sent as an image or a font does not.
5. **For a file the browser could not type, a type the route does not accept.** Such a file is sent as
   `application/octet-stream`, which is not a contradiction; the content's own type must then be in `accept`. For a
   container, an Office file or XML, a type the route names counts when the content can be that type. A script's own
   types are the script types: a route that takes `text/plain` or `text/html` does not take an untyped script, with
   or without `allow`. An OLE compound file has no type of its own to ask for (see [Containers](#containers)) and
   passes as sent. Since 0.6.0 an untyped container (WebM, Matroska, MP4, 3GP, Ogg, a ZIP that names no package) is
   also refused when `deny` names any type it can be: nobody said which one it is, so `deny: ["video/*"]` refuses an
   untyped WebM file that 0.5.0 took as audio.

A file whose first bytes match none of the formats below passes as the type it was sent as, which the route accepted
and rule 1 and 2 let through. Plain text, CSV, JSON and most text formats have no signature, so they pass this way.
JavaScript has none either: a script is refused by its declared type, or by a `#!` line naming its interpreter.

### What happens to a refused file

A refusal at `/upload` signs and stores nothing; only the plugins listed before `contentChecks()` hear `onAbort`, for
what their own `beforeUpload` reserved. With `uploadRefusal: "file"` that holds for the refused file alone, which the
plugins after `contentChecks()` and the route's `admit` never see. A refusal at `/complete` is an `afterVerify`
refusal, handled like any other (see [Plugin hooks](server.md#plugin-hooks)):

- The client gets `FILE_TYPE_NOT_ALLOWED` (400, not retryable) with a message for the person, such as "This file is a
  JPEG image, but it was sent as image/png. Give it the right extension, or pick another file." or "This file is a
  web page (HTML), which this upload does not accept. Pick another file."
- The object is deleted, only when it is this upload's.
- Every plugin's `onAbort` runs with `reason: "rejected"`.
- With a [database store](store.md), the file's row ends `rejected` before the object is deleted, and the owner's
  reserved bytes are released. A retried `/complete` answers `UPLOAD_EXPIRED`; nothing is ever `completed`.

When the bucket cannot be read, the object is kept and the client gets a retryable error, `STORAGE_ERROR` when the read
that verifies the file failed and `SERVER_ERROR` when the plugin's own read did; it completes again on its own.

With `contentChecks({ reportType: true })`, new in 1.1, a file that passes hands the route what its bytes showed:
`onComplete` and `onCompleteBatch` receive `verifiedAttributes.detectedType`, such as `"image/png"`, when the first
bytes show a type cloudrop [recognises](#what-it-recognises), and no `verifiedAttributes` when they show none. Without
the option the callbacks get the context they got in 1.0, with no `verifiedAttributes` key: a route that returns the
rest of its context, `({ request, file, metadata, ...auth }) => auth`, would otherwise send the detected type to the
client and keep it in the file's stored result.

### What a refusal carries

The message is English. An app that words its errors itself, or translates them, reads `error.content` instead, which
every refusal of `contentChecks()` carries to the client beside `code`, `message` and `retryable`:

```ts
error.content; // { declared: "image/png", detected: "image/jpeg", reason: "mismatch" }
```

| Field | What it holds |
| --- | --- |
| `declared` | The type the file was sent as: the browser's type for it, or `application/octet-stream` when the browser had none. |
| `detected` | The type the file's first bytes show, from the [table below](#what-it-recognises): for a container, the first of its types (`video/webm` for any WebM file). Present when the bytes decided; absent when the declared type alone was refused. |
| `reason` | Why the file was refused: one of the three below. |
| `kind` | With `reason: "refused"` only: what the refused type is, one of the kinds below. Absent with the other reasons. |

| `reason` | Rules | What it means | `detected` |
| --- | --- | --- | --- |
| `"refused"` | 1, 2, 3 and `deny` | The file is a kind this server refuses: a web page, a program, a script, an XML type the route does not name, or a `deny` entry. The refused type is `detected`, or `declared` when there is no `detected`. | At `/upload`, never. At `/complete`, present unless the declared type itself was refused. |
| `"mismatch"` | 4 | The content is `detected`, but the file was sent as `declared`. | Always. |
| `"not-accepted"` | 5 | The browser could not type the file, and its content, `detected`, is not a type the route accepts. | Always. |

| `kind` | The refused type is |
| --- | --- |
| `"web-page"` | A web page or what a browser may render as one: HTML, XHTML, an HTML application, `unknown/unknown`, `multipart/x-mixed-replace`. |
| `"program"` | A Windows, Linux or macOS program. |
| `"installer"` | A Windows installer (`application/x-msi`). |
| `"script"` | JavaScript, a shell script or VBScript. |
| `"svg"` | An SVG image. |
| `"xml"` | Another XML type. |
| `"denied"` | None of the above, refused because it is in `deny`. |

A kind wins over `"denied"`: with `deny: ["text/html"]`, a web page is still `"web-page"`, and with
`deny: ["image/svg+xml"]` an SVG image is `"svg"`, also on a route that names that type. Word a refusal from it
instead of from MIME types, such as `content.kind === "program" ? "Programs can't be uploaded." : error.message`. A
newer server may name a kind this client does not know, which the client leaves out, and a server before 1.0 sends
none, so keep `error.message` as the fallback.

```ts
error.content; // { declared: "application/pdf", detected: "application/vnd.microsoft.portable-executable", reason: "refused", kind: "program" }
```

A refusal at `/upload` refuses the whole request, so there `declared` is the type of the first refused file in it, not
of each file that failed with it; the error then has no `error.file`. With `uploadRefusal: "file"` each refused file
has its own error, and `declared` is that file's type. `content` holds these values and nothing else:
never a file name, a key or a byte of the file. An older client ignores it, and the route's own `accept` refusal
(a type not in `accept`, without the plugin) carries none, so keep `error.message` as the fallback. Building your own
copy from it in React: [Errors to show](react.md#errors-to-show).

The content is judged only when `/complete` runs. A page that uploads a file and never completes it leaves the object
in the bucket under the type it was sent as, which `/upload` already checked, until the bucket's lifecycle rule or, with
a store, the sweep removes it. A browser shows such an object as that type.

### Options

| Option | What it does | Default |
| --- | --- | --- |
| `allow` | Types let through rules 1 to 3, such as `["text/html"]` on a route that takes web pages on purpose. One name allows the kind under all its names (below). The route's `accept` and rules 4 and 5 still apply. | `[]` |
| `deny` | Types refused on every route: a file sent as one, at `/upload`, and a file whose first bytes show one, at `/complete`. Such as `["application/zip"]` or `["video/*"]`. Wins over `allow`. For audio and video containers and for ZIP, see [below](#containers). | `[]` |
| `uploadRefusal` | What a file sent as a refused type does to its `/upload` request. `"request"` refuses the whole request, so none of its files is signed. `"file"` refuses that file alone, and the others go on: one `.html` in a folder of 50 photos costs one file. Since 1.1. | `"request"` |
| `reportType` | `true` hands `onComplete` and `onCompleteBatch` the type a file's first bytes show, as `verifiedAttributes.detectedType`. Since 1.1. | `false` |

`allow` and `deny` take exact types or a top-level wildcard such as `"image/*"`, in lower case. Anything else, and any
other value of `uploadRefusal` or `reportType`, throws `INVALID_CONFIG` when `contentChecks()` is called.

A browser picks the name a file is sent under, and the check has one of its own for what the bytes show, so `allow`
goes by kind. Naming one type of a kind allows the kind under each of its names, at `/upload` and at `/complete`:

| Kind | Names |
| --- | --- |
| Web page | `text/html`, `application/xhtml+xml`, `application/hta` |
| Windows or DOS program | `application/vnd.microsoft.portable-executable`, `application/x-msdownload`, `application/x-msdos-program`, `application/x-dosexec`, `application/x-ms-dos-executable` |
| Linux program | `application/x-executable`, `application/x-elf`, `application/x-sharedlib` |
| macOS program | `application/x-mach-binary`, `application/x-mach-o-executable` |
| Script with a `#!` line | `text/x-shellscript`, `text/x-sh`, `application/x-sh`, `application/x-shellscript`, `application/x-perl`, `application/x-ruby`, `application/x-php` |
| JavaScript | every JavaScript type |
| Windows installer | `application/x-msi`, `application/x-ms-installer` |
| Unknown type | `unknown/unknown`, `application/unknown` |

So `allow: ["application/x-msdownload"]` takes a Windows program sent under any of the five names, and
`allow: ["application/xhtml+xml"]` an XHTML document, which the bytes show as a web page. An allowed type also covers
content that agrees with it: with `allow: ["application/rss+xml"]`, a feed sent as that type passes although its bytes
show plain XML, and with `allow: ["text/x-python"]`, a Python script with a `#!` line sent as that type. Allowing a
kind never allows a mismatch: an allowed program sent as `image/png` is still refused by rule 4.

```ts
// A site builder that takes HTML pages, but never plain ZIP archives.
contentChecks({ allow: ["text/html"], deny: ["application/zip"] });
```

A recognised package is its own type, not `application/zip`: `deny: ["application/zip"]` still lets a Word file, an
OpenDocument file or an EPUB through. Deny their types too when they must not pass.

#### Containers

WebM, Matroska, MP4, 3GP and Ogg files hold audio, video or both, and their first bytes do not say which. An ID3 tag
fronts MP3, AAC and FLAC files alike. Such a file is the type it was sent as, when its container can be that type:

```ts
// A voice recorder: MediaRecorder makes audio/webm, and Chrome sends an .m4a file as audio/x-m4a. Both pass.
route({ accept: "audio/*", maxSize: "20MB", authorize });
contentChecks({ deny: ["video/*"] });
```

So `deny: ["video/*"]` refuses every file sent as a video type, at `/upload`, and every file whose bytes show a
format that is only video (QuickTime) under another name. It does not refuse a WebM, MP4, 3GP, Matroska or Ogg file
sent as that container's audio type, with or without a video stream inside: telling them apart takes a parser for
each format, which this check is not. A container sent untyped is refused when `deny` names any type it can be:
nobody said which one it is. RIFF files are different: `WAVE` is audio and `WEBP` an image, and the bytes say so.

A ZIP that shows no package within the first 4 KiB is treated the same way. Sent as an Office, OpenDocument or `+zip`
type, it is that type, since ZIP is what such a file is: `deny: ["application/zip"]` refuses a ZIP sent as
`application/zip`, as `application/x-zip-compressed`, or as any type that is not built on ZIP, and not a document
whose `word/` folder starts past the bytes read. Anyone can put a `word/` entry into a ZIP, so `deny` never kept a
determined ZIP out of a route that takes Office files.

An OLE compound file is the container of Word, Excel and PowerPoint files before 2007, of Outlook messages (`.msg`),
of old CAD drawings and of Windows installers (`.msi`), and its first bytes do not say which. Sent as an
`application/` type other than an installer's, it passes as that type; sent untyped, it passes as the untyped file it
is, on any route that takes `application/octet-stream`. Sent as an image, a text or a media type it is refused by
rule 4. `deny: ["application/x-ole-storage"]` refuses every compound file, typed or not.

The plugin applies to every route. A type that one route takes and another must not belongs in each route's `accept`.

### What it recognises

| Content | Type | Recognised by | Defined in |
| --- | --- | --- | --- |
| PNG, animated PNG | `image/png` (also agrees with `image/apng`) | `89 50 4E 47 0D 0A 1A 0A` | PNG Specification §5.2; WHATWG MIME Sniffing §6.1 |
| JPEG | `image/jpeg` | `FF D8 FF` | ITU-T T.81 Annex B; WHATWG §6.1 |
| GIF | `image/gif` | `GIF87a`, `GIF89a` | GIF89a specification §17; WHATWG §6.1 |
| WebP | `image/webp` | `RIFF`, 4 bytes, `WEBPVP` | RFC 9649 §2.5; WHATWG §6.1 |
| AVIF, HEIC, HEIF | `image/avif`, `image/heic`, `image/heif` | ISO BMFF `ftyp` box, major brand `avif`, `heic` and kin, `mif1` | AVIF §9.1; ISO/IEC 23008-12 |
| MP4, M4A, M4B, F4V, MOV, 3GP | `video/mp4` (also `audio/mp4`, `audio/x-m4a`, `audio/x-m4b`, `video/x-m4v`, `video/x-f4v`), `audio/mp4`, `video/quicktime`, `video/3gpp` (also `audio/3gpp`) | `ftyp` box, major brand `isom`, `mp42`, `M4A `, `qt  `, `3gp4` and kin | ISO/IEC 14496-12 §4.3; mp4ra.org brands |
| WebM, Matroska | `video/webm` (also `audio/webm`), `video/x-matroska` (also `audio/x-matroska`) | EBML header `1A 45 DF A3` and its DocType | RFC 8794; RFC 9559; WHATWG §6.2.2 |
| MP3, and any file an ID3 tag fronts | `audio/mpeg` (an ID3 tag also `audio/aac`, `audio/vnd.dlna.adts`, `audio/flac`, `audio/mp2`) | an ID3v2 header (`ID3`, version 2 to 4, a revision under `FF`, flags with the low four bits clear, a size of four bytes under `80`), or a Layer III frame header with a second one where its frame ends | ID3v2.4.0 §3.1; ISO/IEC 11172-3; WHATWG §6.2.3 |
| WAV | `audio/wav` | `RIFF`, 4 bytes, `WAVE` | WHATWG §6.2 |
| Ogg | `audio/ogg` (also `video/ogg`, `audio/opus`, `application/ogg` and every `+ogg` type, such as `audio/x-opus+ogg`) | `OggS` and version 0 | RFC 3533 §6; WHATWG §6.2 |
| FLAC | `audio/flac` | `fLaC` | RFC 9639 §8 |
| PDF | `application/pdf` | `%PDF-` | ISO 32000-2 §7.5.2; WHATWG §7.1 |
| Old Office file, Outlook message or Windows installer (OLE compound file) | `application/x-ole-storage` | `D0 CF 11 E0 A1 B1 1A E1` | MS-CFB §2.2 |
| ZIP | `application/zip` | `PK 03 04`, or `PK 05 06` when empty | PKWARE APPNOTE §4.3.7, §4.3.16 |
| Word, Excel, PowerPoint | the Office Open XML types | a ZIP with an entry under `word/`, `xl/` or `ppt/` among the entries in the first 4 KiB, also after entries whose sizes follow their data (streamed archives, as Java and Node writers make them), in 4 bytes each or in ZIP64's 8, as Apache POI's streaming workbook writes them, and after entries whose sizes are in a ZIP64 extra field, as Python's `zipfile` writes them with `force_zip64` | ECMA-376 Part 1; PKWARE APPNOTE §4.3.9, §4.4.4, §4.5.3 |
| OpenDocument, EPUB | the type in the archive | a ZIP whose first entry `mimetype` names it | ODF 1.3 Part 2 §3.3; EPUB OCF 3.3 §4.2.1 |
| Windows or DOS program | `application/vnd.microsoft.portable-executable` | `MZ`, then `PE\0\0`, `NE`, `LE` or `LX` where the offset at `0x3C` points (past the first 4 KiB, an offset under 151 MB in a file long enough to hold it), or a DOS header with fewer than 512 bytes on its last page and a header of at least two paragraphs that fits in its pages | Microsoft PE Format; The MS-DOS Encyclopedia, Article 4 |
| Linux program | `application/x-executable` | `7F 45 4C 46` | System V ABI, ELF header |
| macOS program | `application/x-mach-binary` | Mach-O and universal binary magic numbers (also a Java class file) | Apple `mach-o/loader.h`, `mach-o/fat.h` |
| Script | `text/x-shellscript` | `#!`, any spaces or tabs, then `/`, at the start or behind a byte order mark or blank lines | `execve(2)`; POSIX.1-2024 Shell Command Language §2.9.1.4 |
| SVG | `image/svg+xml` | a document whose root element, after any declaration, comment or doctype, is `svg`; the doctype ends where an XML parser ends it, so a `>` or `]>` inside a quoted value, a comment or a processing instruction does not end it | SVG 2; XML 1.0 §2.8 |
| Web page | `text/html` | one of the standard's tags (`<!DOCTYPE html`, `<html`, `<head`, `<script`, `<iframe`, `<h1`, `<div`, `<font`, `<table`, `<a`, `<style`, `<title`, `<b`, `<body`, `<br`, `<p`) or `<hta:application` at the start, in any case, before a space or `>`; also before a tab, a line break or `/`; also as the root after a comment or a doctype in a document without `<?xml`; an `html` root; or `<!--` at the start, whatever follows | WHATWG §7.1 |
| XML | `application/xml` | `<?xml`, or a doctype other than `html` whose document shows no root within the first 4 KiB: the doctype is still open there, or the blanks, comment or processing instruction after it are | WHATWG §7.1; XML 1.0 §2.8 |

Text is read after a byte order mark (UTF-8 or UTF-16) and after the standard's whitespace bytes (tab, line feed, form
feed, carriage return, space). A tag is its whole name: `<a,b>`, `<a@b.com>` and `<br2>` are not tags. The standard
asks for a space or `>` after `<!--` too; Chromium and Firefox take it before any byte, and so does the check.

A browser's HTML parser ends a doctype at its first `>`, quoted or not, where an XML parser reads on, and it ends a
processing instruction (`<?…`) at its first `>` too, where an XML parser reads on to `?>`. A document without `<?xml`
may reach either parser, so the check reads both ways and the root either reading finds decides:
`<!DOCTYPE x [<!ENTITY a "]>">]><svg onload=…>` is an SVG, and `<!DOCTYPE x "><script>…` and
`<?p a><script>…` are web pages.

### Limits

- **Only the start of the file is read.** Like a browser's own sniffing, the first bytes decide. A real PNG that
  carries HTML further in passes as a PNG: browsers display it as the image type it is stored with.
- **An XML type a route names may carry scripts.** Naming `image/svg+xml` or another XML type in `accept` takes
  documents a browser runs scripts in; the check does not look inside them. Serve such files from a domain of their
  own, or as downloads.
- **Serve stored files with `X-Content-Type-Options: nosniff`.** A file with no signature passes as the text type it
  was sent as: JavaScript sent as `text/plain` to a route that takes `text/plain` is stored. Without `nosniff`, a
  page may still load such a file with `<script src>` from your origin; the `attachment` disposition cloudrop stores
  stops a browser opening it as a page, not that. Better still, serve user files from a domain of their own.
- **Some files a system runs show no signature.** Each of these passes as the type it was sent as, or untyped: Windows
  batch files and PowerShell scripts (`.bat`, `.cmd`, `.ps1`), VBScript and JScript files (`.vbs`, `.js`), internet
  shortcuts (`.url`, a text file), Windows shortcuts (`.lnk`, which this check does not recognise), DOS `.com`
  programs, which have no header at all, and an HTML application (`.hta`) that starts with none of the tags in the
  table. Keep `application/octet-stream` and broad text types out of `accept` where such files must not land, and
  do not serve stored files to be opened.
- **An installer sent untyped or as an Office type is not caught.** An `.msi`, a `.doc` from before 2007 and an
  Outlook `.msg` start with the same bytes, so an installer sent as `application/msword`, or as
  `application/octet-stream` to a route that takes it, passes as what it was sent as. Only one sent as an installer
  type is refused. Keep `application/octet-stream` out of `accept` where an installer must not land, or refuse every
  compound file with `deny: ["application/x-ole-storage"]`.
- **A spreadsheet export that is HTML or XML inside is refused.** Many applications' "Export to Excel" writes an HTML
  table into a file named `.xls`, and Excel 2003 saves XML. Sent as `application/vnd.ms-excel`, the first is refused
  as a web page and the second as XML; the same holds for `application/msword`. To take them, add
  `allow: ["application/vnd.ms-excel"]`: both then pass as that type, which a browser downloads and does not render.
- **Archives are not opened.** A ZIP of programs passes as a ZIP. There is no virus scanning.
- **`deny` sees what the first bytes show.** A ZIP behind a one-byte prefix, which ZIP readers still open, shows no
  ZIP signature. A video in a WebM, MP4 or Ogg file sent as an audio type is not told from a recording
  ([Containers](#containers)).
- **A text file that starts with `#!` and a path is refused as a script,** even on a route that takes `text/*`, and
  so is other text that opens with `#!/`, such as a list of hash-bang URLs. The line counts behind a byte order mark
  or blank lines too: the kernel does not run such a file, but a shell does, as a shell script. A route that takes source code adds
  `allow: ["text/x-shellscript"]`; an allowed script then passes as any text type, such as `text/x-python` or
  `text/plain`, or as `application/x-sh`, `application/x-perl`, `application/x-ruby` or `application/x-php`.
- **Text that starts like a web page is refused.** A Markdown file that opens with `<p align="center">`, `<div>` or a
  `<!--` comment reads as HTML, as a browser would read it. So does an SVG whose comments before the `<svg` root fill
  the first 4 KiB, even on a route that names `image/svg+xml`.
- **A prolog longer than the first 4 KiB hides the root element.** A document with a doctype whose root is not
  reached there, because the doctype, or the blanks, the comment or the processing instruction after it, runs past
  the read, reads as an XML document, whatever its root is: it is refused unless it was sent as an XML type the route
  names, and an SVG sent as `image/svg+xml` to a route that names it passes as before. `deny: ["image/svg+xml"]` does
  not see it on a route that names another XML type.
- **Text that opens with a processing instruction and shows no doctype has no type.** PHP source opens with `<?php`
  and need never close it, so a `<?…` that is still open after 4 KiB, or that is all the file holds, decides nothing:
  the file passes as the type it was sent as. A root hidden behind such an instruction is not seen either.
- **It adds no storage request to a single `PUT`'s completion.** The server verifies the file with one ranged `GET`
  (a Class B operation on R2) that also answers its first 4 KiB, where it sent a `HEAD` and the plugin a `GET` before
  1.1. A multipart upload, and a hand-written storage driver without `peek`, cost one ranged `GET` more. Every read is
  outside any database transaction, and in a `/complete-batch` several files are read at a time. An empty file is not
  read: R2 answers any range of an empty object with `416` (measured 2026-11-21).

## Scanning uploads

cloudrop scans nothing for malware: `contentChecks()` looks at what a file is, not at what it carries. A plugin of
about ten lines hands each file to your scanning service before the upload completes:

<!-- scan-recipe -->
```ts
import { CloudropError, type CloudropPlugin } from "cloudrop";

/** Refuses an infected file at /complete. `scan` is your scanning service: it reads the URL and gives its verdict. */
export function virusScan(scan: (url: string) => Promise<{ infected: boolean }>): CloudropPlugin {
  return {
    id: "virus-scan",
    server: {
      async afterVerify({ file, storage }) {
        const link = await storage.presignGet(file.key, { expiresIn: 300 });
        if (link.error) throw link.error; // a throw keeps the object, and the client completes again
        const { infected } = await scan(link.data.url); // so does a scanner that is down: it fails closed
        if (!infected) return undefined;
        return new CloudropError("VERIFICATION_FAILED", "This file did not pass the virus scan. Pick another file.");
      },
    },
  };
}
```

Pass it with the others, `plugins: [contentChecks(), virusScan((url) => myScanner.scanUrl(url))]`, where `scanUrl`
stands for your service's call. The URL lets whoever holds it read the file for 5 minutes: hand it to the scanner and
never log it. A scanner that takes the bytes instead can read them with `storage.getRange(file.key, 0, file.size - 1)`,
for a file of at least one byte.

- **An infected file** is refused like any `afterVerify` refusal: the client gets `VERIFICATION_FAILED` (HTTP 422, not
  retryable) with your message, the object is deleted, every plugin's `onAbort` runs with `reason: "rejected"`, and
  with a [database store](store.md) the row ends `rejected`, so a retry answers `UPLOAD_EXPIRED` and nothing was ever
  `completed`.
- **A scanner that fails** fails closed: the throw keeps the object and answers a retryable `SERVER_ERROR` (HTTP
  500), the file is not completed, and the client sends `/complete` again, which scans again. Nothing reaches
  `onComplete` unscanned.
- **A scanner that is busy** may return a retryable error instead of throwing, such as `rateLimited(5)` (import it
  from `cloudrop`). It is answered as it is, `429` with `Retry-After: 5`, the object is kept, nothing is aborted, and
  the client sends `/complete` again after the wait. Only an error that is not retryable deletes the object.
- **Throw a storage call's error; never return it.** `/complete` sends only the codes listed in
  [Errors](errors.md#upload-endpoint-errors). A returned `STORAGE_DENIED` or `STORAGE_ERROR` reaches the client as the
  generic, non-retryable `SERVER_ERROR`, the server log names the code, and the object is kept.
- **It runs inside `/complete`**, before `onComplete`, and the client counts a `/complete` slower than 120 seconds as
  no answer and asks again ([Stalled requests](client.md#stalled-requests)). A scan must fit in that budget with
  everything else `/complete` does. A scanner that takes longer belongs in a job of your own, started from
  `afterComplete`, with the file kept from your users until it passes.
- **Keep the route `visibility: "private"`.** Between its `PUT` and `/complete` the object is already in the bucket:
  on a public route, anyone who has its URL can read it before the scan ends. On a private route only a URL you sign
  can, as the recipe's.

cloudrop ships no scanner: each one is a service of its own, with its own licence and cost, and this recipe is what a
plugin for it would do. `src/plugins/scan-recipe.test.ts` runs the recipe on the fake R2, with a store.

Rulings and their reasons: [M10-K](../decisions/m10-content.md) for the checks, [M11-K](../decisions/m11-content.md)
for what a refusal carries, and the entries of the review before 0.6.0 that changed what is detected
([M11-R](../decisions/m11-review.md): `M11-R130` to `M11-R137`, `M11-R211`, `M11-R212`, `M11-R220`, `M11-R221`).
