// One file of a job and where it stands (spec §2.1): its status, bytes and speed, how it settles, and its pause and
// resume (spec §4.5). file-run.ts runs it from its ticket to its outcome.

import type { CloudropError } from "../errors.ts";
import type { CompleteResponse } from "../protocol/types.ts";
import type { Arguments } from "./arguments.ts";
import { createMeter, createProgress, type Meter, type Progress } from "./progress.ts";
import type { FileOutcome, FileSkip, FileStatus } from "./types.ts";
import type { Upload } from "./upload.ts";
import type { FileInput } from "./upload-options.ts";

/** One file of a job and where it stands. */
export interface Entry {
  readonly id: string;
  /** The file to send: the one passed, the one prepareFile put in its place, or the one a resume read back. */
  file: File;
  /** The file's own metadata, sent with it to /upload (M14-C3). */
  metadata: unknown;
  /** The file's place in the pool's queue (ruling M3-U9). */
  readonly rank: number;
  /** The arguments of its job: the route and the metadata, which a resume sets from the record. */
  readonly args: Arguments;
  /** The files of its job, this one included, in the order passed. */
  readonly peers: readonly Entry[];
  status: FileStatus;
  result: CompleteResponse<unknown> | null;
  error: CloudropError | null;
  /** Why the steps before /upload left the file out; null unless it is skipped. */
  skip: FileSkip | null;
  /** prepareFile passed for this file: a retry never runs it again, on what it answered (M14-C4). */
  prepared: boolean;
  /**
   * The steps before /upload passed for this file, or its job has none: until then it is `preparing`, and a retry of
   * one that failed in them runs again those it did not pass (M14-C4).
   */
  ready: boolean;
  /** The bytes sent so far; a new ticket starts a new count (ruling M3-U36). */
  progress: Progress;
  /** How fast they are sent. */
  readonly meter: Meter;
  /** Fires on abort() of the running file or the job, and when the job's signal fires. */
  readonly cancel: AbortController;
  /** The current sending pass: pause() aborts it, and so does a cancel. */
  pass: AbortController | null;
  /** Ends the wait of a paused file: resume() and a cancel call it. */
  wake: (() => void) | null;
  /**
   * Paused by the page going offline, so going online resumes it; the caller's pause() or resume() clears it
   * (M3-U28).
   */
  networkPaused: boolean;
  /** The part numbers the bucket stored (1 for a single PUT): a new pass sends only the others. */
  readonly landed: Set<number>;
  /** The current ticket's upload, which a retry with the same ticket continues; null without a ticket. */
  upload: Upload | null;
  /**
   * The /upload ask that ended without a ticket for this file, shared by that ask's files: its key, until the next ask
   * of one of them takes it (launch.ts, M11-R92). Null once an ask answered the file.
   */
  lostAsk: { key: string | null } | null;
  /** How the file first settled, which `done` reports whatever a retry does later (M3-U35). */
  firstOutcome: FileOutcome<unknown> | null;
  /** The file's current run, from its /upload or retry until it settles. */
  run: Promise<void>;
  /** Tells the job something changed; `urgent` for a status change. */
  changed(urgent: boolean): void;
}

/** One file of the job of `args`, which lists it in `peers`. */
export function createEntry(
  { file, metadata }: FileInput,
  rank: number,
  args: Arguments,
  peers: readonly Entry[],
  changed: (urgent: boolean) => void,
): Entry {
  // Without steps before /upload a file is ready for it at once.
  const ready = !(args.pipeline?.prepareFile || args.pipeline?.beforeStart);
  const entry: Entry = {
    id: String(rank),
    file,
    metadata,
    rank,
    args,
    peers,
    status: ready ? "queued" : "preparing",
    result: null,
    error: null,
    skip: null,
    prepared: false,
    ready,
    progress: createProgress(),
    meter: createMeter(),
    cancel: new AbortController(),
    pass: null,
    wake: null,
    networkPaused: false,
    landed: new Set(),
    upload: null,
    lostAsk: null,
    firstOutcome: null,
    run: Promise.resolve(),
    changed,
  };
  // The pass's signal is the only one its requests hear (/complete excepted), so a cancel aborts the pass too, and wakes
  // a paused file to end it. One listener per file, whatever its runs, does what AbortSignal.any would, without raising
  // the browser floor to Safari 17.4.
  entry.cancel.signal.addEventListener("abort", () => {
    entry.pass?.abort();
    entry.wake?.();
  });
  return entry;
}

export function outcomeOf({ id, file, status, result, error, skip }: Entry): FileOutcome<unknown> {
  const { name } = file;
  if (status === "done" && result) return { id, name, status, result };
  // Every settled entry without a result holds its error: settle() sets both.
  const failure = error as CloudropError;
  if (status === "skipped" && skip) return { id, name, status, error: failure, skip };
  return { id, name, status: status === "aborted" ? "aborted" : "failed", error: failure };
}

/** The file's status is final for now: the first time, its outcome is the one `done` reports. */
export function settled(entry: Entry): void {
  entry.firstOutcome ??= outcomeOf(entry);
  entry.changed(true);
}

/** Ends `entry` without success. `error` is final: callers set `file` on it when it is the file's own. */
export function settle(entry: Entry, status: "failed" | "aborted" | "skipped", error: CloudropError): void {
  entry.error = error;
  entry.status = status;
  settled(entry);
}

/** The file moves to `status` and the job hears of it at once. Sending starts the speed from 0. */
export function moveTo(entry: Entry, status: "uploading" | "completing"): void {
  if (status === "uploading") entry.meter.restart(Date.now());
  entry.status = status;
  entry.changed(true);
}

/** Whether the file's status is final for now: only a retry() of a failed file changes it. */
export const isSettled = ({ status }: Entry): boolean =>
  status === "done" || status === "failed" || status === "aborted" || status === "skipped";

/** Holds a paused `entry` until resume() or a cancel wakes it; a file that is not paused goes on at once. */
export async function held(entry: Entry): Promise<void> {
  while (entry.status === "paused" && !entry.cancel.signal.aborted) {
    // Waking it again later does nothing.
    await new Promise<void>((resolve) => {
      entry.wake = resolve;
    });
  }
}

/**
 * Stops a queued or uploading file's PUTs; a completing or settled file ignores it (ruling M3-U4). A preparing file
 * pauses too: its steps before /upload go on, and it sends nothing until resumed (M14-C4). `byNetwork` marks a pause
 * by the page going offline; the caller's pause of a file already paused makes the pause the caller's (M3-U28).
 */
export function pauseFile(entry: Entry, byNetwork = false): void {
  if (entry.status === "paused" && !byNetwork) entry.networkPaused = false;
  if (entry.status !== "queued" && entry.status !== "uploading" && entry.status !== "preparing") return;
  entry.networkPaused = byNetwork;
  entry.status = "paused";
  entry.changed(true);
  entry.pass?.abort();
}

/** Queues a paused file's parts that have not landed again; one paused before its /upload goes on preparing. */
export function resumeFile(entry: Entry): void {
  if (entry.status !== "paused") return;
  entry.networkPaused = false;
  entry.status = entry.ready ? "queued" : "preparing";
  entry.changed(true);
  entry.wake?.();
}
