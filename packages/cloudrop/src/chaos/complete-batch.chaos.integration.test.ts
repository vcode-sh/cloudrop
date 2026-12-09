// Chaos rows for batched completion without a store (M14-S6, M14-C8): the client's `batchComplete` confirms the files
// of a job through /complete-batch, on RustFS behind the proxy. One call completes single PUTs and a multipart upload
// together; a part the bucket never got is named for its file alone inside the batch's 200, and the client repairs
// that file while the batch's other file stays done. The rows with a store are in store.chaos.integration.test.ts.
// Run with `bun run test:chaos`.
import { expect, test } from "vitest";
import { chaosFile, MULTIPART_FILE_SIZE, SINGLE_FILE_SIZE, useChaosFixture } from "../testing/chaos-fixture.ts";

const chaos = useChaosFixture();

/** The key each file of a finished job was stored under, in the order the files were passed; "" for one not done. */
const keysOf = (files: readonly { status: string; result?: { file: { key: string } } }[] = []) =>
  files.map((file) => file.result?.file.key ?? "");

test("one /complete-batch completes two single PUTs and a multipart upload, each stored whole", async () => {
  const files = [chaosFile(SINGLE_FILE_SIZE, 1), chaosFile(MULTIPART_FILE_SIZE, 2), chaosFile(SINGLE_FILE_SIZE, 3)];

  const { data, error } = await chaos.client({ batchComplete: { flushDelayMs: 60_000 } }).start("photos", files).done;

  expect(error).toBeNull();
  expect(data?.files.map(({ status }) => status)).toEqual(["done", "done", "done"]);
  const keys = keysOf(data?.files);
  for (const [index, file] of files.entries()) await chaos.expectStored(keys[index] ?? "", file);
  await chaos.expectNoUploadsLeft();
  // The job drained, so its three files went in one call, not after the buffer's delay and not one by one.
  expect(chaos.appRequests()).toEqual(["POST /upload 200", "POST /complete-batch 200"]);
  // What the server asked the bucket for the batch: a HEAD per single PUT, and the multipart upload's completion.
  expect(
    chaos
      .bucketRequests()
      .filter((request) => !request.startsWith("PUT "))
      .toSorted(),
  ).toEqual([
    "CompleteMultipartUpload 200",
    "CreateMultipartUpload 200",
    "HeadObject 200",
    "HeadObject 200",
    "ListParts 200",
  ]);
});

test("a part the bucket never got is PARTS_MISSING for its file alone in the batch: the client sends it again and that file completes", async () => {
  // The proxy answers part 2 itself, so the client counts it as stored and RustFS never sees it.
  chaos.proxy.set([{ match: { operation: "UploadPart", part: 2 }, fault: { kind: "answer", status: 200 } }]);
  const single = chaosFile(SINGLE_FILE_SIZE, 1);
  const multipart = chaosFile(MULTIPART_FILE_SIZE, 2);

  const { data, error } = await chaos
    .client({ batchComplete: { flushDelayMs: 60_000 } })
    .start("photos", [single, multipart]).done;

  expect(error).toBeNull();
  const [singleKey = "", multipartKey = ""] = keysOf(data?.files);
  await chaos.expectStored(singleKey, single);
  await chaos.expectStored(multipartKey, multipart);
  await chaos.expectNoUploadsLeft();
  // The first batch's 200 carries the single PUT's completion and the multipart file's missing part; the second
  // batch is the repaired file alone. Part 2's URL from the ticket is still fresh, so the repair needs no /sign.
  expect(chaos.appRequests()).toEqual(["POST /upload 200", "POST /complete-batch 200", "POST /complete-batch 200"]);
  const requests = chaos.bucketRequests();
  const repair = requests.indexOf("PUT part 2 200", requests.indexOf("ListParts 200"));
  // After the repair the server asks only for the multipart upload: the single PUT is not verified a second time.
  expect(requests.slice(repair)).toEqual(["PUT part 2 200", "ListParts 200", "CompleteMultipartUpload 200"]);
  expect(requests.filter((request) => request.startsWith("HeadObject"))).toEqual(["HeadObject 200"]);
});
