// What start() and upload() take besides the route: a file with its own metadata, and the options of one call, with
// the steps an app runs on its files before /upload (M14-C3 to M14-C6).

import type { FileSkip } from "./types.ts";

/** A file with its own metadata, for a route that declares `fileMetadata`. */
export interface FileInput<TFileMetadata = unknown> {
  file: File;
  /** Sent with this file to /upload and validated by the route's `fileMetadata` schema. Kept for a resume. */
  metadata?: TFileMetadata;
}

/** What `prepareFile` and `beforeStart` answer for one file. Every field is optional; an absent one changes nothing. */
export interface PreparedFile<TFileMetadata = unknown> {
  /** The file to upload in place of the one passed, such as the same bytes with the type the browser did not name. */
  file?: File;
  /** This file's own metadata, in place of what was passed with it. */
  metadata?: TFileMetadata;
  /** Leaves the file out before /upload: it ends `skipped`, with this as its `skip`. */
  skip?: FileSkip;
}

/** What a step answers: its value or nothing, at once or as a promise. */
// biome-ignore lint/suspicious/noConfusingVoidType: `undefined` would refuse every step that is an async function.
type Answer<T> = T | undefined | void | Promise<T | undefined | void>;

export interface UploadOptions<TMetadata = unknown, TFileMetadata = unknown> {
  /** Validated by the route's schema on the server. */
  metadata?: TMetadata;
  /**
   * Cancels the upload as abort() does: bucket PUTs and /sign calls stop, the server is told, and the result is
   * ABORTED. A /complete already in flight is waited for, within 2 minutes; when it completes the file, the result is
   * that file. An /upload in flight is left to answer behind the result, and each ticket it brings is aborted.
   */
  signal?: AbortSignal;
  /**
   * Called once per file before /upload, such as to read an image's size from its first bytes or to hash it. The file
   * is `preparing` meanwhile. Answer a file to upload in its place, its metadata, or `skip`; nothing leaves the file
   * as it is. A throw or a rejection fails that file only: a CloudropError as it is, anything else as INVALID_INPUT
   * with the thrown value as its `cause`. `signal` fires when the file is cancelled: the file ends then, without
   * waiting for the call, and what the call answers later is dropped. `index` counts from 0 in the order the files
   * were passed and `total` is their number. A retry() of a file that failed here calls it again; a file that passed
   * is never prepared twice. Give a file you answer the `lastModified` of the one passed, or resume() cannot match
   * the file the user picks again.
   */
  prepareFile?: (
    file: File,
    context: { id: string; index: number; total: number; signal: AbortSignal },
  ) => Answer<PreparedFile<TFileMetadata>>;
  /** How many `prepareFile` calls of this job run at once: 1 to 32. Default 4. */
  prepareConcurrency?: number;
  /**
   * Called once per chunk (once per job without `chunkSize`) after its files were prepared and before its /upload,
   * with the files `prepareFile` did not skip or fail, such as to ask your server which of them it already has.
   * Answer one entry per file in the same order, or nothing. A throw or a rejection fails every file of the chunk.
   * `signal` fires when the job is cancelled, which then ends without waiting for the call.
   */
  beforeStart?: (context: {
    files: readonly (FileInput<TFileMetadata> & { id: string })[];
    signal: AbortSignal;
  }) => Answer<readonly (PreparedFile<TFileMetadata> | undefined)[]>;
  /**
   * Sends the files in chunks of this many, each through its own `prepareFile` calls, `beforeStart` and /upload, so
   * the first files upload while later chunks are still prepared. Keep it at or under the route's `maxFiles`. Without
   * it every file goes through one /upload. A whole number of 1 or more. When a chunk's /upload is refused for good
   * for a reason that is not that request's size, such as UNAUTHORIZED, the files of the chunks not yet asked fail
   * with that error, neither prepared nor asked for.
   */
  chunkSize?: number;
  /**
   * How many chunks may be prepared and open at once: 1 to 6. Default 2. With `chunkSize`, later chunks wait once
   * `chunkSize * chunkConcurrency` files are open, keeping the connection pool busy without opening the whole queue.
   */
  chunkConcurrency?: number;
}

/** The options argument is required when the route's metadata is. */
export type UploadArguments<TMetadata, TFileMetadata = unknown> = undefined extends TMetadata
  ? [options?: UploadOptions<TMetadata, TFileMetadata>]
  : [options: UploadOptions<TMetadata, TFileMetadata> & { metadata: TMetadata }];
