// What cloudrop 1.1 added to the client, through the lab's switches, in a real browser against a real S3 API, run by
// scripts/test-browser.sh (RustFS) or scripts/test-browser-live.ts (R2), on Chromium, Firefox and WebKit: each engine
// has its own IndexedDB, which here must keep a File and hand it back after a reload. `prepareFile` attaches a file's
// own metadata, which the server signs and hands to onComplete; `batchComplete` confirms a job's files in one
// /complete-batch; `resumable()` lists unfinished uploads by their metadata; and `persist.includeSingle` with
// `persist.sources` resumes a single PUT and a multipart upload without the file being picked again.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";
import {
  chooseOnDisk,
  expectStoredAsResult,
  onDiskFile,
  partOneStored,
  requestRows,
  resumeWith,
  signIn,
  summaryValue,
} from "./lab-page";

/**
 * A browser with a profile on disk, as a person's own has. Playwright's default context is a private window, and
 * WebKit's IndexedDB refuses a File or Blob in one ("Error preparing Blob/File data to be stored in object store",
 * measured on WebKit 27.2, 2026-12-09), so a kept file needs the profile; the last row is the private window.
 */
const withProfile = test.extend({
  context: async ({ playwright, browserName, baseURL }, use, testInfo) => {
    const context = await playwright[browserName].launchPersistentContext(testInfo.outputPath("profile"), { baseURL });
    try {
      await use(context);
    } finally {
      await context.close();
    }
  },
  page: async ({ context }, use) => use(context.pages()[0] ?? (await context.newPage())),
});

/** Each request of the run as "kind status", in the order the page shows them. */
const requests = async (page: Page) => (await requestRows(page)).map(([kind, status]) => `${kind} ${status}`);

/** Each unfinished upload as [name, album, whether the page offers to resume it from its kept file]. */
function unfinished(page: Page): Promise<[name: string, album: string, kept: boolean][]> {
  return page
    .getByRole("table", { name: "Unfinished uploads" })
    .locator("tbody tr")
    .evaluateAll((rows) =>
      rows.map((row): [string, string, boolean] => {
        const cells = [...row.querySelectorAll("td")];
        return [cells[0]?.textContent ?? "", cells[4]?.textContent ?? "", cells[5]?.querySelector("button") !== null];
      }),
    );
}

const upload = (page: Page) => page.getByRole("button", { name: "Upload", exact: true }).click();

test("prepareFile's SHA-256 reaches onComplete as each file's own metadata, and one /complete-batch confirms the job's three files", async ({
  page,
}, testInfo) => {
  const files = await Promise.all([1, 2, 3].map((mib) => onDiskFile(testInfo, mib)));
  await signIn(page);
  await page.getByLabel("Hash each file before /upload (prepareFile)").check();
  await page.getByLabel("Confirm files in batches (batchComplete)").check();
  await page.getByLabel("Files to upload").setInputFiles(files.map((file) => file.path));
  await upload(page);

  await expect(page.getByRole("status")).toContainText("completed", { timeout: 20_000 });
  const sent = await requests(page);
  // One confirmation for the three files, and none of their own.
  expect(sent.filter((request) => !request.startsWith("PUT"))).toEqual(["/upload 200", "/complete-batch 200"]);
  expect(sent.filter((request) => request.startsWith("PUT"))).toEqual(Array(3).fill("PUT single 200"));
  // The result is what the route's onComplete answered from the upload token: the hash is Node's own of each file.
  const shown = JSON.parse((await page.getByRole("figure", { name: "Result" }).locator("pre").textContent()) ?? "");
  const answered = (shown.data.files as { name: string; result: { sha256?: string } }[]).map(
    ({ name, result }): [string, string | undefined] => [name, result.sha256],
  );
  const hashed = await Promise.all(
    files.map(async ({ name, path }) => [
      name,
      createHash("sha256")
        .update(await readFile(path))
        .digest("hex"),
    ]),
  );
  expect(answered).toEqual(hashed);
});

withProfile(
  "after a reload, uploads are listed by their album, and a single PUT and a multipart upload resume from their kept files",
  async ({ page }, testInfo) => {
    const small = await onDiskFile(testInfo, 1);
    const large = await onDiskFile(testInfo, 20);
    const keep = () => page.getByLabel(/Keep the files for a resume/).check();
    const album = (name: string) => page.getByLabel("Album", { exact: true }).fill(name);
    const delay = (ms: string) => page.getByLabel(/Delay every bucket PUT by/).fill(ms);
    const resumeKept = (name: string) =>
      page.getByRole("button", { name: `Resume ${name} from the kept file`, exact: true }).click();

    // A single PUT of album "alpha" that waits a minute before it is sent: the reload comes first, so nothing lands.
    await signIn(page);
    await keep();
    await album("alpha");
    await delay("60000");
    await chooseOnDisk(page, small.path);
    await upload(page);
    await expect(summaryValue(page, "Files kept for a resume")).toHaveText("1");
    await page.reload();

    // A multipart upload of album "beta" that has only its part 1 in the bucket when the page reloads.
    await keep();
    await album("beta");
    await page.getByLabel("Connections", { exact: true }).selectOption("1");
    await delay("3000");
    await chooseOnDisk(page, large.path);
    await upload(page);
    await partOneStored(page);
    await expect(summaryValue(page, "Files kept for a resume")).toHaveText("1");
    await page.reload();

    // Newest first, each with the metadata it started with and its file kept.
    await expect
      .poll(() => unfinished(page))
      .toEqual([
        [large.name, "beta", true],
        [small.name, "alpha", true],
      ]);
    await album("alpha");
    await expect.poll(() => unfinished(page)).toEqual([[small.name, "alpha", true]]);
    await album("beta");
    await expect.poll(() => unfinished(page)).toEqual([[large.name, "beta", true]]);
    await album("");
    await expect.poll(() => unfinished(page)).toHaveLength(2);

    // Nothing is picked: the single PUT's probe finds no object, so one /sign gives its URL and the file is sent whole.
    await resumeKept(small.name);
    await expect
      .poll(() => requests(page), { timeout: 20_000 })
      .toEqual(["/complete 409", "/sign 200", "PUT single 200", "/complete 200"]);
    await expect(page.getByRole("status")).toContainText("completed");
    await expectStoredAsResult(page, small.path);

    // The multipart upload's probe names parts 2 and 3; only those are sent, from the kept file.
    await resumeKept(large.name);
    await expect
      .poll(() => requests(page), { timeout: 20_000 })
      .toEqual(["/complete 409", "/sign 200", "PUT part 2 200", "PUT part 3 200", "/complete 200"]);
    await expect(page.getByRole("status")).toContainText("completed");
    await expectStoredAsResult(page, large.path);
    await expect.poll(() => unfinished(page)).toEqual([]);
  },
);

// M14-C13: a source store that fails never fails an upload. Only a real engine shows how its IndexedDB refuses a File:
// a put that never settled would hold every later read of the store, and the list below would never come.
test("in a WebKit private window, whose IndexedDB refuses a File, the upload is recorded without its file and resumes with the file picked again @private-webkit", async ({
  page,
}, testInfo) => {
  const file = await onDiskFile(testInfo, 20);
  await signIn(page);
  await page.getByLabel(/Keep the files for a resume/).check();
  await page.getByLabel("Connections", { exact: true }).selectOption("1");
  await page.getByLabel(/Delay every bucket PUT by/).fill("3000");
  await chooseOnDisk(page, file.path);
  await upload(page);
  await partOneStored(page);
  await page.reload();

  await expect.poll(() => unfinished(page)).toEqual([[file.name, "–", false]]);
  await resumeWith(page, file.name, file.path);
  await expect
    .poll(() => requests(page), { timeout: 20_000 })
    .toEqual(["/complete 409", "/sign 200", "PUT part 2 200", "PUT part 3 200", "/complete 200"]);
  await expect(page.getByRole("status")).toContainText("completed");
  await expectStoredAsResult(page, file.path);
});
