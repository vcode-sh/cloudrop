// What every upload of one client shares: its endpoints, its connection pool, what it keeps in the browser and its
// lifetime. createCloudropClient builds one (client.ts); upload() runs on a copy that keeps no failed file.

import type { Result } from "../errors.ts";
import type { CompleteResponse } from "../protocol/types.ts";
import type { Lifetime } from "./close.ts";
import type { Endpoints } from "./endpoints.ts";
import type { Leftovers } from "./lifecycle.ts";
import type { Pool } from "./pool.ts";
import type { Records } from "./records.ts";
import type { Sources } from "./sources.ts";
import type { PutObject } from "./transport.ts";
import type { Upload } from "./upload.ts";

export interface UploadContext {
  endpoints: Endpoints;
  /**
   * Completes the file of `upload` on the server: its own /complete, or its place in a /complete-batch when the client
   * batches (confirm.ts). Never takes the caller's signal: a cancel must not cut off a completion the server may
   * finish.
   */
  confirm: ((upload: Upload) => Promise<Result<CompleteResponse<unknown>>>) & { drain?(route: string): void };
  put: PutObject;
  /** The client's connection slots: every bucket PUT holds one (spec §4.4). */
  pool: Pool;
  /** Which waiting PUTs the pool grants first: the earlier file's, or the smaller file's (spec §4.4). */
  order: "added" | "smallest-first";
  /** The next file's rank in the pool, counting from 1 across the client's uploads (ruling M3-U9). */
  nextRank(): number;
  /** The failed files' tickets that pagehide frees (ruling M3-U33). */
  leftovers: Leftovers;
  /**
   * A failed file keeps its ticket and parts for retry(): start() jobs; upload() has no handle to retry with
   * (M3-U29).
   */
  keepFailed: boolean;
  /** The browser's store of unfinished uploads (resume spec §3.1); a no-op one with persistence off. */
  records: Records;
  /** Whether a single PUT is kept there too (M14-C14). */
  includeSingle: boolean;
  /** The app's store of the kept uploads' files (M14-C13); a no-op one without. */
  sources: Sources;
  /** Keeps one signed-in user's records apart from another's (ruling M3-U79). */
  namespace: string;
  /**
   * One claim per holder of an upload: a ticket, from its arrival to its unlock, and a resume, from resume() to its
   * refusal or its upload's unlock. resumable() leaves out every upload with a claim (M4-F22).
   */
  claims: Set<{ id: string }>;
  /** Whether multi-file cancels batch through `/abort-batch` (enabled automatically with `batchComplete`). */
  readonly batchAbort: boolean;
  /** Whether close() ran and the jobs it would stop (M8-L1): one object for every copy of the context. */
  readonly lifetime: Lifetime;
}

/**
 * Claims upload `id` until the returned function is called; again, it does nothing. Each holder releases only its own
 * claim, so two holders of one upload, such as two resumes in flight, never release each other's (M4-F22).
 */
export function claim({ claims }: UploadContext, id: string): () => void {
  const made = { id };
  claims.add(made);
  return () => claims.delete(made);
}
