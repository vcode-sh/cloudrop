// What the bucket does to a PUT, through the chaos proxy that scripts/test-browser.sh puts between the example and
// RustFS (chaos design §4 rows 1, 4, 9 and preflight CORS refusal): a mid-body reset, a busy bucket with exposed
// Retry-After, a CORS-opaque 403, and a refused preflight. The oracles: what reached the bucket (the proxy's log), the
// requests the lab's table shows, and the object read back through the example's own storage.
import type { Page } from "@playwright/test";
import { R2_EXPIRED, R2_THROTTLED } from "../../../packages/cloudrop/src/testing/chaos-bodies.ts";
import { bucketPuts, type Chaos, type ChaosEntry, type ChaosRule, expect, test } from "./chaos-control";
import {
  chooseOnDisk,
  expectStoredAsResult,
  onDiskFile,
  requestRows,
  sampleProgress,
  signIn,
  throttleUploads,
} from "./lab-page";

const MIB = 1024 * 1024;
const PART_ONE = { kind: "presigned", operation: "UploadPart", part: 1 } as const;
const PART_TWO = { kind: "presigned", operation: "UploadPart", part: 2 } as const;

// Chromium itself sends a PUT again when a connection it reused is reset before any answer byte, on a new connection
// unless another idle one is open, and the page hears nothing (measured 2026-11-17: one reset reached the proxy, the
// page saw one PUT). A PUT reuses its preflight's connection, so a reset rule faults the first two arrivals: whichever
// connection Chromium used, the client sees exactly one network error. Firefox does the same; WebKit sends nothing
// again, so its client sees both resets (the 412 row).
const firstTwo = (match: ChaosRule["match"], fault: ChaosRule["fault"]): ChaosRule[] => [
  { match, fault },
  { match: { ...match, nth: 2 }, fault },
];

async function upload(page: Page, path: string): Promise<void> {
  await chooseOnDisk(page, path);
  await page.getByRole("button", { name: "Upload", exact: true }).click();
}

/** The presigned PUTs that reached the bucket, sorted: parts sent at once arrive in any order. */
const sortedPuts = (log: readonly ChaosEntry[]) => bucketPuts(log).toSorted();

/** Milliseconds from the end of part 1's refused attempt to the start of the one after it, as the bucket saw them. */
async function partOneGap(chaos: Chaos): Promise<number> {
  const [refused, retried, ...more] = (await chaos.log()).filter((entry) => entry.label === "PUT part 1");
  expect(more).toEqual([]);
  return (retried?.startMs ?? 0) - (refused?.endMs ?? 0);
}

/**
 * The client's jitter at 99 % of its ceiling, 495 ms before a second attempt, so a wait shows in the gap between two
 * attempts. In cloudrop's client only the backoff reads Math.random.
 */
const JITTER_MS = 495;
const jitterAtItsCeiling = (page: Page) =>
  page.addInitScript(() => {
    Math.random = () => 0.99;
  });

// @cdp: it throttles through Chrome's DevTools Protocol, so only the Chromium project runs it (playwright.config.ts).
test(
  "a part reset mid-body is renewed and sent again, and the bar never goes back",
  { tag: "@cdp" },
  async ({ page, chaos }, testInfo) => {
    const file = await onDiskFile(testInfo, 20);
    await chaos.set(firstTwo(PART_TWO, { kind: "reset", afterBytes: MIB }));
    await signIn(page);
    // 4 MiB/s inside Chromium, so the bar is sampled while the parts send, and parts 1 and 3 hold their connections
    // while part 2 is reset: no idle one is left for Chromium to send it again on.
    await throttleUploads(page, 4 * MIB);
    await upload(page, file.path);
    const stopSampling = sampleProgress(page, file.name);

    await expect(page.getByRole("status")).toContainText("completed", { timeout: 20_000 });
    const samples = await stopSampling();
    // Part 2's bytes count once, at their best: its resend from zero does not pull the bar back (M3-U11).
    expect(samples).toEqual(samples.toSorted((a, b) => a - b));
    expect(samples.at(-1)).toBe(20 * MIB);
    expect(sortedPuts(await chaos.log())).toEqual([
      ["PUT part 1", 200],
      ["PUT part 2", 200],
      ["PUT part 2", "reset"],
      ["PUT part 2", "reset"],
      ["PUT part 3", 200],
    ]);
    expect(await requestRows(page)).toEqual([
      ["/upload", "200", ""],
      ["PUT part 1", "200", ""],
      ["PUT part 2", "network error", ""],
      ["PUT part 3", "200", ""],
      ["/sign", "200", "renewal of part 2"],
      ["PUT part 2", "200", "retry"],
      ["/complete", "200", ""],
    ]);
    await expectStoredAsResult(page, file.path);
    expect(await chaos.uploadsLeft()).toEqual([]);
  },
);

// A 429 with Retry-After: 2 exposed through CORS: the client waits at least 2 s without a renewal (M3-U25, M3-K8).
test("a busy bucket's 429 is retried without a renewal, Retry-After exposed", async ({ page, chaos }, testInfo) => {
  const file = await onDiskFile(testInfo, 20);
  const busy = { status: 429, body: R2_THROTTLED, headers: { "retry-after": "2" }, exposeRetryAfter: true };
  await chaos.set([{ match: PART_ONE, fault: { kind: "answer", ...busy } }]);
  await signIn(page);
  await upload(page, file.path);

  await expect(page.getByRole("status")).toContainText("completed", { timeout: 20_000 });
  expect(bucketPuts(await chaos.log()).filter(([label]) => label === "PUT part 1")).toEqual([
    ["PUT part 1", 429],
    ["PUT part 1", 200],
  ]);
  expect(await partOneGap(chaos)).toBeGreaterThanOrEqual(2000);
  expect(await requestRows(page)).toEqual([
    ["/upload", "200", ""],
    ["PUT part 1", "429", ""],
    ["PUT part 2", "200", ""],
    ["PUT part 3", "200", ""],
    ["PUT part 1", "200", "retry"],
    ["/complete", "200", ""],
  ]);
  await expectStoredAsResult(page, file.path);
  expect(await chaos.uploadsLeft()).toEqual([]);
});

test("a 403 without CORS headers is opaque to the page: renewed, then sent again", async ({
  page,
  chaos,
}, testInfo) => {
  const file = await onDiskFile(testInfo, 20);
  // As R2 answers an expired URL: no CORS headers (r2-spike-findings.md, "Browser refusals and checksums").
  await chaos.set([{ match: PART_ONE, fault: { kind: "answer", status: 403, body: R2_EXPIRED, cors: false } }]);
  await jitterAtItsCeiling(page);
  await signIn(page);
  await upload(page, file.path);

  await expect(page.getByRole("status")).toContainText("completed", { timeout: 20_000 });
  // The bucket answered 403; the page saw only a network error (S10).
  expect(sortedPuts(await chaos.log())).toEqual([
    ["PUT part 1", 200],
    ["PUT part 1", 403],
    ["PUT part 2", 200],
    ["PUT part 3", 200],
  ]);
  expect(await requestRows(page)).toEqual([
    ["/upload", "200", ""],
    ["PUT part 1", "network error", ""],
    ["PUT part 2", "200", ""],
    ["PUT part 3", "200", ""],
    ["/sign", "200", "renewal of part 1"],
    ["PUT part 1", "200", "retry"],
    ["/complete", "200", ""],
  ]);
  // An opaque failure waits its backoff as well as renewing (S10).
  expect(await partOneGap(chaos)).toBeGreaterThanOrEqual(JITTER_MS);
  await expectStoredAsResult(page, file.path);
  expect(await chaos.uploadsLeft()).toEqual([]);
});

// A bucket whose CORS rule misses the page: the preflight fails, so no byte of the body leaves (spec 1.0 §2d, M12-E7).
// The rule decides only after the whole budget, since Firefox reports a fast failed body the same way (M12-R60).
test("a preflight the bucket refuses fails the file with BUCKET_BLOCKED after six attempts; Retry keeps it", async ({
  page,
  chaos,
}, testInfo) => {
  // Six attempts wait up to 0.5 + 1 + 2 + 4 + 8 s between them (M3-S9) before the file fails.
  test.setTimeout(60_000);
  const file = await onDiskFile(testInfo, 1);
  // Every preflight, as a rule that misses the origin refuses them all; the renewed URL needs its own.
  const preflight = { operation: "Options", nth: "every" } as const;
  await chaos.set([{ match: preflight, fault: { kind: "answer", status: 403, cors: false } }]);
  await signIn(page);
  await upload(page, file.path);

  await expect(page.getByRole("status")).toContainText("failed with BUCKET_BLOCKED", { timeout: 30_000 });
  const log = await chaos.log();
  // A refused preflight is not cached, so each attempt sends its own.
  expect({ puts: bucketPuts(log), preflights: log.filter((entry) => entry.kind === "preflight").length }).toEqual({
    puts: [],
    preflights: 6,
  });
  const failed = await requestRows(page);
  expect(failed).toEqual([
    ["/upload", "200", ""],
    ["PUT single", "network error", ""],
    ["/sign", "200", "renewal"],
    ...Array(5).fill(["PUT single", "network error", "retry"]),
  ]);
  await expect(page.getByRole("figure", { name: "Result" })).toContainText('"retryable": true');
  await chaos.set([]);

  await page.getByRole("button", { name: `Retry ${file.name}`, exact: true }).click();

  await expect(page.getByRole("status")).toContainText("completed after Retry");
  // The same ticket: no /abort and no new /upload (M12-E7, KEEPS_TICKET).
  expect((await requestRows(page)).slice(failed.length)).toEqual([
    ["PUT single", "200", "retry"],
    ["/complete", "200", ""],
  ]);
  await expectStoredAsResult(page, file.path);
});
