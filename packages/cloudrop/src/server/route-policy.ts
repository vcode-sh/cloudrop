// route()'s first argument: what a route accepts and how long its uploads live. Everything here is known before
// `authorize` runs; the callbacks typed from its result are in route-callbacks.ts.

import type { CloudropError } from "../errors.ts";
import type { Refusal } from "./refusal.ts";
import type { Awaitable } from "./route.ts";
import type { AuthorizeContext } from "./route-context.ts";
import type { SchemaOutput, StandardSchema } from "./schema.ts";
import type { Size } from "./size.ts";

/** route()'s first argument: every option that is not typed from authorize's result. */
export interface RoutePolicy<
  TAuth extends object,
  TSchema extends StandardSchema | undefined,
  TFileSchema extends StandardSchema | undefined = undefined,
> {
  /** MIME types such as "image/png", "image/*" or "*\/*". The file name's extension must agree with the type. */
  accept: string | readonly string[];
  /** Bytes, or "5MB" style (binary units). */
  maxSize: Size;
  /** Files per `/upload` call, and tokens per `/complete-batch` call, 1 to 100. Default 10. */
  maxFiles?: number;
  /** Any Standard Schema (zod, valibot, arktype). Its output, as JSON, must fit in 2 KiB. */
  metadata?: TSchema;
  /**
   * Any Standard Schema, validated once for each file of an `/upload` against that file's own `metadata`: a width and a
   * height, a capture time, a checksum. A file whose metadata fails it is refused alone, with INVALID_METADATA; the
   * others go on. It is signed into the upload token, which the browser can read: never a secret. Without it, a file
   * that sends metadata of its own is refused.
   */
  fileMetadata?: TFileSchema;
  /** The most bytes one file's `fileMetadata` output may take as JSON, 1 to 4096. Default 2048. */
  maxFileMetadataBytes?: number;
  /** "public" needs the storage's `publicUrl`. Default: "public" when the storage has one, otherwise "private". */
  visibility?: "public" | "private";
  /**
   * With a store and `owner`: one file per owner, such as an avatar. The completion that records a new file deletes the
   * owner's previous ones on this route in the same database write, so two uploads at once leave exactly one; their
   * objects are removed right after, and by the sweep if that fails. Read the kept file with `api.files`, not a pointer
   * set in `onComplete` (store guide). `maxFiles` is then 1; under a quota the owner needs room for both files.
   */
  replace?: boolean;
  /**
   * How long an upload may be resumed and completed, in seconds: the life of its token and, with a store, of its
   * pending row. 300 (5 minutes) to 604800 (7 days). Default 86400 (24 hours). Keep a rotated `secret` for at least the
   * longest of your routes'.
   */
  tokenTtlSeconds?: number;
  /**
   * How long one signed URL lives, in seconds; the client renews it through `/sign`. 60 to 3600 (1 hour). Default 900
   * (15 minutes). The last URL of an upload ends this long before its token, or half the token's life when that is
   * shorter, so a PUT started under it can still be completed.
   */
  urlTtlSeconds?: number;
  /**
   * With a store: how long a file whose `/complete` failed may be tried again, in milliseconds, counted from the first
   * failure. Once it has passed, the next `/complete` or the sweep ends the upload as expired, frees its reserved bytes
   * and removes its object, without waiting for the token. 1000 to the token's life. Default: none, the token decides.
   */
  confirmationRetryWindowMs?: number;
  /** Files larger than this use multipart on this route; overrides `createCloudrop`'s `multipartThreshold`. */
  multipartThreshold?: Size;
  /**
   * With a store: a multipart upload is created in the storage only when the client first asks `/sign` for its parts,
   * not at `/upload`, which answers a `"multipart-deferred"` ticket. For queues of many large files, most of which
   * wait: a cancelled queue leaves no open uploads. A client older than 1.1 cannot upload such a ticket: turn it on
   * once no page runs one. Default false.
   */
  deferMultipart?: boolean;
  /**
   * Required. Return a plain object with the facts later steps need (they are signed into the upload token, which the
   * browser can read: return ids, never secrets), or refuse with `unauthorized()`, `forbidden()`, `rateLimited(seconds)`
   * or a `CloudropError` of a code /upload may send (server guide). `allowAnyone` makes the route public.
   *
   * It runs only in `/upload`. The token it signs is the authority for the token's life (24 hours unless
   * `tokenTtlSeconds` says otherwise), so a session revoked mid-upload can still finish that upload; check the session
   * again in `onComplete` when that matters.
   */
  authorize: (context: AuthorizeContext<SchemaOutput<TSchema>>) => Awaitable<TAuth | Refusal | CloudropError>;
}
