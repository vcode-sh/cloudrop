// What a route's callbacks receive: the authorize result beside the fields cloudrop sets on every context.

import type { CloudropError } from "../errors.ts";
import type { Jsonified } from "../protocol/jsonified.ts";
import type { UploadedFile } from "../protocol/types.ts";

/**
 * Names cloudrop puts, or may put, into a route context: an authorize result may not use them, so a context
 * field added after 1.0 cannot collide with an app's own. At runtime cloudrop's fields still win. The check reads the
 * result's declared keys, so a type with an index signature, such as `Record<string, string>` or a JWT payload, passes
 * it and may still carry one of these names: copy the claims you need into a plain object.
 */
export type ReservedName = "request" | "metadata" | "file" | "data" | "tx" | "route" | "signal";

/**
 * An authorize result's own fields, as a context shows them beside cloudrop's. `TAdded` names the fields 1.1 added to
 * that context: not reserved, since a result written for 1.0 may use one and must keep compiling, but left out here,
 * because cloudrop's own field stands in the context under that name.
 */
// At runtime a field 1.1 added is set only where its feature is used (a route with `fileMetadata`, a plugin that
// reports attributes), so a 1.0 route that spreads the rest of its context gets the keys it always got.
type OwnFields<TAuth, TAdded extends string = never> = Omit<TAuth, ReservedName | TAdded>;

/** An authorize result: a plain object without any reserved name (an index signature is not checked). */
export type AuthResult = object & { [K in ReservedName]?: never };

export interface AuthorizeContext<TMetadata> {
  /**
   * The request as the handler received it, for its headers (cookies, `authorization`) and `url`. Its body is already
   * read, so `request.json()` and `request.text()` throw: what the client sent is in `metadata`.
   */
  request: Request;
  metadata: TMetadata;
}

/** `owner` sees the live authorize result inside `/upload`, once for all of its files. */
export type OwnerContext<TAuth, TMetadata> = OwnFields<TAuth> & AuthorizeContext<TMetadata>;

/** `prefix` and `key` see the live authorize result; this runs inside `/upload`, once per file. */
export type KeyContext<TAuth, TMetadata, TFileMetadata = undefined> = OwnFields<TAuth, "fileMetadata"> &
  AuthorizeContext<TMetadata> & {
    file: { id: string; name: string; size: number; type: string; ext: string };
    /** This file's own metadata, as the route's `fileMetadata` schema returned it; undefined without one. */
    fileMetadata: TFileMetadata;
  };

/** What `admit` answers for one file: "allow", or the error that file is refused with. */
export type FileAdmissionVerdict = "allow" | CloudropError;

/**
 * `admit` sees the live authorize result inside `/upload`, once for all the files the route's own checks and the
 * plugins accepted, in request order, each with the key it will be stored under.
 */
export type AdmitUploadContext<TAuth, TMetadata, TFileMetadata = undefined> = OwnFields<TAuth, "files"> &
  AuthorizeContext<TMetadata> & {
    files: readonly {
      id: string;
      key: string;
      name: string;
      size: number;
      type: string;
      /** This file's own metadata, as the route's `fileMetadata` schema returned it; undefined without one. */
      fileMetadata: TFileMetadata;
    }[];
  };

/**
 * What the plugins' `afterVerify` learned from the stored file, such as the type its first bytes show. Never sent to
 * the client and never stored: read it in `onComplete`.
 */
export type VerifiedAttributes = Readonly<Record<string, unknown>>;

/** What a completion knows of one file, whichever callback receives it: the token's JSON form of each value. */
interface CompletedFile<TMetadata, TFileMetadata> {
  file: UploadedFile;
  /** undefined on a route without a schema, and possibly undefined when the schema's output can be. */
  metadata: Jsonified<TMetadata> | (undefined extends TMetadata ? undefined : never);
  /** undefined on a route without a `fileMetadata` schema, and possibly undefined when its output can be. */
  fileMetadata: Jsonified<TFileMetadata> | (undefined extends TFileMetadata ? undefined : never);
  /** What the plugins' `afterVerify` reported for this file; absent when none reported anything. */
  verifiedAttributes?: VerifiedAttributes;
}

/** `onComplete` runs inside `/complete`, so it sees what the token carried: the JSON form of each value. */
export type CompleteContext<TAuth, TMetadata, TFileMetadata = undefined> = OwnFields<
  Jsonified<TAuth>,
  "fileMetadata" | "verifiedAttributes"
> &
  CompletedFile<TMetadata, TFileMetadata> & {
    /**
     * The `/complete` request, for its headers (cookies, `authorization`) and `url`. Its body, the upload token, is
     * already read, so `request.json()` and `request.text()` throw: the upload is in `file` and `metadata`.
     */
    request: Request;
  };

/**
 * What `/complete` sends as `data`: the JSON form of the result, and null where `onComplete` gave undefined or nothing.
 * A `CloudropError` an `onComplete` returns is a refusal, never data.
 */
export type CompleteData<TResult> =
  | Jsonified<Exclude<TResult, CloudropError>>
  | (undefined extends TResult ? null : never);

/** `afterComplete` sees what `onComplete` sees, plus the `data` the client was sent. */
export type AfterCompleteContext<TAuth, TMetadata, TResult, TFileMetadata = undefined> = CompleteContext<
  TAuth,
  TMetadata,
  TFileMetadata
> & {
  data: CompleteData<Awaited<TResult>>;
};

/** One file of a batch. Its `auth` is its own token's: two `/upload` calls may have authorized differently. */
export interface BatchCompleteItem<TAuth, TMetadata, TFileMetadata = undefined>
  extends CompletedFile<TMetadata, TFileMetadata> {
  /** The JSON snapshot of `authorize`'s result that this file's token carries. */
  auth: Omit<Jsonified<TAuth>, ReservedName>;
}

/** What `onCompleteBatch` answers for one item: its result, or the error that file is refused with. */
export type BatchItemOutcome<TResult> = { ok: true; data: TResult } | { ok: false; error: CloudropError };

/** `onCompleteBatch` sees every file of one `/complete-batch` that is verified and not yet completed, in request order. */
export interface CompleteBatchContext<TAuth, TMetadata, TFileMetadata = undefined> {
  /** The `/complete-batch` request, for its headers and `url`. Its body is already read. */
  request: Request;
  items: readonly BatchCompleteItem<TAuth, TMetadata, TFileMetadata>[];
}

/** `afterCompleteBatch` sees the items this request completed, each with the `data` the client was sent. */
export interface AfterCompleteBatchContext<TAuth, TMetadata, TResult, TFileMetadata = undefined> {
  request: Request;
  items: readonly (BatchCompleteItem<TAuth, TMetadata, TFileMetadata> & { data: CompleteData<Awaited<TResult>> })[];
}
