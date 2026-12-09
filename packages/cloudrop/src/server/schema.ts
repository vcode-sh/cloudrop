// Standard Schema v1 (https://standardschema.dev), typed here so cloudrop depends on no schema library: zod, valibot
// and arktype values all satisfy this interface.

import { CloudropError, fail, ok, type Result } from "../errors.ts";
import { formatBytes } from "../storage/validate.ts";

export interface StandardSchema<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardResult<Output> | Promise<StandardResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}

export type StandardResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardIssue> };

export interface StandardIssue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
}

export type SchemaInput<TSchema> = TSchema extends StandardSchema<infer Input, unknown> ? Input : undefined;
export type SchemaOutput<TSchema> = TSchema extends StandardSchema<unknown, infer Output> ? Output : undefined;

/** Metadata travels inside every upload token (spec §5.2); the same 2 KiB cap as object metadata keeps tokens small. */
export const MAX_METADATA_JSON_BYTES: number = 2048;

/**
 * Deeper metadata is refused before anything walks it. JSON.parse reads any depth in a loop, but a schema's validation
 * and JSON.stringify recurse, so depth alone, in a body far under the size cap, could overflow the stack (M11-R42).
 */
const MAX_METADATA_DEPTH = 32;
const encoder = new TextEncoder();

const invalidMetadata = (message: string): CloudropError => new CloudropError("INVALID_METADATA", message);

/** Whether parsed JSON has a value inside more than `limit` nested arrays and objects. A loop, one level per turn. */
function nestsDeeperThan(value: unknown, limit: number): boolean {
  let level = [value];
  for (let depth = 0; depth <= limit && level.length > 0; depth++) {
    level = level.flatMap((item) => (item && typeof item === "object" ? Object.values(item) : []));
  }
  return level.length > 0;
}

/** Control characters, Unicode line and paragraph separators, and bidi overrides and isolates (Trojan Source). */
const UNSAFE_IN_LOGS = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;

/**
 * The first issue for the client: the message with its path, cut to 200 characters. Both can echo the client's own
 * input (a record key, a received value), so characters that break or reorder a log line become spaces.
 */
function describeIssue(issue: StandardIssue): string {
  const path = (issue.path ?? []).map((segment) => String(typeof segment === "object" ? segment.key : segment));
  const text = path.length > 0 ? `${String(issue.message)} (at ${path.join(".")})` : String(issue.message);
  return Array.from(text.replace(UNSAFE_IN_LOGS, " ")).slice(0, 200).join("");
}

/** Which metadata is validated: how its messages name it, and the most bytes its JSON may take. */
export interface MetadataKind {
  /** "The metadata", or "This file's metadata" for a file's own. */
  subject: string;
  /** The refusal of metadata sent where the route takes none. */
  none: string;
  maxBytes: number;
}

const ROUTE_METADATA: MetadataKind = {
  subject: "The metadata",
  none: "This upload takes no metadata. Remove it.",
  maxBytes: MAX_METADATA_JSON_BYTES,
};

/**
 * The schema's output for `value` (what the route's callbacks see) and its JSON (what the token carries), checked to
 * fit in a token. The JSON is measured once and returned, because a `toJSON` may answer differently the next time it
 * runs. A route without a schema takes no metadata. A schema that throws, or whose output has no JSON form, is a server
 * bug: the error escapes to the handler, which answers SERVER_ERROR. `kind` is the request's metadata unless a file's
 * own is validated.
 */
export async function validateMetadata(
  schema: StandardSchema | undefined,
  value: unknown,
  kind: MetadataKind = ROUTE_METADATA,
): Promise<Result<{ value: unknown; json: string | undefined }>> {
  const { subject, maxBytes } = kind;
  if (schema === undefined) {
    return value === undefined ? ok({ value: undefined, json: undefined }) : fail(invalidMetadata(kind.none));
  }
  if (nestsDeeperThan(value, MAX_METADATA_DEPTH)) {
    return fail(invalidMetadata(`${subject} is nested more than 32 levels deep. Send a flatter value.`));
  }
  const result = await schema["~standard"].validate(value);
  if (result.issues) {
    const first = result.issues[0];
    const detail = first ? `: ${describeIssue(first)}` : "";
    return fail(invalidMetadata(`${subject} is not valid${detail}. Correct it and try again.`));
  }
  const json = JSON.stringify(result.value);
  // A function or symbol would vanish from the token while the server treats the metadata as validated.
  if (json === undefined && result.value !== undefined) {
    throw new TypeError(
      "The metadata schema returned a value with no JSON form, such as a function. Return plain data from the schema.",
    );
  }
  if (json !== undefined && encoder.encode(json).length > maxBytes) {
    return fail(
      invalidMetadata(
        `${subject} is larger than ${formatBytes(maxBytes)}. Send less, and keep large values in your database.`,
      ),
    );
  }
  return ok({ value: result.value, json });
}

/**
 * A file's own metadata against the route's `fileMetadata` schema, under the route's byte cap. A failure refuses that
 * file alone (M14-S1).
 */
export const validateFileMetadata = (
  route: { definition: { fileMetadata?: StandardSchema }; fileMetadataBytes: number },
  value: unknown,
): Promise<Result<{ value: unknown; json: string | undefined }>> =>
  validateMetadata(route.definition.fileMetadata, value, {
    subject: "This file's metadata",
    none: "This upload takes no metadata for a single file. Remove it from the file.",
    maxBytes: route.fileMetadataBytes,
  });
