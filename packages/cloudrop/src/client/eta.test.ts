// Contract: M14-C15 through createStableEtaEstimator with an injected clock: no estimate in the first 3.5 s or before
// 2 % of the bytes, then the bytes left over the average speed; the estimate changes at most every 1.8 s, goes down
// freely, and goes up only once the new one has been over 1.35 times the shown one for 6 s; no byte for 6 s is a stall;
// a job that sends nothing (paused, completing) has no estimate and is no stall; and 0 is answered only for a job that
// is through, never for an empty view or one whose remaining files failed.
// Oracle: a job of 100 MB at exactly 1 MB/s, where every sample is 1,000,000 bytes per second and the estimates are
// worked by hand; for a changed speed, how the shown estimate relates to the one shown before the change.

import { describe, expect, it } from "vitest";
import { createStableEtaEstimator } from "../client.ts";

const MB = 1_000_000;

/** A job of `size` bytes fed to an estimator snapshot by snapshot, on a clock the test moves. */
function drive(size = 100 * MB) {
  let now = 0;
  let bytes = 0;
  const estimator = createStableEtaEstimator({ now: () => now });
  const read = (status: "uploading" | "paused" | "completing" = "uploading") =>
    estimator.update({ files: [{ status }], totals: { bytes, size } });
  read();
  return {
    read,
    /** Sends at `bytesPerSecond` for `ms`, a snapshot every 500 ms; answers every estimate shown meanwhile. */
    send(ms: number, bytesPerSecond: number) {
      const shown: (number | null)[] = [];
      for (let passed = 0; passed < ms; passed += 500) {
        now += 500;
        bytes = Math.min(size, bytes + bytesPerSecond / 2);
        shown.push(read().etaSeconds);
      }
      return shown;
    },
    /** Lets `ms` pass without a byte, a snapshot every 500 ms, and answers the last one. */
    wait(ms: number, status: "uploading" | "paused" = "uploading") {
      let last = read(status);
      for (let passed = 0; passed < ms; passed += 500) {
        now += 500;
        last = read(status);
      }
      return last;
    },
  };
}

describe("createStableEtaEstimator", () => {
  it.each([
    { name: "an empty view", files: [], totals: { bytes: 0, size: 0 } },
    // A failed file is left out of the bytes: 0 of 0 when every file failed, all of them when the others are done.
    { name: "a job whose every file failed", files: [{ status: "failed" as const }], totals: { bytes: 0, size: 0 } },
    {
      name: "a job whose last file failed",
      files: [{ status: "done" as const }, { status: "failed" as const }],
      totals: { bytes: 5 * MB, size: 5 * MB },
    },
  ])("answers no estimate, not 0, where no byte is on its way and the job is not through: $name", (snapshot) => {
    const estimator = createStableEtaEstimator({ now: () => 0 });

    expect(estimator.update(snapshot)).toEqual({ etaSeconds: null, stalled: false });
  });

  it("answers nothing for the first 3.5 s, then the bytes left over the speed", () => {
    const job = drive();
    // 1 MB/s: after 3.5 s, 96.5 MB are left.
    expect(job.send(3500, MB)).toEqual([null, null, null, null, null, null, 96.5]);
  });

  it("answers nothing before 2 % of the bytes were sent, however long it takes", () => {
    const job = drive(1000 * MB);
    // 19.5 MB of 1000 after 19.5 s, then 20 MB: 980 MB left at 1 MB/s.
    expect(job.send(20_000, MB).slice(-2)).toEqual([null, 980]);
  });

  it("changes the estimate at most every 1.8 s", () => {
    const job = drive();
    job.send(3500, MB);
    // Shown 96.5 at 3.5 s: the next change is the first snapshot 1.8 s later, at 5.5 s, with 94.5 MB left.
    expect(job.send(2500, MB)).toEqual([96.5, 96.5, 96.5, 94.5, 94.5]);
  });

  it("does not raise the estimate for a slowdown of 23 %, which raises the raw one by 30 %", () => {
    const job = drive();
    const [before] = job.send(10_000, MB).slice(-1);
    const during = job.send(30_000, 0.77 * MB);

    expect({ before, raised: during.filter((eta) => (eta ?? 0) > (before ?? 0)) }).toEqual({
      before: 90.5,
      raised: [],
    });
  });

  it("raises the estimate once a slowdown to a tenth of the speed has lasted, and not in its first 6 s", () => {
    const job = drive();
    const [before] = job.send(10_000, MB).slice(-1);
    const first = job.send(6000, 0.1 * MB);
    const [after] = job.send(20_000, 0.1 * MB).slice(-1);

    expect({
      before,
      raisedEarly: first.filter((eta) => (eta ?? 0) > (before ?? 0)),
      // 87 MB are left at 0.1 MB/s: 870 s once the average has followed, nearly ten times the estimate before.
      raisedTo: Math.round((after ?? 0) / 100),
    }).toEqual({ before: 90.5, raisedEarly: [], raisedTo: 9 });
  });

  it("reports a stall after 6 s without a byte while a file is sent, and keeps the estimate", () => {
    const job = drive();
    job.send(10_000, MB);
    const early = job.wait(5500);
    const late = job.wait(500);

    // 10 MB were sent: 90 MB are left at 1 MB/s, shown from the first change after the bytes stopped.
    expect({ early, late }).toEqual({
      early: { etaSeconds: 90, stalled: false },
      late: { etaSeconds: 90, stalled: true },
    });
  });

  it("answers no estimate and no stall while no file is sent, and 0 once every byte is", () => {
    const job = drive(10 * MB);
    job.send(5000, MB);
    const paused = job.wait(10_000, "paused");
    job.send(5000, MB);

    expect({ paused, completing: job.read("completing") }).toEqual({
      paused: { etaSeconds: null, stalled: false },
      completing: { etaSeconds: 0, stalled: false },
    });
  });

  it("resets its estimate when reused for a new upload after the previous one finished", () => {
    let at = 0;
    const eta = createStableEtaEstimator({ now: () => at });
    // Upload 1: finishes after 10 s at 1 MB/s.
    for (let step = 1; step <= 10; step++) {
      at = step * 1000;
      eta.update({ files: [{ status: "uploading" }], totals: { bytes: step * MB, size: 10 * MB } });
    }
    expect(eta.update({ files: [{ status: "done" }], totals: { bytes: 10 * MB, size: 10 * MB } })).toEqual({
      etaSeconds: 0,
      stalled: false,
    });
    // Upload 2 starts at t = 20 s: must warm up again instead of flashing upload 1's stale ETA.
    at = 20_000;
    const first = eta.update({ files: [{ status: "uploading" }], totals: { bytes: 1000, size: 50 * MB } });
    expect(first).toEqual({ etaSeconds: null, stalled: false });
  });
});
