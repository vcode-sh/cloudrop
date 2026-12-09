// A calm time-left estimate over a job's snapshots (M14-C15), for pages that show "about 2 min left": the snapshot's
// own `eta` is the bytes left at the speed of the last 3 seconds, which jumps with every pause between two files. Not
// imported by createCloudropClient: an app that does not use it does not ship it.

import type { FileStatus } from "./types.ts";

// The constants one production uploader of 1,500-photo galleries settled on.
/** No estimate before this long has passed and this share of the bytes was sent: too little to go by. */
const WARMUP_MS = 3500;
const WARMUP_MIN_RATIO = 0.02;
/** Two snapshots closer than this make one speed sample: a shorter one is mostly noise. */
const SAMPLE_MIN_INTERVAL_MS = 350;
/** How much one sample moves the average speed. */
const EWMA_ALPHA = 0.16;
/** The estimate changes at most this often. */
const DISPLAY_REFRESH_MS = 1800;
/** No byte for this long is a stall. */
const STALL_MS = 6000;
/** The estimate rises only when the new one is this many times the shown one, and stays so for UPWARD_SUSTAIN_MS. */
const UPWARD_HYSTERESIS_RATIO = 1.35;
const UPWARD_SUSTAIN_MS = 6000;

/**
 * The estimate once the totals have no byte left: 0 for a job that is through. The totals leave out failed, aborted
 * and skipped files, so they also read 0 of 0 for an empty view, and all sent while a failed file waits for a retry:
 * no byte is on its way there, and that is no estimate, not one of 0 (M14-C15).
 */
const whenSent = (files: readonly { status: FileStatus }[]): 0 | null =>
  !files.some(({ status }) => status === "failed") &&
  files.some(({ status }) => status !== "aborted" && status !== "skipped")
    ? 0
    : null;

/** What a page shows of the time left. */
export interface StableEta {
  /**
   * Seconds left, changing at most every 1.8 s, and upward only after a slowdown that lasted; null while there is too
   * little to go by (the first 3.5 s and 2 % of the bytes) and while no file is being sent; 0 once every byte is sent.
   * Never 0 for a view without files or one in which a failed file is left: nothing is on its way there, so null.
   */
  etaSeconds: number | null;
  /** A file is being sent and no byte has moved for 6 seconds. */
  stalled: boolean;
}

export interface StableEtaEstimator {
  /** Takes the job's latest snapshot, or what `useUpload` returns, and answers the estimate to show now. */
  update(snapshot: { files: readonly { status: FileStatus }[]; totals: { bytes: number; size: number } }): StableEta;
}

/**
 * An estimator for one job, or for one route's uploads in React: call `update` with each snapshot and show what it
 * answers. It keeps the speed's moving average and the estimate last shown, so use a new one for the next job. `now`
 * replaces the clock, in milliseconds, for tests.
 */
export function createStableEtaEstimator({ now = () => Date.now() }: { now?: () => number } = {}): StableEtaEstimator {
  let startedAt: number | null = null;
  // Whether the last snapshot had a file being sent: the time before one is sent is no sample of the speed.
  let sending = false;
  let completed = false;
  let sampleAt = 0;
  let sampleBytes = 0;
  let lastBytes = 0;
  let movedAt = 0;
  let bytesPerSecond = 0;
  let shown: number | null = null;
  let shownAt = 0;
  let slowerSince: number | null = null;

  const reset = () => {
    startedAt = null;
    bytesPerSecond = 0;
    shown = null;
    shownAt = 0;
    slowerSince = null;
    completed = false;
  };

  /** `raw` seconds against the estimate shown: down at the display's pace, up only after a slowdown that lasted. */
  function reconcile(raw: number, at: number): void {
    const show = () => {
      shown = raw;
      shownAt = at;
      slowerSince = null;
    };
    if (shown === null) show();
    else if (at - shownAt < DISPLAY_REFRESH_MS) return;
    else if (raw <= shown) show();
    else if (raw <= shown * UPWARD_HYSTERESIS_RATIO) slowerSince = null;
    else if (slowerSince === null) slowerSince = at;
    else if (at - slowerSince >= UPWARD_SUSTAIN_MS) show();
  }

  /** One speed sample from the bytes since the last one, once enough time has passed. */
  function sample(bytes: number, at: number, stalled: boolean): void {
    const elapsed = at - sampleAt;
    if (elapsed < SAMPLE_MIN_INTERVAL_MS) return;
    const speed = ((bytes - sampleBytes) * 1000) / elapsed;
    // A sample without bytes counts only in a stall: between two files a job sends nothing for a moment.
    if (bytesPerSecond === 0) bytesPerSecond = speed;
    else if (speed > 0 || stalled) bytesPerSecond += EWMA_ALPHA * (speed - bytesPerSecond);
    sampleAt = at;
    sampleBytes = bytes;
  }

  const observe = (bytes: number, at: number, wasSending: boolean): boolean => {
    if (!wasSending) {
      if (completed) reset();
      startedAt ??= at;
      sampleAt = at;
      sampleBytes = bytes;
      lastBytes = bytes;
      movedAt = at;
    }
    // A retry that starts a file over, or a failed file leaving the totals, lowers the bytes: no speed to read.
    sampleBytes = Math.min(sampleBytes, bytes);
    if (bytes > lastBytes) movedAt = at;
    lastBytes = bytes;
    const stalled = at - movedAt >= STALL_MS;
    sample(bytes, at, stalled);
    return stalled;
  };

  return {
    update({ files, totals: { bytes, size } }) {
      const at = now();
      const left = size - bytes;
      const wasSending = sending;
      sending = files.some((file) => file.status === "uploading");
      if (left <= 0) {
        const done = whenSent(files);
        if (done === 0) completed = true;
        return { etaSeconds: done, stalled: false };
      }
      if (!sending) return { etaSeconds: null, stalled: false };
      const stalled = observe(bytes, at, wasSending);
      const warm = at - (startedAt as number) >= WARMUP_MS && bytes / size >= WARMUP_MIN_RATIO;
      if (!warm) return { etaSeconds: null, stalled };
      // In a stall the estimate stays as shown, and takes its time to change once bytes move again.
      if (stalled) shownAt = at;
      else if (bytesPerSecond > 0) reconcile(left / bytesPerSecond, at);
      return { etaSeconds: shown, stalled };
    },
  };
}
