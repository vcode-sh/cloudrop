import { R2_RULES } from "../rules.ts";
import { createFakeR2 } from "../testing/fake-r2.ts";
import { describeStorageContract, randomPrefix } from "../testing/storage-contract.ts";
import { r2 } from "./presets.ts";
import { createS3DriverWithWrites } from "./s3-driver.ts";

const credentials = { accessKeyId: "fake-access-key", secretAccessKey: "fake-secret-key" };
const accountId = "0123456789abcdef0123456789abcdef";
const bucket = "contract";

describeStorageContract("in-process fake R2", async (onCleanup) => {
  // Configured, so the bucket answers as for credentials that may read and change its settings.
  const fake = createFakeR2({ bucket, credentials, bucketConfig: {} });
  // Runs after the suite has removed its objects and aborted its uploads, so it proves the suite leaves none behind.
  onCleanup(async () => {
    if (fake.pendingUploads() > 0) throw new Error(`The suite left ${fake.pendingUploads()} multipart uploads open.`);
  });
  return {
    // The public preset, as the live R2 lane uses it.
    driver: r2({ bucket, accountId, ...credentials, fetch: fake.fetch }),
    driverWith: ({ secondsAgo = 0, maxSinglePutSize = R2_RULES.maxSinglePutSize, fetch = fake.fetch }) =>
      createS3DriverWithWrites({
        endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
        region: "auto",
        bucket,
        credentials,
        rules: { ...R2_RULES, maxSinglePutSize },
        fetch,
        now: () => new Date(Date.now() - secondsAgo * 1000),
      }),
    prefix: randomPrefix("contract/"),
    http: fake.fetch,
    gaps: { crc64nvme: "the fake does not compute CRC64NVME" },
    // As real R2 does (live lane, 2026-11-15).
    unsignedMetaOnPresignedPut: "rejected",
  };
});
