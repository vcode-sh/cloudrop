// contentChecks(): the declared type is judged at /upload, before anything is signed, and the content at /complete,
// from the first 4 KiB of the stored file (M10-K2). A refusal at /complete is an afterVerify refusal: the server ends
// the upload, deletes the object only when it is this upload's, and tells the plugins through onAbort.

// CloudropError comes through the published entry, so a refusal is an instance of the class the server checks for
// (M10-K5, as M9-T2 does for cloudrop/testing).
import {
  type AfterVerifyContext,
  CloudropError,
  type CloudropPlugin,
  type ContentRefusal,
  type RefusedKind,
} from "../index.ts";
import { acceptsType, isAcceptEntry } from "../server/accept-entry.ts";
import { LINUX, MAC, OLE, type Sniffed, sniff, WINDOWS } from "./sniff.ts";
import { HTML, SCRIPT } from "./sniff-text.ts";

export interface ContentCheckOptions {
  /**
   * Types let through the default refusals: web pages, programs, scripts, and XML or SVG on a route that does not name
   * the type. One name of a kind lets the kind through under all its names, such as ["text/html"] for web pages or
   * ["application/x-msdownload"] for Windows programs. The route's `accept` and the match between content and
   * declared type still apply.
   */
  allow?: readonly string[];
  /**
   * Types refused on every route, by declared type or by content; wins over `allow`. Such as ["application/zip"]. A
   * container whose bytes do not say which of its types it is (WebM, MP4, Ogg, a ZIP that names no package) is the
   * type it was sent as: ["video/*"] does not refuse a recording sent as audio/webm.
   */
  deny?: readonly string[];
  /**
   * What a file sent as a refused type does to its `/upload` request. "request", the default, refuses the whole
   * request, so none of its files is signed. "file" refuses that file alone, and the request's other files go on.
   */
  uploadRefusal?: "request" | "file";
  /**
   * Whether the route's `onComplete` and `onCompleteBatch` get the type a file's first bytes show, as
   * `verifiedAttributes.detectedType`, when they show one. Default false: those callbacks get what they got without it.
   */
  reportType?: boolean;
}

/** How much of a file is read: enough for every signature and an XML document's root element. */
const SNIFF_BYTES = 4096;
const OCTET_STREAM = "application/octet-stream";

/** WHATWG MIME Sniffing §7's unknown types, which a browser sniffs and may render as a web page. */
const UNKNOWN = ["unknown/unknown", "application/unknown"];
/** Windows installers, which a browser hands to the system to run. */
const INSTALLER = ["application/x-msi", "application/x-ms-installer"];
/** Every JavaScript MIME type essence of WHATWG MIME Sniffing §4.6. */
const JAVASCRIPT = [
  ..."application/ecmascript application/javascript application/x-ecmascript application/x-javascript".split(" "),
  ..."text/ecmascript text/javascript text/jscript text/livescript text/x-ecmascript text/x-javascript".split(" "),
  ..."text/javascript1.0 text/javascript1.1 text/javascript1.2 text/javascript1.3 text/javascript1.4".split(" "),
  "text/javascript1.5",
];

// Web pages, HTML applications among them, and programs: the types the sniffer gives them and their aliases. A browser
// navigated to multipart/x-mixed-replace renders each body part by the part's own type, text/html among them (HTML
// Standard §7.5.5, Loading multipart/x-mixed-replace documents, and §17.2).
const WEB_PAGES = [...HTML.agrees, ...UNKNOWN, "multipart/x-mixed-replace"];
const PROGRAMS = [...WINDOWS.agrees, ...LINUX.agrees, ...MAC.agrees];
/** Scripts: JavaScript, shell scripts and VBScript. */
const SCRIPTS = [
  ...JAVASCRIPT,
  ..."text/x-shellscript application/x-sh application/x-shellscript text/x-sh text/vbscript".split(" "),
];

/** Refused by default, whatever the route accepts (M10-K3). */
const REFUSED: ReadonlySet<string> = new Set([...WEB_PAGES, ...PROGRAMS, ...INSTALLER, ...SCRIPTS]);

/**
 * What a refused type is, for `content.kind` (M12-E6). A kind wins over "denied": `deny: ["text/html"]` still refuses
 * a web page. A script refused by `deny` under its sniffer's names (application/x-perl) is a script too.
 */
const NAMED_KINDS: readonly (readonly [RefusedKind, readonly string[]])[] = [
  ["web-page", WEB_PAGES],
  ["program", PROGRAMS],
  ["installer", INSTALLER],
  ["script", [...SCRIPTS, ...SCRIPT.agrees]],
];

function kindOf(type: string): RefusedKind {
  const named = NAMED_KINDS.find(([, types]) => types.includes(type));
  if (named) return named[0];
  if (type === "image/svg+xml") return "svg";
  return isXml(type) ? "xml" : "denied";
}

/**
 * The refused kinds that go by several names. `allow` lets a kind through by any of them (M11-R134): a browser picks
 * the name, and the sniffer has one of its own.
 */
const KINDS = [HTML, WINDOWS, LINUX, MAC, SCRIPT].map(({ agrees }) => agrees).concat([UNKNOWN, INSTALLER, JAVASCRIPT]);

/** XML types (RFC 7303 §3, every "+xml" type, and text/xsl): a browser renders them, SVG with its scripts. */
const isXml = (type: string) =>
  type === "text/xml" || type === "application/xml" || type === "text/xsl" || type.endsWith("+xml");

interface Lists {
  allow: readonly string[];
  deny: readonly string[];
}

function readList(list: readonly string[] | undefined): readonly string[] {
  if (list === undefined) return [];
  if (!Array.isArray(list) || !list.every((entry) => typeof entry === "string" && isAcceptEntry(entry))) {
    throw new CloudropError(
      "INVALID_CONFIG",
      'contentChecks: allow and deny take lists of MIME types or wildcards, in lower case, such as ["text/html"] or ["image/*"].',
    );
  }
  return list;
}

/** An option with two values: `value`, or the first of `choices` when it is left out. Anything else is refused. */
function readChoice<T>(name: string, value: T | undefined, choices: readonly [T, T]): T {
  if (value === undefined) return choices[0];
  if (choices.includes(value)) return value;
  const [first, second] = choices.map((choice) => JSON.stringify(choice));
  throw new CloudropError(
    "INVALID_CONFIG",
    `contentChecks: ${name} must be ${first} or ${second}. Set it to one of them, or leave it out for ${first}.`,
  );
}

/**
 * Whether `type`, sent as or found in a file sent as `declared`, is refused whatever else matches. `names` are the
 * types `allow` lets it through by: its kind's, and for content, every type that content can be here.
 */
function isRefused(
  type: string,
  declared: string,
  accept: readonly string[],
  { allow, deny }: Lists,
  names: readonly string[] = KINDS.find((kind) => kind.includes(type)) ?? [type],
): boolean {
  if (acceptsType(deny, type)) return true;
  if (names.some((name) => acceptsType(allow, name))) return false;
  if (REFUSED.has(type)) return true;
  // XML and SVG pass only on a route that names the type the file was sent as (M10-K3).
  return isXml(type) && !(isXml(declared) && accept.includes(declared));
}

/** Whether `type` is one of `entries`: an exact type, a prefix ending in "*" or a suffix starting with "*". */
const fits = (entries: readonly string[] = [], type: string): boolean =>
  entries.some((entry) => {
    if (entry.endsWith("*")) return type.startsWith(entry.slice(0, -1));
    return entry.startsWith("*") ? type.endsWith(entry.slice(1)) : type === entry;
  });

/** A refusal with `content`, which says in data what `message` says in English (M11-K1). */
const refusal = (message: string, content: ContentRefusal) =>
  new CloudropError("FILE_TYPE_NOT_ALLOWED", message, { content });

const notAccepted = (what: string, content: ContentRefusal) =>
  refusal(`${what}, which this upload does not accept. Pick another file.`, content);

/** The refusal of a declared type. No byte decided, so `detected` is left out whatever the bytes show (M11-K2). */
const sentAs = (subject: string, type: string) =>
  notAccepted(`${subject} was sent as ${type}`, { declared: type, reason: "refused", kind: kindOf(type) });

/** The refusal of a file sent as `declared` whose first bytes show `sniffed`, or undefined when it may be kept. */
function checkContent(declared: string, sniffed: Sniffed | null, accept: readonly string[], lists: Lists) {
  // /upload refused these already; a token signed before the plugin or its lists changed was not judged there.
  if (isRefused(declared, declared, accept, lists)) return sentAs("This file", declared);
  if (!sniffed) return undefined;
  const detected = sniffed.type;
  const what = `This file is ${sniffed.name}`;
  // A browser that could not type the file sent it as application/octet-stream: nothing to contradict (M10-K2).
  const typed = declared !== OCTET_STREAM;
  const agreed = typed && (fits(sniffed.agrees, declared) || fits(sniffed.loose, declared));
  // The types this content can be here: its own names, and of the type it was sent as, or untyped of the route's
  // entries, those it can be.
  const can = [...sniffed.agrees, ...(typed ? [declared] : accept)].filter(
    (type) => !type.includes("*") && fits(sniffed.agrees, type),
  );
  // `allow` lets the content through by any of them, and by the type it was sent as when it agrees with that one.
  const names = agreed ? [...can, declared] : can;
  // A container's bytes do not say which of its types the file is (M11-R133).
  const judged = sniffed.container ? can : [detected];
  const open = judged.filter((type) => !isRefused(type, declared, accept, lists, names));
  // Sent as one of its types, a container is that one, judged above; sent untyped, nobody said which, so one refused
  // type refuses it (M11-R136).
  if (typed ? !open.length : open.length < judged.length) {
    const refused = judged.find((type) => !open.includes(type)) ?? detected;
    return notAccepted(what, { declared, detected, reason: "refused", kind: kindOf(refused) });
  }
  // The content's own type must be accepted. A compound file has none: untyped, it is what it was sent as (M11-R254).
  if (!typed && sniffed !== OLE && !can.some((type) => acceptsType(accept, type))) {
    return notAccepted(what, { declared, detected, reason: "not-accepted" });
  }
  if (!typed || agreed) return undefined;
  return refusal(`${what}, but it was sent as ${declared}. Give it the right extension, or pick another file.`, {
    declared,
    detected,
    reason: "mismatch",
  });
}

/**
 * The first bytes of the stored file: those the server read while it verified the file, when it did, otherwise read
 * here. An empty file has none: R2 answers any range of it with 416.
 */
async function firstBytes({ storage, file, firstBytes: read }: AfterVerifyContext): Promise<Uint8Array> {
  if (read) return read.subarray(0, SNIFF_BYTES);
  if (file.size === 0) return new Uint8Array(0);
  const range = await storage.getRange(file.key, 0, Math.min(file.size, SNIFF_BYTES) - 1);
  // A throw keeps the verified object and asks the client to retry; the handler logs the cause.
  if (range.error) throw range.error;
  return range.data.subarray(0, SNIFF_BYTES);
}

/**
 * Refuses, at /upload, a request with a file sent as a web page, program, script, or XML or SVG type the route does not
 * name (with `uploadRefusal: "file"`, that file alone); and at /complete, a file whose first bytes show such a type, a
 * type other than the one it was sent as, or, for a file the browser could not type, a type the route does not accept.
 * A file whose bytes show no known type passes as sent.
 */
export function contentChecks(options?: ContentCheckOptions): CloudropPlugin {
  const lists = { allow: readList(options?.allow), deny: readList(options?.deny) };
  const uploadRefusal = readChoice("uploadRefusal", options?.uploadRefusal, ["request", "file"]);
  const reportType = readChoice("reportType", options?.reportType, [false, true]);
  return {
    id: "content-checks",
    server: {
      firstBytes: SNIFF_BYTES,
      // Refused before anything is signed, so no such file reaches the bucket: the whole request, as 1.0 did, or
      // each refused file alone when the app asked for that (M14-S3).
      beforeUpload({ files, accept }) {
        const refused = files.filter(({ type }) => isRefused(type, type, accept, lists));
        if (uploadRefusal === "file") return new Map(refused.map(({ id, type }) => [id, sentAs("This file", type)]));
        return refused[0] && sentAs("One of the files", refused[0].type);
      },
      async afterVerify(context) {
        const { file, accept } = context;
        const sniffed = sniff(await firstBytes(context), file.size);
        const refused = checkContent(file.type, sniffed, accept, lists);
        if (refused) return refused;
        // Only on request: attributes change what a 1.0 route that spreads its context is handed (M14-F9).
        return reportType && sniffed ? { attributes: { detectedType: sniffed.type } } : undefined;
      },
    },
  };
}
