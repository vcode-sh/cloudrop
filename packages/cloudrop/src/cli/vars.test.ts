import { describe, expect, it } from "vitest";
import { ENV, ORIGIN, run } from "./command-fixture.ts";

const doctor = (...pairs: string[]) => ["doctor", "--origin", ORIGIN, ...pairs.flatMap((pair) => ["--var", pair])];

describe("cloudrop --var", () => {
  it.each([
    {
      name: "a pair without =",
      argv: doctor("R2_BUCKET"),
      message:
        "--var takes SETTING=NAME, a setting and the variable to read it from, such as --var CLOUDROP_R2_BUCKET=R2_BUCKET.",
    },
    {
      // The fixture fails the run if this value, the bucket's name, is printed.
      name: "a value where the variable's name belongs",
      argv: doctor(`CLOUDROP_R2_BUCKET=${ENV.CLOUDROP_R2_BUCKET}`),
      message:
        '--var CLOUDROP_R2_BUCKET needs the name of the variable that holds it after "=": letters, digits and "_", not starting with a digit, such as --var CLOUDROP_R2_BUCKET=R2_BUCKET. Give the variable\'s name, never its value.',
    },
    {
      name: "two settings read from one variable",
      argv: doctor("CLOUDROP_R2_BUCKET=BUCKET", "CLOUDROP_S3_BUCKET=BUCKET"),
      message:
        "--var reads both CLOUDROP_R2_BUCKET and CLOUDROP_S3_BUCKET from BUCKET. Give each setting its own variable.",
    },
  ])("rejects $name with exit code 2", async ({ argv, message }) => {
    const result = await run(argv);
    expect([result.code, result.stdout, result.stderr.split("\n")[0]]).toEqual([2, "", message]);
  });

  it("accepts --var=SETTING=NAME, for doctor and for setup", async () => {
    const setup = await run(["setup", `--origin=${ORIGIN}`, "--var=CLOUDROP_R2_BUCKET=R2_BUCKET"], {
      env: { ...ENV, CLOUDROP_R2_BUCKET: undefined, R2_BUCKET: "renamed-bucket-name" },
    });
    expect(setup.lines).toContain("  npx wrangler r2 bucket cors list renamed-bucket-name");
    const checked = await run(["doctor", "--origin", ORIGIN, "--var=CLOUDROP_R2_BUCKET=R2_BUCKET"], {
      env: { R2_BUCKET: ENV.CLOUDROP_R2_BUCKET },
    });
    expect(checked.lines[0]).toBe(`cloudrop doctor: checking R2 settings, the bucket and its rules for ${ORIGIN}.`);
  });
});
