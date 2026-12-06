// Contract: spec 1.0 §2a and §2b through the real client and server (M12-E2, M12-E4, M12-R70). A wait longer than the
// client's 20-second backoff cap is not waited for: the job fails with the retryable RATE_LIMITED carrying `retryAfter`,
// and the app's retry() asks again. A 200's Retry-After attaches only to its retryable refusal, never to a final one.
// Oracle: the requests the fixture saw and the result the job reports.

import { describe, expect, it } from "vitest";
import { type CloudropError, createCloudropClient } from "../client.ts";
import { rateLimited, route } from "../server/route.ts";
import { clientFixture } from "../testing/client-fixture.ts";
import { offsetBytes } from "../testing/storage-contract.ts";

/** A client whose route refuses its first `/upload` with rateLimited(`seconds`) and authorizes every later one. */
function setup(seconds: number) {
  let asked = 0;
  const files = route({
    accept: "application/octet-stream",
    maxSize: "100MB",
    authorize: () => (++asked === 1 ? rateLimited(seconds) : {}),
  });
  const fixture = clientFixture({ files });
  const client = createCloudropClient({ basePath: fixture.basePath, fetch: fixture.fetch });
  const uploadsSent = () => fixture.requests.filter((request) => request === "POST /upload").length;
  return { fixture, client, uploadsSent };
}

const file = (name = "a.bin") => new File([offsetBytes(1000)], name, { type: "application/octet-stream" });

/** The parts of an error the assertions compare. */
const waitOf = (error: CloudropError | null | undefined) => ({
  code: error?.code,
  retryable: error?.retryable,
  retryAfter: error?.retryAfter,
});

describe("an /upload refused with rateLimited()", () => {
  it("is not waited for when Retry-After is 600 seconds: the job fails retryable, and retry() asks again", async () => {
    const { client, uploadsSent } = setup(600);
    const job = client.start("files", [file()]);
    const { error } = await job.done;
    const sentAfterFailing = uploadsSent();
    const retried = await job.retry();
    expect({
      failed: waitOf(error),
      sentAfterFailing,
      retried: retried.data?.files.map((outcome) => outcome.status),
      sentAfterRetry: uploadsSent(),
    }).toEqual({
      failed: { code: "RATE_LIMITED", retryable: true, retryAfter: 600 },
      sentAfterFailing: 1,
      retried: ["done"],
      sentAfterRetry: 2,
    });
  });
});

describe("the wait on the error the app gets (M12-R70)", () => {
  // A final refusal says nothing about waiting, though the 200 that carried it named the throttled file's wait.
  it("gives the wait of a 200's Retry-After to its retryable refusal only", async () => {
    const files = route({ accept: "application/octet-stream", maxSize: "100MB", authorize: () => ({}) });
    const busy = { code: "RATE_LIMITED", message: "Too many requests.", retryable: true };
    const tooLarge = { code: "FILE_TOO_LARGE", message: "This file is too large.", retryable: false };
    const fixture = clientFixture(
      { files },
      {
        fault: ({ label }) =>
          label === "POST /upload"
            ? Response.json(
                {
                  files: [
                    { kind: "rejected", error: tooLarge },
                    { kind: "rejected", error: busy },
                  ],
                },
                { headers: { "retry-after": "600" } },
              )
            : undefined,
      },
    );
    const client = createCloudropClient({ basePath: fixture.basePath, fetch: fixture.fetch });
    const ended = await client.start("files", [file("big.bin"), file("small.bin")]).done;
    expect(ended.data?.files.map((done) => ("error" in done ? waitOf(done.error) : done.status))).toEqual([
      { code: "FILE_TOO_LARGE", retryable: false, retryAfter: undefined },
      { code: "RATE_LIMITED", retryable: true, retryAfter: 600 },
    ]);
  });
});
