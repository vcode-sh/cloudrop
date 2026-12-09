// route()'s second argument: the callbacks typed from what `authorize` returns, and the types that read that result.

import type { CloudropError } from "../errors.ts";
import type { DeleteContext } from "./delete-context.ts";
import type { Refusal } from "./refusal.ts";
import type { Awaitable } from "./route.ts";
import type {
  AdmitUploadContext,
  AfterCompleteBatchContext,
  AfterCompleteContext,
  BatchItemOutcome,
  CompleteBatchContext,
  CompleteContext,
  FileAdmissionVerdict,
  KeyContext,
  OwnerContext,
} from "./route-context.ts";

/**
 * A store's extra context (an adapter's `tx`) beside the hook's own. At runtime it replaces an authorize field of the
 * same name; the types forbid such a field (`AuthResult`), so a plain intersection is exact. No `Omit`: it would
 * merge `DeleteContext`'s union by `reason` and hide the annotation `onDelete`'s context is inferred from.
 */
type WithExtra<TContext, TExtra> = [keyof TExtra] extends [never] ? TContext : TContext & TExtra;

export type NoExtra = Record<never, never>;

/** Any route's callbacks, as route() spreads them into a definition: each already checked against its own types. */
export type ErasedCallbacks = RouteCallbacks<object, unknown, unknown, NoExtra, unknown, unknown, unknown>;

/**
 * What `authorize` lets through: the result inferred from it, without the refusals. TypeScript sets a refusal aside
 * only when it is one member of a returned union, so `() => forbidden()` alone infers the refusal itself as the result;
 * here it becomes `never`, a route that authorizes no one, which every typed plugin accepts.
 */
export type Authorized<TAuth> = TAuth extends Refusal | CloudropError ? never : TAuth;

/**
 * The authorize result a route's callbacks see: none of its fields when nobody is authorized, since `never` there
 * would type every field name as `never` and let any typo compile. The callbacks of such a route never run.
 */
export type CallbackAuth<TAuth> = [Authorized<TAuth>] extends [never] ? NoExtra : Authorized<TAuth>;

/**
 * route()'s second argument: the callbacks typed from authorize's result. A separate argument because TypeScript
 * infers from callbacks left to right within one object, so one written before authorize would see `object`.
 * `TFileMetadata`, the output of the route's `fileMetadata` schema, comes last: it was added in 1.1.
 */
export interface RouteCallbacks<
  TAuth extends object,
  TMetadata,
  TResult,
  TExtra extends object = NoExtra,
  TDeleted = unknown,
  TErased = TDeleted,
  TFileMetadata = undefined,
> {
  /**
   * Folder for generated keys `<prefix>/<ulid><ext>`. Sanitized like every key. Default: the route's name, so a route
   * `avatar` writes `avatar/<ulid><ext>`. Return `""` to write at the bucket root.
   */
  prefix?: (context: KeyContext<TAuth, TMetadata, TFileMetadata>) => string;
  /**
   * The whole key instead of `<prefix>/<ulid><ext>`. Sanitized like every key. It must be unique: a rejected or
   * aborted upload's object is deleted by key once a HEAD, or a create-only completion, shows the object is this
   * upload's. The delete is not conditional, so another file stored under the same key between the two requests
   * would be deleted.
   */
  key?: (context: KeyContext<TAuth, TMetadata, TFileMetadata>) => string;
  /**
   * Your own admission rules, once per `/upload`: a quota in your tables, a count per album, a size per plan. It runs
   * after the route's own checks and the plugins' `beforeUpload`, before the store reserves anything or a URL is
   * signed, and sees only the files those accepted. Return one verdict per file, in the order given: `"allow"`, or the
   * `CloudropError` that file is refused with, while the others go on. Return one `CloudropError` instead to refuse the
   * whole request. Give a refusal `details` (`{ reason: "album_full" }`) and the client can word it. Nothing is
   * reserved yet when it runs: check again in `onComplete`, where a write decides.
   */
  admit?: (
    context: AdmitUploadContext<TAuth, TMetadata, TFileMetadata>,
  ) => Awaitable<readonly FileAdmissionVerdict[] | CloudropError>;
  /**
   * Runs inside `/complete`, at least once per file; its JSON result reaches the client as `data`.
   *
   * `authorize` is not called again here: `request` carries the caller's cookies and headers, so re-check a session
   * that may have been revoked since `/upload`. Until the token expires (24 hours after `/upload`), whoever holds it
   * can also delete this file through `/abort`, even after `onComplete` has run. A database store closes that gap and
   * runs `onComplete` once per file: inside the store's transaction with `tx` when its route comes from the store's own
   * `route()`, otherwise again only after a crash between claiming the file and recording its completion.
   *
   * Return a `CloudropError` to refuse the file, as `onDelete` does: your writes through `tx` roll back. One that is
   * not retryable ends the upload as rejected and deletes its object; a retryable one, such as `rateLimited(5)`, keeps
   * the object for the client's retry. A throw stays what it was: a failure, answered as a retryable server error.
   *
   * Outside a transaction (no store, or a store without one) it may run more than once for a `file.id`, and must then
   * answer what it answered before: look the file up by `file.id` first and return its result before applying any rule
   * that could refuse. A rule that counts this very file, such as "the album is full", would otherwise refuse a file
   * your app has recorded, and its object would be deleted.
   */
  onComplete?: (context: WithExtra<CompleteContext<TAuth, TMetadata, TFileMetadata>, TExtra>) => Awaitable<TResult>;
  /**
   * `onComplete` for many files at once: it receives every file of one `/complete-batch` that is verified and not yet
   * completed, in request order, and with a transactional store all of them in one transaction: one lock, one quota
   * write, one insert of many rows. Answer one outcome per item, in the same order: `{ ok: true, data }`, or
   * `{ ok: false, error }` to refuse that file as `onComplete` refuses one, while the others complete. A throw rolls
   * the whole batch back and keeps every object for the client's retry. A route with it and no `onComplete` gets a
   * single `/complete` as a batch of one. Its `data` must be of the type `onComplete` returns when the route has both.
   *
   * Each item carries its own `metadata` and `auth`: a batch is the files of one route and, with a store and an
   * `owner`, of one owner, never of one `/upload` request, so read neither from `items[0]` for the others. Outside a
   * transaction it may be handed a file it accepted before, as `onComplete` may: answer that file what it was answered
   * then, before applying any rule that could refuse it.
   */
  onCompleteBatch?: (
    context: WithExtra<CompleteBatchContext<TAuth, TMetadata, TFileMetadata>, TExtra>,
  ) => Awaitable<readonly BatchItemOutcome<TResult>[]>;
  /**
   * With a store: who the file counts against for `quota` and `api.usage`, 1 to 255 characters, or null for no one.
   * Runs once per `/upload`. Not the authorize result signed into the token; return an id, such as a user or team id.
   */
  owner?: (context: OwnerContext<TAuth, TMetadata>) => Awaitable<string | null>;
  /**
   * With a store: runs after the completion is recorded, at most once per file and best effort. A crash right after the
   * recording skips it, and a throw is logged while the client still gets its answer, which waits for it: keep it short.
   * Call storage and other network services here, not in `onComplete`; for work that must happen, write an outbox row
   * through `tx` in `onComplete`. Write it after `onComplete`: TypeScript infers `data`'s type from `onComplete` only
   * when `onComplete` comes first.
   */
  afterComplete?: (context: AfterCompleteContext<TAuth, TMetadata, TResult, TFileMetadata>) => Awaitable<void>;
  /**
   * With a store: `afterComplete` for a batch, once per `/complete-batch`, with every file that request completed: one
   * queue call for all of them. Best effort, as `afterComplete` is. A route with it and no `afterComplete` gets a
   * single `/complete` as a batch of one.
   */
  afterCompleteBatch?: (
    context: AfterCompleteBatchContext<TAuth, TMetadata, TResult, TFileMetadata>,
  ) => Awaitable<void>;
  /**
   * With a store: runs when `api.deleteFile`, a `replace: true` completion or `api.eraseOwner` deletes one of the
   * route's completed files. Return a `CloudropError` to refuse: the file is kept and the caller answers that error; a
   * throw keeps it too, as a failure (store guide). With a transaction it runs inside it, and writes through `tx`
   * commit once, with the deletion; the hook itself may run more than once, so keep other effects idempotent. Without
   * one, at least once, before the deletion. `context` is what the caller passed to `api.deleteFile` or
   * `api.eraseOwner`; a replacement gets the replacing upload's `request` instead. Annotate the parameter,
   * `DeleteContext<FileDeleter>`, and those calls require a `FileDeleter`.
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: `undefined` would refuse every hook that is an async function.
  onDelete?: (context: WithExtra<DeleteContext<TDeleted, TErased>, TExtra>) => Awaitable<void | CloudropError>;
}
