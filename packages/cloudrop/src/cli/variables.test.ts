import { describe, expect, it } from "vitest";
import { bucket, ENV, ORIGIN, run } from "./command-fixture.ts";

const lines = (values: Record<string, string>) =>
  Object.entries(values)
    .map(([name, value]) => `${name}=${value}`)
    .join("\n");

const doctor = (...extra: string[]) => ["doctor", "--origin", ORIGIN, ...extra];

describe("the variables the command reads", () => {
  // Measured: `node --env-file=a --env-file=b` sets what both files hold, and b's value where both name a variable.
  it("reads every --env-file, a later file's value replacing an earlier one's, as Node does", async () => {
    const files = {
      ".env": lines({ ...ENV, CLOUDROP_R2_BUCKET: "another-bucket-name" }),
      ".env.local": lines({ CLOUDROP_R2_BUCKET: ENV.CLOUDROP_R2_BUCKET }),
    };
    const fetch = bucket().fetch;
    const [localLast, localFirst] = [
      await run(doctor("--env-file", ".env", "--env-file=.env.local"), { env: {}, files, fetch }),
      await run(doctor("--env-file", ".env.local", "--env-file", ".env"), { env: {}, files, fetch }),
    ];
    expect([localLast.code, localLast.lines[3]]).toEqual([
      0,
      "ok           The bucket answers, and these credentials may list it.",
    ]);
    expect([localFirst.code, localFirst.lines[3]]).toEqual([
      1,
      "PROBLEM      Bucket: The bucket does not exist. Check CLOUDROP_R2_BUCKET, the bucket's name. A bucket in a jurisdiction also needs --jurisdiction.",
    ]);
  });

  // Measured: `A= node --env-file=file` leaves A empty, and the library reads an empty variable as not set.
  it("reads a variable the environment sets to nothing as not set, whatever the file gives it", async () => {
    const result = await run(doctor("--env-file", ".env"), {
      env: { ...ENV, CLOUDROP_SECRET: "" },
      files: { ".env": lines({ CLOUDROP_SECRET: "file-secret-0123456789-0123456789-0123456789" }) },
      fetch: bucket().fetch,
    });
    expect(result.code).toBe(1);
    expect(result.lines).toContain(
      "note         CLOUDROP_SECRET is set to nothing in the environment, which wins over its value in .env, as with Node's --env-file. Unset it there to use the file's value.",
    );
    expect(result.lines).toContain(
      "PROBLEM      CLOUDROP_SECRET is not set. Generate one with `openssl rand -base64 32` and set it, unless your code passes secret to createCloudrop().",
    );
  });
});
