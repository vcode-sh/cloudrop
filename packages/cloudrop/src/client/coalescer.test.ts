// Contract: M14-C16 through createInvalidationCoalescer: any number of schedule() calls within one wait make one run,
// with every key asked for, each once, in the order first asked; flush() runs now and cancel() drops what was asked;
// a run is never started while another is in flight.
// Oracle: the calls `run` received, written out.

import { describe, expect, it, vi } from "vitest";
import { createInvalidationCoalescer } from "../client.ts";

describe("createInvalidationCoalescer", () => {
  it("runs once for a burst, with each key once, after the wait", async () => {
    const runs: string[][] = [];
    const coalescer = createInvalidationCoalescer({ delayMs: 1, run: (keys) => void runs.push(keys) });
    for (let file = 0; file < 50; file++) coalescer.schedule("photos");
    coalescer.schedule("quota", "photos");
    const atOnce = runs.length;
    await vi.waitFor(() => expect(runs.length).toBeGreaterThan(0), { interval: 1 });

    expect({ atOnce, runs }).toEqual({ atOnce: 0, runs: [["photos", "quota"]] });
  });

  it("runs now on flush(), and nothing when nothing was asked for or it was cancelled", async () => {
    const runs: string[][] = [];
    const coalescer = createInvalidationCoalescer({ delayMs: 600_000, run: (keys) => void runs.push(keys) });
    await coalescer.flush();
    coalescer.schedule("photos");
    await coalescer.flush();
    coalescer.schedule("quota");
    coalescer.cancel();
    await coalescer.flush();

    expect(runs).toEqual([["photos"]]);
  });

  it("starts no run while one is in flight: what was asked meanwhile waits for the next", async () => {
    const runs: string[][] = [];
    const first = Promise.withResolvers<void>();
    const coalescer = createInvalidationCoalescer({
      delayMs: 600_000,
      run: (keys) => {
        runs.push(keys);
        return runs.length === 1 ? first.promise : undefined;
      },
    });
    coalescer.schedule("photos");
    const running = coalescer.flush();
    coalescer.schedule("quota");
    const drained = coalescer.flush();
    const meanwhile = [...runs];
    first.resolve();
    await running;
    await drained;

    expect({ meanwhile, runs }).toEqual({ meanwhile: [["photos"]], runs: [["photos"], ["quota"]] });
  });
});
