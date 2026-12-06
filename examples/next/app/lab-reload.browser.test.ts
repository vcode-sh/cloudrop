// Cross-tab Web Locks contention on resume, in a real browser against a real S3 API, run by scripts/test-browser.sh
// (RustFS) or scripts/test-browser-live.ts (R2). One connection and a delay keep the first tab uploading while a second
// tab in the same browser context attempts to resume the same upload.
import { expect, test } from "@playwright/test";
import {
  chooseOnDisk,
  fileRows,
  onDiskFile,
  partOneStored,
  requestRows,
  resumeWith,
  signIn,
  unfinishedRows,
} from "./lab-page";

const TWENTY_MIB = 20_971_520;

test("a resume in a second page is refused while the first page still sends the upload", async ({
  page,
  context,
}, testInfo) => {
  const file = await onDiskFile(testInfo, 20);
  await signIn(page);
  await page.getByLabel("Connections", { exact: true }).selectOption("1");
  // Part 2 waits a second before it is sent, far longer than a look at the table every 100 ms.
  await page.getByLabel(/Delay every bucket PUT by/).fill("1000");
  await chooseOnDisk(page, file.path);
  await page.getByRole("button", { name: "Upload", exact: true }).click();
  await partOneStored(page);
  // Part 2 already waits its second; part 3 waits five, so the first page still sends while the second one resumes.
  await page.getByLabel(/Delay every bucket PUT by/).fill("5000");

  // A second page of the same browser context shares its storage, its locks and the sign-in cookie.
  const second = await context.newPage();
  await second.goto("/lab");
  await expect.poll(() => unfinishedRows(second)).toEqual([[file.name, String(TWENTY_MIB)]]);
  await resumeWith(second, file.name, file.path);

  await expect(second.getByRole("status")).toHaveText(
    "This upload is being sent in this browser, in this tab or another. Finish or cancel it there, then try again.",
  );
  expect(await requestRows(second)).toEqual([]);
  await expect(page.getByRole("status")).toContainText("completed", { timeout: 20_000 });
  expect(await fileRows(page)).toEqual([[file.name, "done"]]);
});
