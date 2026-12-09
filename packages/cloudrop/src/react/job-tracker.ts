// The jobs every hook of one factory started, for useResumable (M4-B3, M4-B12): the client's resumable() leaves out the
// uploads this page holds (M4-F22), so the list is read again whenever that may have changed.

import type { UploadJob } from "../client.ts";

export interface JobTracker {
  /** Follows a job that start() or resume() just returned. */
  track(job: UploadJob<unknown>): void;
  /**
   * Calls `listener` when a tracked job starts, when one of its files ends or starts again, and when it settles;
   * returns the unsubscribe.
   */
  onChange(listener: () => void): () => void;
  /** Tells listeners (except `skip`, if given) that the list may have changed: a discard() or forget() through one hook. */
  changed(skip?: () => void): void;
}

/** done + failed + aborted + skipped: it changes when a file ends, and when retry() sends a failed one again. */
const endedOf = (job: UploadJob<unknown>) => {
  const { done, failed, aborted, skipped } = job.getSnapshot().totals;
  return { ended: done + failed + aborted + skipped, failed };
};

export function createJobTracker(): JobTracker {
  const listeners = new Set<() => void>();
  // In a microtask: a file cancelled while its /complete is in doubt settles, which publishes, and only then does the
  // client delete its record and release its claim (end() and letGo in client/file-run.ts and persist.ts). A read
  // started inside the publish would be queued before that removal and list the deleted record. One microtask per
  // burst: cancelling a job ends all its files at once, and each would cost a read of IndexedDB. A job whose every file
  // has settled but whose `done` has not yet calls jobChanged() again when it does, so the burst's read waits for that.
  let queued = false;
  const finishing = new Set<UploadJob<unknown>>();
  const jobChanged = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (finishing.size === 0) for (const listener of listeners) listener();
    });
  };
  const changed = (skip?: () => void) => {
    queueMicrotask(() => {
      for (const listener of listeners) if (listener !== skip) listener();
    });
  };
  return {
    track(job) {
      let prev = endedOf(job);
      let settled = false;
      const stop = job.subscribe(() => {
        const now = endedOf(job);
        // Track failed separately too: `failed -> aborted` (e.g. close() or file.abort()) keeps `ended` equal while
        // unlocking a kept upload for resumable().
        if (now.ended === prev.ended && now.failed === prev.failed) return;
        prev = now;
        const { count } = job.getSnapshot().totals;
        // Done, aborted and skipped files are final and keep no ticket: the job changes nothing more.
        if (now.ended === count && now.failed === 0) stop();
        if (now.ended === count && !settled) finishing.add(job);
        jobChanged();
      });
      // A resume cancelled while its checks run ends at once, and lets the upload go only when they end, before it
      // settles.
      void job.done.then(() => {
        settled = true;
        finishing.delete(job);
        jobChanged();
      });
      jobChanged();
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    changed,
  };
}
