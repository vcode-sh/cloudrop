// Many file completions, one refresh (M14-C16): a page that refetches its list whenever a file ends would refetch 50
// times a second during a bulk upload. Not imported by createCloudropClient: an app that does not use it does not ship
// it.

export interface InvalidationCoalescer<TKey = string> {
  /**
   * Asks for a run that covers `keys`, such as the names of the queries to refetch. The first call starts the wait of
   * `delayMs`; calls during it add their keys and start no other wait.
   */
  schedule(...keys: TKey[]): void;
  /** Runs now what was asked for, when anything was: at the end of an upload, or before the page reads its data. */
  flush(): Promise<void>;
  /** Drops what was asked for and has not run: when the component unmounts. */
  cancel(): void;
}

/**
 * Collapses bursts of `schedule()` calls into at most one `run` per `delayMs` (default 5000), with every key asked for
 * since the last run, each once, in the order first asked. A `run` that returns a promise is waited for: the next one
 * never starts before it settled. `delayMs: 0` runs at once.
 */
export function createInvalidationCoalescer<TKey = string>({
  delayMs = 5000,
  run,
}: {
  delayMs?: number;
  run: (keys: TKey[]) => void | Promise<void>;
}): InvalidationCoalescer<TKey> {
  let pending = new Set<TKey>();
  let asked = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | null = null;

  const wait = () => {
    // A run in flight starts the next wait itself, once it settled.
    if (timer !== undefined || running) return;
    timer = setTimeout(() => {
      // Nobody awaits a run the timer started: its failure is the page's to see, as an uncaught error.
      flush().catch((error) =>
        setTimeout(() => {
          throw error;
        }),
      );
    }, delayMs);
  };

  async function flush(): Promise<void> {
    if (running) return running;
    clearTimeout(timer);
    timer = undefined;
    if (!asked) return;
    const keys = [...pending];
    pending = new Set();
    asked = false;
    running = (async () => {
      try {
        await run(keys);
      } finally {
        running = null;
        if (asked) wait();
      }
    })();
    return running;
  }

  return {
    schedule(...keys) {
      for (const key of keys) pending.add(key);
      asked = true;
      if (delayMs <= 0) void flush();
      else wait();
    },
    flush,
    cancel() {
      clearTimeout(timer);
      timer = undefined;
      pending = new Set();
      asked = false;
    },
  };
}
