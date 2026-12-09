// The public types of cloudrop/react (spec §6.1): what createUploadHooks returns and what its hooks take and give.

import type { ChangeEvent, DragEvent } from "react";
import type { FileMetadataOf, ListedUpload } from "../client/types.ts";
import type {
  ClientOptions,
  CloudropClient,
  CloudropError,
  FileInput,
  FileOutcome,
  FileSnapshot,
  InferableCloudrop,
  JobSnapshot,
  Result,
  ResumableFilter,
  RouteMetadata,
  RouteName,
  RouteResult,
  RouteResumable,
  UploadOptions,
  UploadResult,
} from "../client.ts";

/** The client's options, to create the client on first use in the browser; or `{ client }` to share one. */
export type UploadHooksOptions<TCloudrop extends InferableCloudrop> =
  | ClientOptions
  | {
      // The added member is not generic, so a client of another server's routes is refused: the client's own generic
      // methods compare by their constraints, which would let any CloudropClient pass. A property, not a method, so
      // its parameter is compared strictly and a client of fewer routes is refused too.
      client: CloudropClient<TCloudrop> & { resumable: (route?: RouteName<TCloudrop>) => unknown };
    };

/** The steps the client runs on the files before /upload, as `start()` takes them. */
type PipelineOptions<TFileMetadata> = Pick<
  UploadOptions<unknown, TFileMetadata>,
  "prepareFile" | "prepareConcurrency" | "beforeStart" | "chunkSize" | "chunkConcurrency"
>;

export interface UseUploadOptions<TMetadata, R = unknown, TFileMetadata = unknown>
  extends PipelineOptions<TFileMetadata> {
  /**
   * Optional container scope (such as a gallery, album, or draft id). Hooks with the same `route` and `scope` share
   * state; hooks with different scopes stay isolated so navigating between containers never mixes lists or cancels.
   */
  scope?: string;
  /** Sent with every upload of the hook, validated by the route's schema; the latest render's value is used. */
  metadata?: TMetadata;
  /** The input's `multiple`; without it a drop uploads only its first file. Default false. */
  multiple?: boolean;
  /** The input's `accept`, such as "image/*": it filters the file picker only, the route's `accept` decides. */
  accept?: string;
  /**
   * A file of this route ended done, on its first try or after retry(), from any component on the route. Called for a
   * file that ended while this component was mounted, even when that end unmounts it; the latest render's function is
   * called.
   */
  onUploaded?: (file: Extract<FileOutcome<R>, { status: "done" }>) => void;
  /**
   * A file of this route ended failed (error.file is set), or a start was refused without a file row (error.file is
   * undefined). Never called for a cancel. Called as onUploaded is.
   */
  onError?: (error: CloudropError) => void;
}

/** The options argument is required when the route's metadata is. */
export type UseUploadArguments<TMetadata, R = unknown, TFileMetadata = unknown> = undefined extends TMetadata
  ? [options?: UseUploadOptions<TMetadata, R, TFileMetadata>]
  : [options: UseUploadOptions<TMetadata, R, TFileMetadata> & { metadata: TMetadata }];

/** One file of useUpload's `files`: the client's snapshot of it, with that file's controls (FileHandle). */
export interface UploadItem<R, TFileMetadata = unknown> extends FileSnapshot<R, TFileMetadata> {
  pause(): void;
  resume(): void;
  abort(): void;
  retry(): Promise<FileOutcome<R>>;
}

/** Spread onto an `<input>`: picking files uploads them. */
export interface InputProps {
  type: "file";
  multiple: boolean;
  accept: string | undefined;
  /** Uploads the picked files and clears the input, so that picking the same file again uploads it again. */
  onChange(event: ChangeEvent<HTMLInputElement>): void;
}

/** Spread onto any element: dropping files on it uploads them. */
export interface DropProps {
  onDragEnter(event: DragEvent<HTMLElement>): void;
  onDragOver(event: DragEvent<HTMLElement>): void;
  onDragLeave(event: DragEvent<HTMLElement>): void;
  onDrop(event: DragEvent<HTMLElement>): void;
}

export interface UseUploadResult<R, TName extends string, TMetadata, TFileMetadata = unknown> {
  /**
   * Every file of the uploads started on this route through any hook of the factory, in start order, kept across
   * unmounts. A file's object changes only when that file does.
   */
  files: readonly UploadItem<R, TFileMetadata>[];
  /** As JobSnapshot's totals, across the uploads in `files`: failed and aborted files are left out of the bytes. */
  totals: JobSnapshot<R>["totals"];
  /** True while a file is preparing, queued, uploading or completing; a paused file is not uploading. */
  isUploading: boolean;
  /** True while files are dragged over the element that has getDropProps(). */
  isDragOver: boolean;
  /**
   * The route's last start refused without a file row, such as CLIENT_CLOSED after close(); cleared by the route's next
   * start and by clear().
   */
  startError: CloudropError | null;
  /**
   * Starts one upload of the files and resolves with its result once every file has first settled. A FileList, an
   * array or one File, or a list of `{ file, metadata }` for a route with per-file metadata; null or an empty list
   * resolves null and starts nothing. Any option passed here (`metadata`, `signal`, or a pipeline step) overrides the
   * hook's for this call.
   */
  upload(
    files: File | ArrayLike<File | FileInput<TFileMetadata>> | null,
    options?: Partial<PipelineOptions<TFileMetadata>> & { metadata?: TMetadata; signal?: AbortSignal },
  ): Promise<UploadResult<R> | null>;
  getInputProps(): InputProps;
  getDropProps(): DropProps;
  /** Pauses every queued or uploading file in `files`. */
  pause(): void;
  /** Un-pauses every paused file in `files`. */
  resume(): void;
  /**
   * Continues an upload useResumable listed, with the file the user picked again, as one more upload in `files`. The
   * file can be left out for an upload whose `hasLocalSource` is true.
   */
  resumeUpload(upload: ListedUpload<TName>, file?: File): Promise<UploadResult<R>>;
  /** Cancels every file in `files` that has not ended done. */
  abort(): void;
  /** Sends every failed file in `files` again; resolves once they have settled. */
  retry(): Promise<void>;
  /**
   * Removes from `files`, for every component on the route, the uploads whose every file ended done, aborted or
   * skipped. One with a failed file stays: retry() can still send it.
   */
  clear(): void;
}

/**
 * One route's records as a union per route, so that `record.route === "files"` narrows the record, each with its
 * route's metadata types as the client's resumable() lists them.
 */
type ResumableOf<TName extends string, TCloudrop extends InferableCloudrop> =
  TName extends RouteName<TCloudrop> ? RouteResumable<TCloudrop, TName> : never;

export interface UseResumableResult<TName extends string, TCloudrop extends InferableCloudrop = InferableCloudrop> {
  /**
   * The client's resumable() list, newest first; `[]` on the server, before the first read, when it failed, and after
   * `route` changes until that route's read answers.
   */
  uploads: readonly ResumableOf<TName, TCloudrop>[];
  /**
   * The ids of the listed uploads this hook's discard() is dropping, from the call until the list is read again: a
   * second discard() of one of them would answer UPLOAD_IN_USE, so a page disables its button meanwhile.
   */
  discardingIds: ReadonlySet<string>;
  /**
   * Reads the list again; resolves with the client's answer for the route, before `where`, whose error says why the
   * list is empty.
   */
  refresh(): Promise<Result<ResumableOf<TName, TCloudrop>[]>>;
  /**
   * The client's discard(): drops one listed upload without its file, then reads the list again. `aborted` is true once
   * the server accepted the /abort, which keeps a file whose /complete finished; false when the token could no longer
   * abort anything (the bucket's lifecycle rule cleans up).
   */
  discard(upload: ListedUpload<TName>): Promise<Result<{ aborted: boolean }>>;
  /**
   * The client's forget(): deletes the unfinished uploads of the client's namespace, of every route, not only this
   * hook's, then reads the list again.
   */
  forget(): Promise<Result<{ forgotten: number }>>;
}

export interface UploadHooks<TCloudrop extends InferableCloudrop> {
  /**
   * Uploads to `route`, with the files, progress and controls a page renders. Every component on one route shares its
   * list, and unmounting cancels nothing: a component that mounts again shows its running and failed files.
   */
  useUpload<TName extends RouteName<TCloudrop>>(
    route: TName,
    ...options: UseUploadArguments<
      RouteMetadata<TCloudrop, TName>,
      RouteResult<TCloudrop, TName>,
      FileMetadataOf<TCloudrop, TName>
    >
  ): UseUploadResult<
    RouteResult<TCloudrop, TName>,
    TName,
    RouteMetadata<TCloudrop, TName>,
    FileMetadataOf<TCloudrop, TName>
  >;
  /**
   * The unfinished uploads this browser keeps, of `route` or of every route, without the ones this page holds, and
   * with `where` only those it answers true for; read after mount and whenever an upload of these hooks may have
   * changed them.
   */
  useResumable<TName extends RouteName<TCloudrop> = RouteName<TCloudrop>>(
    route?: TName,
    // The latest render's `where` is used, on the list already read: a changed filter needs no new read.
    options?: ResumableFilter<ResumableOf<TName, TCloudrop>>,
  ): UseResumableResult<TName, TCloudrop>;
  /**
   * The client's close(), for every route the hooks upload to: afterwards every upload resolves CLIENT_CLOSED. Without
   * options, as when the user changed in another tab, multipart uploads keep their records for that user's next
   * client; with `{ abort: true }`, at sign-out, every file is cancelled and the server told. Resolves once every file
   * stopped and each /abort was answered. Not a hook: call it from an event handler or an effect.
   */
  close(options?: { abort: true }): Promise<void>;
}
