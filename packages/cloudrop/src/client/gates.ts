// Concurrency and backpressure gates for the pre-upload pipeline (prepare.ts).

import { onAbort } from "./post.ts";

export type Gate = <T>(run: () => Promise<T>) => Promise<T>;

/** At most `limit` calls run at once; the others start in FIFO order as each finishes. */
export function createGate(limit: number): Gate {
  let free = limit;
  const waiting: (() => void)[] = [];
  return async (run) => {
    if (free > 0) free--;
    else await new Promise<void>((go) => waiting.push(go));
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}

export interface ChunkWindow {
  /** Acquires `count` permits, returning a release function, or null if aborted or stopped while waiting. */
  take(count: number, stop: () => boolean): Promise<((released: number) => void) | null>;
  wake(): void;
  close(): void;
}

/** Bounds open files across chunks to `capacity`, waking waiting chunks on release, abort, or job-level halt. */
export function createWindow(capacity: number, signal: AbortSignal): ChunkWindow {
  let open = 0;
  const waiting: (() => void)[] = [];
  const wake = () => {
    for (const go of waiting.splice(0)) go();
  };
  const close = onAbort(signal, wake);
  return {
    async take(count, stop) {
      while (open + count > capacity && !signal.aborted && !stop()) {
        await new Promise<void>((go) => waiting.push(go));
      }
      if (signal.aborted || stop()) return null;
      open += count;
      let held = count;
      return (released) => {
        const drop = Math.min(released, held);
        if (drop <= 0) return;
        held -= drop;
        open -= drop;
        wake();
      };
    },
    wake,
    close,
  };
}
