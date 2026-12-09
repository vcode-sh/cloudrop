// At most `limit` of the calls given to one gate run at once; the others start in the order they came, each when a
// running one ends. For the steps before /upload: prepareFile calls, and chunks (M14-C4, M14-C5).

export type Gate = <T>(run: () => Promise<T>) => Promise<T>;

export function createGate(limit: number): Gate {
  let free = limit;
  const waiting: (() => void)[] = [];
  return async (run) => {
    if (free > 0) free--;
    else await new Promise<void>((go) => waiting.push(go));
    try {
      return await run();
    } finally {
      // The slot goes straight to the next in line: counted free in between, a later call could take it first.
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}
