# Anti-slop catalogue

Every entry follows from the owner's rules in [SKILL.md](../SKILL.md). The before/after pairs are illustrative: they
show the shape of the smell. Function names and signatures in them are placeholders; use the real ones.

## The question to ask of every assertion

*Which plausible bug turns this red?* If the answer is "none" or "only a typo in the test", the assertion is slop.
If you are not sure, run a fault probe (below).

## Before / after

**A1 Tautology: a constant echoed back.** It can only fail if someone edits the constant, and then it fails for the
wrong reason. Test the relation the code promises instead (every planned part except the last is the same size and at
least the minimum), not the number.

```ts
// before
expect(MIN_PART_SIZE).toBe(5 * 1024 * 1024);
// after: the behaviour on an input is the oracle
expect(planParts(11 * MiB, R2_RULES)).toMatchObject({ partCount: 2, lastPartSize: 3 * MiB });
```

**A3 Mocking your own module.** The test proves the mock, not the signer.

```ts
// before
vi.mock("./sigv4", () => ({ signRequest: () => ({ authorization: "x" }) }));
// after: the real signer, a fixed `date`, an AWS published vector as the oracle
const headers = await signRequest({ ...vectorInput, payloadHash: VECTOR_PAYLOAD_HASH });
expect(headers.authorization).toBe(VECTOR_AUTHORIZATION);
```

**A5 Execution only.** "Does not throw" and "is defined" pass for a driver that does nothing.

```ts
// before
expect(await driver.put("a/b", bytes)).toBeDefined();
// after: observe the effect through the same contract
await driver.put("a/b", bytes);
expect((await driver.head("a/b")).data).toMatchObject({ size: bytes.byteLength });
```

**A6 Snapshots.** `toMatchSnapshot()` writes files nobody reviews. `toMatchInlineSnapshot()` is the same smell unless
the value is a small literal a reviewer reads in the diff (a short error object, not a presigned URL); re-recording
either one to turn a test green is A12.

**Bare `toThrow()`: any error passes, including a `TypeError` from a bug.**

```ts
// before
expect(() => r2({ bucket: "" })).toThrow();
// after
expect(() => r2({ bucket: "" })).toThrow(expect.objectContaining({ code: "INVALID_CONFIG" }));
```

**A10 Logic in a test.** `expect(parts.filter(isWrongSize)).toEqual([])` names the failing part; a loop with `expect`
inside does not. A branch on the backend belongs in a declared capability and `ctx.skip(reason)`, not an `if`.

**Missing discriminating case.** A guard rejecting `size === 0` passes "empty" and "normal" tests even if it regresses
to `size < 2`. A one-byte row tells them apart.

**A13 Type-redundant runtime matrix.** TypeScript (`bun run typecheck`) and API Extractor (`bun run api:check`) already
enforce public signatures and types.

```ts
// before: testing what TypeScript already forbids
it.each([null, 123, [], true])("rejects %p", (bad) => {
  expect(() => createClient(bad as never)).toThrow();
});
// after: delete; test only genuine runtime boundaries (untrusted HTTP/JSON payloads, env vars, storage responses)
```

**A14 Self-testing a test double.** `fake-r2`, `chaos-proxy` and `memory-store` exist to test production code; they are
already exercised by the storage/store contract suites and every server/client test. Do not maintain separate unit suites
for internal test infrastructure.

**A15 Timer choreography & permanent fuzzers.** Prefer injected `now` over `vi.useFakeTimers()` stepping loops. When a
fuzzer uncovers a real bug, shrink it to a fast literal regression test and delete the fuzzer rather than running it on
every commit.

**A16 Prose pinning.** Assert the machine contract (`code`, `retryable`, HTTP status, stored state, secret redaction),
not exact multi-sentence error or CLI advice prose.

```ts
// before: breaks on every wording improvement
expect(error.message).toBe("This file is too large (12 MB). The maximum for this route is 5 MB.");
// after: tests the contract
expect(error).toMatchObject({ code: "FILE_TOO_LARGE", retryable: false });
```

## Fault probe

Use it when it is not obvious that a test can go red.

1. Work on files you own exclusively; for anything shared, use an isolated worktree beside the repository, such as
   `../.worktrees/cloudrop/<slug>` (never `/tmp`, never nested in the repo).
2. Back up the file, make **one** plausible one-line mutation in the production code (flip a guard, drop a field,
   widen a check, change an off-by-one in a part boundary).
3. Run the focused test (`bun run --cwd packages/cloudrop test src/foo.test.ts`). Record which test fails and why.
4. Restore the file from the backup and confirm `git diff` shows no change to it.

A surviving mutant is a finding: the assertion is weak, the mutation is equivalent, or the branch is unreachable.
Decide which before adding a test. A kill does not validate the oracle. No mutation-score gate; probes are manual.

## Sources

Michael Bromley, "The Problem With Your AI Tests" (2026); Ouédraogo et al., "On the Diffusion of Test Smells in
LLM-Generated Unit Tests" (arXiv 2410.10628); Siddiq et al. (arXiv 2305.00418); *Software Engineering at Google*
ch. 12 "Unit Testing"; Google Testing Blog, "Change-Detector Tests Considered Harmful" (2015); Kent C. Dodds,
"Effective Snapshot Testing"; Petrović et al., "Does mutation testing improve testing practices?" (ICSE'21);
Inozemtseva & Holmes, "Coverage is not strongly correlated with test suite effectiveness" (ICSE'14).
