// The public types of a job: several files sent through one /upload (spec §2, §2.2), exported from cloudrop/client.

import type { CloudropError } from "../errors.ts";
import type { Jsonified } from "../protocol/jsonified.ts";
import type { CompleteResponse, RouteFileMetadata, RouteMetadata, RouteName } from "../protocol/types.ts";

/**
 * Where one file of a job stands. `done`, `failed`, `aborted` and `skipped` are final. `preparing` and `skipped` occur
 * only in a job started with `prepareFile` or `beforeStart`.
 */
export type FileStatus =
  | "queued"
  | "preparing"
  | "uploading"
  | "paused"
  | "completing"
  | "done"
  | "failed"
  | "aborted"
  | "skipped";

/** Why `prepareFile` or `beforeStart` left a file out, in the app's own words, with any data it wants to keep. */
export interface FileSkip {
  reason: string;
  data?: unknown;
}

/** One file as a page renders it. */
export interface FileSnapshot<R, TFileMetadata = unknown> {
  /** The same id as the file's handle. */
  id: string;
  name: string;
  size: number;
  type: string;
  status: FileStatus;
  /**
   * Bytes sent, never decreasing while the file keeps its ticket: a re-sent part counts once it passes its earlier
   * attempt. A retry() that starts a new upload starts again from 0.
   */
  bytes: number;
  /** `bytes / size`; for an empty file, 1 once done and 0 before. */
  progress: number;
  /** Bytes per second, averaged over about 3 s; 0 unless uploading. */
  speed: number;
  /** Seconds left at the current speed; null while the speed is 0. */
  eta: number | null;
  error: CloudropError | null;
  result: CompleteResponse<R> | null;
  /** Only on a skipped file, beside its ABORTED `error`: what `prepareFile` or `beforeStart` gave as the reason. */
  skip?: FileSkip;
  /** This file's own metadata (from `{ file, metadata }`, `prepareFile` or `beforeStart`); absent when none was set. */
  fileMetadata?: TFileMetadata;
}

/** The whole job as a page renders it. A new object only when something changed. */
export interface JobSnapshot<R> {
  /** In the order the files were passed. */
  files: readonly FileSnapshot<R>[];
  /**
   * `bytes`, `size`, `progress`, `speed` and `eta` count only the files that did not fail, abort or get skipped, so a
   * failed file never holds the job below 1; `done`, `failed`, `aborted` and `skipped` count files, and `count` is
   * every file of the job.
   */
  totals: {
    bytes: number;
    size: number;
    progress: number;
    speed: number;
    eta: number | null;
    done: number;
    failed: number;
    aborted: number;
    skipped: number;
    count: number;
  };
}

/**
 * How one file of a job ended. A skipped file was never sent: its `error` is ABORTED with `details.reason` "skipped",
 * so code written for failed and aborted files reads it too, and `skip` is what the app gave as the reason.
 */
export type FileOutcome<R> =
  | { id: string; name: string; status: "done"; result: CompleteResponse<R> }
  | { id: string; name: string; status: "failed" | "aborted"; error: CloudropError }
  | { id: string; name: string; status: "skipped"; error: CloudropError; skip: FileSkip };

/**
 * A job's result. Unlike `Result`, `data` stays when some files failed, so the files that succeeded are not hidden;
 * `error` is then the error of the first file, in the order passed, that ended failed or aborted; a skipped file is no
 * error. `data` is null only when nothing started: the server refused the whole job, or the arguments were wrong.
 */
export type UploadResult<R> =
  | { data: { files: FileOutcome<R>[] }; error: null }
  | { data: { files: FileOutcome<R>[] }; error: CloudropError }
  | { data: null; error: CloudropError };

/** One file of a job. */
export interface FileHandle<R = unknown> {
  /** The client's sequence number as text ("1", "2", …): unique per client, stable for the job's life. */
  readonly id: string;
  /** The file's name; the name of the file `prepareFile` put in its place, once it did. */
  readonly name: string;
  /**
   * Stops a queued, preparing or uploading file's requests and keeps what it sent: the parts that landed stay, and its bytes stay
   * as counted. A file that is completing or has settled ignores it.
   */
  pause(): void;
  /** Sends a paused file's parts that have not landed; a single PUT starts again. Other files ignore it. */
  resume(): void;
  /**
   * Cancels this file only, paused or not: its bucket PUTs and /sign calls stop, it ends aborted at once, and the
   * server is told of the ticket it holds. A file still waiting for its ticket ends aborted at once, and the ticket
   * its /upload brings later is aborted. A file that is completing is not cut off: it ends when the /complete in
   * flight answers, within 2 minutes, as done when the server completed it (the file is stored and onComplete ran) and
   * as aborted otherwise. A failed file ends aborted too, and the server is told to drop what it kept for retry(),
   * unless a /complete may have finished the file or the page already gave its ticket up (pagehide). A done file
   * ignores it.
   */
  abort(): void;
  /**
   * Sends a failed file again: with its ticket, only the parts that have not landed; when that ticket cannot succeed
   * (expired, refused, or a failure only a new upload fixes), as a new upload with a new key. Resolves with the file's
   * outcome once it settles. A file still sending is waited for, a paused one until it is resumed, and a done or
   * aborted one resolves as it is.
   */
  retry(): Promise<FileOutcome<R>>;
}

/** Several files sent through one /upload and one connection pool. */
export interface UploadJob<R> {
  /** The files in the order they were passed. */
  readonly files: readonly FileHandle<R>[];
  /**
   * Settles once, when every file has first settled, with those outcomes: a later retry() never changes it. Never
   * rejects.
   */
  readonly done: Promise<UploadResult<R>>;
  /** Cancels every file that has not ended done, as FileHandle.abort does and as the signal does. */
  abort(): void;
  /** Pauses every file that is queued or uploading, as FileHandle.pause does. */
  pause(): void;
  /** Resumes every paused file. */
  resume(): void;
  /**
   * Retries every failed file, as FileHandle.retry does, with one /upload for all that need a new ticket. Resolves
   * with every file's current outcome once all have settled, or with `data` null and the error when that /upload asked
   * for every file of the job and was refused or cancelled; never rejects.
   */
  retry(): Promise<UploadResult<R>>;
  /**
   * Calls `listener` when the snapshot changes: at once on a status change, at most every 100 ms while bytes flow, and
   * every second while a file uploads. Returns the unsubscribe. Needs no `this`, as `useSyncExternalStore` calls it.
   */
  subscribe(listener: () => void): () => void;
  /** The current snapshot: the same object until something changes. */
  getSnapshot(): JobSnapshot<R>;
}

/**
 * An unfinished upload this browser keeps, as `resumable()` lists it: enough to ask the user for the file again, or to
 * tell which page of the app it belongs to. A plain, JSON-safe object; never the upload's token or key.
 */
export interface ResumableUpload<TName extends string = string, TMetadata = unknown, TFileMetadata = unknown> {
  /** The upload's id, stable across page loads: the ticket's `id`. */
  id: string;
  route: TName;
  name: string;
  size: number;
  type: string;
  lastModified: number;
  /** ISO 8601: when its token expires. A minute before that it is no longer listed. */
  expiresAt: string;
  /** The route metadata the upload started with, as JSON kept it: a copy of this listing's own; undefined without. */
  metadata: TMetadata;
  /** The file's own metadata the upload started with, as JSON kept it; absent without. */
  fileMetadata?: TFileMetadata;
  /**
   * Only on a client with `persist.sources`: whether the source store still answers a file for this upload, so that
   * `resume(upload)` needs no file from the user. The file is compared with the upload's only when it resumes.
   */
  hasLocalSource?: boolean;
}

/**
 * An upload as resume() and discard() take it: one resumable() listed, also one an app kept from before 1.1, whose
 * listing had no metadata.
 */
export type ListedUpload<TName extends string = string> = Omit<ResumableUpload<TName>, "metadata"> & {
  metadata?: unknown;
};

/** Which unfinished uploads `resumable()` lists. */
export interface ResumableFilter<TUpload = ResumableUpload> {
  /**
   * Return true to list this upload, such as one whose metadata names the album the page shows. It gets the whole
   * listed upload, `hasLocalSource` included. An upload for which it throws is left out.
   */
  where?: (upload: TUpload) => boolean;
}

/** What a listing keeps of metadata sent as JSON: its JSON form, and undefined where none was sent. */
type Kept<T> = Jsonified<T> | (undefined extends T ? undefined : never);

/**
 * The metadata a client sends with each file of the route, as RouteFileMetadata gives it; anything for a client
 * created without the server's type, which knows no route's schema.
 */
export type FileMetadataOf<TCloudrop, TName extends RouteName<TCloudrop>> =
  string extends RouteName<TCloudrop> ? unknown : RouteFileMetadata<TCloudrop, TName>;

/** An unfinished upload of route `TName` of the server `TCloudrop`, with the route's metadata types. */
export type RouteResumable<TCloudrop, TName extends RouteName<TCloudrop>> = ResumableUpload<
  TName,
  Kept<RouteMetadata<TCloudrop, TName>>,
  Kept<FileMetadataOf<TCloudrop, TName>>
>;
