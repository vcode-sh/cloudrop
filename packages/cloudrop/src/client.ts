// The cloudrop/client entry: createCloudropClient and the types a browser app annotates with (decision S4).

import { isList } from "./client/arguments.ts";
import { closeClient, createLifetime } from "./client/close.ts";
import { createConfirm } from "./client/confirm.ts";
import type { UploadContext } from "./client/context.ts";
import { discard } from "./client/discard.ts";
import { type ClientFetch, createEndpoints } from "./client/endpoints.ts";
import { giveUp } from "./client/file-run.ts";
import { startJob } from "./client/job.ts";
import { createLeftovers } from "./client/lifecycle.ts";
import { type ClientOptions, readOptions } from "./client/options.ts";
import { createPool } from "./client/pool.ts";
import { isCrossOrigin } from "./client/post.ts";
import { createRecords } from "./client/records.ts";
import { forget, resumable } from "./client/resumable.ts";
import { resumeJob } from "./client/resume.ts";
import { createSources } from "./client/sources.ts";
import { createPut } from "./client/transport.ts";
import type {
  FileMetadataOf,
  FileOutcome,
  ListedUpload,
  ResumableFilter,
  RouteResumable,
  UploadJob,
  UploadResult,
} from "./client/types.ts";
import type { FileInput, UploadArguments } from "./client/upload-options.ts";
import { fail, ok, type Result } from "./errors.ts";
import type { CompleteResponse, InferableCloudrop, RouteMetadata, RouteName, RouteResult } from "./protocol/types.ts";

export { createInvalidationCoalescer, type InvalidationCoalescer } from "./client/coalescer.ts";
export type { BatchCompleteOptions } from "./client/confirm.ts";
export { createStableEtaEstimator, type StableEta, type StableEtaEstimator } from "./client/eta.ts";
export type { ClientOptions, PersistOptions } from "./client/options.ts";
export type { FileSourceStore } from "./client/sources.ts";
export type {
  FileHandle,
  FileOutcome,
  FileSkip,
  FileSnapshot,
  FileStatus,
  JobSnapshot,
  ResumableFilter,
  ResumableUpload,
  RouteResumable,
  UploadJob,
  UploadResult,
} from "./client/types.ts";
export type { FileInput, PreparedFile, UploadArguments, UploadOptions } from "./client/upload-options.ts";
export {
  CloudropError,
  type CloudropErrorCode,
  type CloudropErrorJson,
  type ContentRefusal,
  type ErrorDetails,
  type RefusedKind,
  type Result,
} from "./errors.ts";
// The wire types of the four endpoints, and the route inference types a client user annotates with (InferableCloudrop,
// RouteMetadata, RouteName, RouteResult; S4, ruling M3-H13), which the root entry exports too.
export type {
  AbortBatchRequest,
  AbortBatchResponse,
  AbortRequest,
  AbortResponse,
  CompleteBatchItemResult,
  CompleteBatchRequest,
  CompleteBatchResponse,
  CompleteRequest,
  CompleteResponse,
  DeferredMultipartTicket,
  Endpoint,
  ErrorBody,
  ErrorResponse,
  FileDescriptor,
  FileTicket,
  InferableCloudrop,
  MultipartTicket,
  RejectedFile,
  RouteFileMetadata,
  RouteMetadata,
  RouteName,
  RouteResult,
  SignedPart,
  SignedRequest,
  SignRequest,
  SignResponse,
  SingleTicket,
  UploadedFile,
  UploadRequest,
  UploadResponse,
} from "./protocol/types.ts";

/** One file or several, each as a File or, in a list, as `{ file, metadata }` with the file's own metadata. */
type Files<TFileMetadata> = ArrayLike<File | FileInput<TFileMetadata>>;

export interface CloudropClient<TCloudrop extends InferableCloudrop = InferableCloudrop> {
  /** Sends one file or several through one /upload; each file then runs on its own through the client's pool. */
  start<TName extends RouteName<TCloudrop>>(
    route: TName,
    files: File | Files<FileMetadataOf<TCloudrop, TName>>,
    ...options: UploadArguments<RouteMetadata<TCloudrop, TName>, FileMetadataOf<TCloudrop, TName>>
  ): UploadJob<RouteResult<TCloudrop, TName>>;
  // The list overload comes first: ReturnType and Parameters read the last one, the single file of earlier versions.
  /** Uploads several files, such as input.files, and resolves with an outcome per file once all have settled. */
  upload<TName extends RouteName<TCloudrop>>(
    route: TName,
    files: Files<FileMetadataOf<TCloudrop, TName>>,
    ...options: UploadArguments<RouteMetadata<TCloudrop, TName>, FileMetadataOf<TCloudrop, TName>>
  ): Promise<UploadResult<RouteResult<TCloudrop, TName>>>;
  /** Uploads one file and resolves with the route's result or the error. */
  upload<TName extends RouteName<TCloudrop>>(
    route: TName,
    file: File,
    ...options: UploadArguments<RouteMetadata<TCloudrop, TName>, FileMetadataOf<TCloudrop, TName>>
  ): Promise<Result<CompleteResponse<RouteResult<TCloudrop, TName>>>>;
  /**
   * The unfinished uploads this browser keeps for the client's namespace, newest first: of `route`, or of all, and
   * with `filter.where` only those it answers true for, such as the ones whose metadata names the page's album.
   */
  resumable<TName extends RouteName<TCloudrop> = RouteName<TCloudrop>>(
    route?: TName,
    filter?: ResumableFilter<RouteResumable<TCloudrop, TName>>,
  ): Promise<Result<RouteResumable<TCloudrop, TName>[]>>;
  /**
   * Continues an unfinished upload with the file the user picked again: the server is asked first which parts the
   * bucket lacks, and only those are sent. The route and the metadata are the upload's own. On a client with
   * `persist.sources` the file can be left out: the one the source store kept is sent, when it is still the upload's.
   */
  resume<TName extends RouteName<TCloudrop>>(
    upload: ListedUpload<TName>,
    file?: File,
    options?: { signal?: AbortSignal },
  ): UploadJob<RouteResult<TCloudrop, TName>>;
  /**
   * Drops one unfinished upload from resumable() without its file: the server is told to abort it, and its record is
   * deleted. `aborted` is true once the server accepted the /abort, which keeps a file whose /complete finished; false
   * when the token could no longer abort anything (the bucket's lifecycle rule cleans up).
   */
  discard(upload: ListedUpload<RouteName<TCloudrop>>): Promise<Result<{ aborted: boolean }>>;
  /**
   * Deletes the namespace's unfinished uploads, which sign-out should do, or every one in this browser with `all`,
   * and the files a source store kept for them.
   */
  forget(options?: { all: true }): Promise<Result<{ forgotten: number }>>;
  /**
   * Stops the client for good, in any phase and as often as called: start(), upload() and resume() are refused with
   * CLIENT_CLOSED, and every file of every route stops. A file that may have completed is kept. Without options, as
   * when another user signed in in another tab, each multipart upload keeps its record and gets no /abort, so its user
   * can resume it on a new client; `{ abort: true }`, at sign-out, cancels every file as job.abort() does, telling the
   * server, and drops the files a source store kept for the namespace. The first call decides; resumable(), discard()
   * and forget() keep working. Resolves once every file it stopped has ended, an /upload it cancelled in flight has
   * answered (within 30 seconds) and each /abort it sent was answered, also for every later call; never rejects.
   */
  close(options?: { abort: true }): Promise<void>;
}

/** A one-file job's result as that file's Result (ruling M3-U5): a file the app skipped answers its ABORTED error. */
function oneFile(result: UploadResult<unknown>): Result<CompleteResponse<unknown>> {
  if (result.error) return fail(result.error);
  // No error of the job: its one file ended done, or skipped.
  const [outcome] = result.data.files as [FileOutcome<unknown>];
  return outcome.status === "done" ? ok(outcome.result) : fail(outcome.error);
}

export function createCloudropClient<TCloudrop extends InferableCloudrop = InferableCloudrop>(
  options: ClientOptions = {},
): CloudropClient<TCloudrop> {
  const { basePath, fetch, concurrency, order, persist, batchComplete, namespace, ...connection } =
    readOptions(options);
  // Looked up on every request, so a fetch patched later is used, and called on globalThis: a browser throws "Illegal
  // invocation" when fetch runs as a method of another object (S18).
  const send: ClientFetch = fetch ?? ((url, init) => globalThis.fetch(url, init));
  let rank = 0;
  const crossOrigin = isCrossOrigin(basePath);
  const endpoints = createEndpoints(basePath, send, connection, crossOrigin);
  const sources = createSources(persist.enabled ? persist.sources : undefined, namespace);
  const context: UploadContext = {
    endpoints,
    confirm: createConfirm(endpoints, batchComplete, crossOrigin),
    // Bucket PUTs go through XMLHttpRequest in a browser unless a fetch option was passed (spec §4.1, ruling M3-U6).
    put: createPut(fetch, send),
    pool: createPool(concurrency),
    order,
    nextRank: () => ++rank,
    // Called only when the page hides, after `context` below exists.
    leftovers: createLeftovers((held) => giveUp(context, held)),
    keepFailed: true,
    // A record that expired takes its kept file with it.
    records: createRecords(persist.enabled, undefined, sources.remove),
    includeSingle: persist.includeSingle,
    sources,
    namespace,
    claims: new Set(),
    batchAbort: batchComplete !== null,
    lifetime: createLifetime(),
  };
  // The server's types reach the client through `import type` only, so the wire answer cannot be checked against them
  // at run time: the casts below give the route's result type to what the server sent.
  function upload(
    route: unknown,
    files: unknown,
    options?: unknown,
  ): Promise<UploadResult<unknown> | Result<CompleteResponse<unknown>>> {
    // No handle to retry with: a failed file tells the server at once (ruling M3-U29).
    const { done } = startJob({ ...context, keepFailed: false }, route, files, options);
    // Anything that is not a list goes the one-file way, so a wrong argument keeps the message it had.
    return isList(files) ? done : done.then(oneFile);
  }
  // No `this`: `const { upload } = createCloudropClient()` works (S2).
  return {
    start: (route, files, ...rest) =>
      startJob(context, route, files, rest[0]) as UploadJob<RouteResult<TCloudrop, typeof route>>,
    upload: upload as CloudropClient<TCloudrop>["upload"],
    resumable: (route, filter) =>
      resumable(context, route, filter) as Promise<Result<RouteResumable<TCloudrop, NonNullable<typeof route>>[]>>,
    resume: (upload, file, options) =>
      resumeJob(context, upload, file, options) as UploadJob<RouteResult<TCloudrop, typeof upload.route>>,
    discard: (upload) => discard(context, upload),
    forget: (options) => forget(context, options),
    close: (options) => closeClient(context, options?.abort === true),
  };
}
