import { describe, expect, it } from "vitest";
import { ENV, ORIGIN, run } from "./command-fixture.ts";

describe("cloudrop usage", () => {
  it.each([
    { name: "no command", argv: [], message: "Name a command: doctor or setup." },
    {
      name: "an origin with a path",
      argv: ["doctor", "--origin", "https://app.example.com/upload"],
      message:
        "--origin number 1 is not an origin. Use https://app.example.com: an origin is the scheme, host and port, with no path. Its value is not repeated here, in case it holds a secret: only text written as scheme://host[:port] is.",
    },
    {
      name: "an unknown option",
      argv: ["doctor", "--origin", ORIGIN, "--force"],
      message: 'Unknown option "--force". The options are listed below.',
    },
  ])("rejects $name with exit code 2 and the usage on stderr", async ({ argv, message }) => {
    const result = await run(argv);
    expect([result.code, result.stdout]).toEqual([2, ""]);
    expect(result.stderr.split("\n")[0]).toBe(message);
    expect(result.stderr).toContain("Usage: npx cloudrop <doctor|setup> --origin <origin> [options]");
  });

  // The server's trustedOrigins takes these (M11-R41), and the command reads an origin with the server's own rule.
  it("takes capacitor://localhost, an app's own scheme, as an origin", async () => {
    const origin = "capacitor://localhost";
    const result = await run(["setup", "--origin", origin], { env: {} });
    expect([result.code, result.stderr, result.lines[0]]).toEqual([
      0,
      "",
      `cloudrop setup: the bucket rules for ${origin}.`,
    ]);
  });

  it("prints the usage on stdout and exits 0 for --help", async () => {
    const result = await run(["--help"]);
    expect([result.code, result.stderr, result.lines[0]]).toEqual([
      0,
      "",
      "Usage: npx cloudrop <doctor|setup> --origin <origin> [options]",
    ]);
  });

  // An option's value is a value: a file may be named -h.
  it("reads --env-file -h as the option's value, not as a call for help", async () => {
    const stderr = "Cannot read the --env-file (ENOENT). Check its path.\n";
    const result = await run(["doctor", "--origin", ORIGIN, "--env-file", "-h"]);
    expect([result.code, result.stdout, result.stderr.slice(0, stderr.length)]).toEqual([2, "", stderr]);
  });

  // Wherever an option's name can stand, as help is: the usage lists -v beside -h (M11-R235).
  it("prints the package's version and exits 0 for --version alone", async () => {
    const result = await run(["--version"]);
    expect([result.code, result.stderr, result.stdout]).toEqual([0, "", "1.2.3\n"]);
  });

  // The path is not repeated: text typed after --env-file by mistake may be a setting's value (M11-R115).
  it("reports an --env-file it cannot read (ENOENT) by its error code, with exit code 2", async () => {
    const result = await run(["doctor", "--origin", ORIGIN, "--env-file", ENV.CLOUDROP_SECRET], {
      files: { [ENV.CLOUDROP_SECRET]: { error: "ENOENT" } },
    });
    expect([result.code, result.stderr]).toEqual([2, "Cannot read the --env-file (ENOENT). Check its path.\n"]);
  });

  // Each of these may hold a secret typed in the wrong place; `run` fails when a value of `env` reaches the output.
  it.each([
    {
      name: "a setting given as an argument",
      argv: ["doctor", "--origin", ORIGIN, `CLOUDROP_SECRET=${ENV.CLOUDROP_SECRET}`],
      message:
        'CLOUDROP_SECRET is given as an argument. The command reads settings from the environment or an --env-file, never from its arguments; what follows "=" is not repeated here.',
    },
    {
      name: "an origin with a user name and password",
      argv: ["doctor", "--origin", "https://AKIDexample:hunter2@app.example.com"],
      message:
        "An origin holds no user name or password, so this one is not repeated here. Use https://app.example.com: an origin is the scheme, host and port, with no path.",
    },
  ])("does not repeat $name", async ({ argv, message }) => {
    const result = await run(argv, { env: { ...ENV, DB_PASSWORD: "hunter2" } });
    expect([result.code, result.stdout, result.stderr.split("\n")[0]]).toEqual([2, "", message]);
  });
});
