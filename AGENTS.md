# cloudrop: rules for coding agents

cloudrop is an MIT TypeScript library for direct-to-bucket uploads to Cloudflare R2 and S3-compatible storage.
Design: `docs/superpowers/specs/2026-11-15-cloudrop-design.md`. Plans: `docs/superpowers/plans/`; where the project
stands and what comes next: `docs/superpowers/plans/README.md`.
Real-R2 evidence: `docs/research/r2-spike-findings.md`. Work strictly from Cloudflare's R2 documentation and that
evidence; when they disagree, the measured behaviour wins and the docs page is cited.

## Skills

Load the matching skill from `.claude/skills/` before the work:

- `testing-patterns`: before writing, reviewing or pruning any test.
- `code-quality`: after writing code and before any review or commit.

## Rules

- Write everything in English.
- Decisions live in `docs/decisions/`, cited by series id: `M1-R`, `M1-C`, `M1-N`, `M2-D`, `M2-X`, `M2-P`, `M3-O`,
  `M3-H`, `M3-S`, `M3-U`, `M3-K`, `M4-F`, `M4-B`, `M4-E`, `M5-T`, `M7-P`, `M8-L`, `M8-A`, `M8-Q`, `M9-T`,
  `M9-C`, `M9-H`, `M10-K`, `M10-D`, `M10-A`, `M11-D`, `M11-K`, `M11-C`, `M11-L`, `M11-R`, `M12-S`, `M12-T`, `M12-A`,
  `M12-E`, `M12-H`, `M12-O`, `M12-Q`, `M12-P`, `M12-R`, `M13-P`, `M14-F`, `M14-D`, `M14-S`, `M14-C`, `M14-R` plus a
  number (`M2-X38`). A ruling that changes behaviour or a public contract gets an entry there in the same change; a new
  series is `M<milestone>-<unused letter>` with a row in its README and in this list.
- `packages/cloudrop` has zero runtime dependencies and uses only web-platform APIs in `src/`, with two exceptions:
  `cloudrop/react` (`src/react.ts`, `src/react/**`) imports `react`, an optional peer dependency (`M4-B7`), and the
  command's bin (`src/cli.ts`) uses Node's `process` and reads `--env-file` from the file system through
  `process.getBuiltinModule("node:fs")`, both described by hand and handed to `src/cli/**`, which no library entry
  imports (`M9-C9`). The compiler enforces it: `tsconfig.json` has `types: []` and excludes tests; `tsconfig.test.json` adds Node types for tests.
  `src/node.ts` describes Node's request and response by hand for the same reason; `src/node.test.ts` proves real Node
  objects fit them.
- Source files aim at about 200 to 220 lines. `bun run check` fails a source file over 250 lines, a `*.test.ts` file
  over 400, and a function over cognitive complexity 15. Get under by separating responsibilities, keeping Biome's
  layout and every comment that explains why.
- Tests live next to the source (`foo.ts` beside `foo.test.ts`); there is no `test/` folder. Endpoint tests run the real
  handler on the fake R2 through `src/testing/server-fixture.ts`.
- Every test must earn its place by catching a plausible, high-impact production bug (details in `testing-patterns`,
  `A1`–`A17`). "No new test" is valid when existing tests, `tsc` or `bun run api:check` already protect the change.
  Never add: type-only `types.test.ts` / `expectTypeOf` files or `as never` wrong-type matrices; tests of internal
  fakes, fixtures or duplicate `happy-dom`/`jsdom` wrappers; fake-timer/`setTimeout` stepping choreography, permanent
  slow fuzz/soak suites, or massive DB seeding / `EXPLAIN` query-planner tests; exact error/CLI/log prose pinning or
  basic DOM/React/JS trivia; or fragmented sibling micro-files (extend the owning test file and prune duplicates before
  ever splitting at the 400-line cap).
- The lane is chosen by filename: `*.test.ts` is the unit lane (`bun run test`); `*.integration.test.ts` runs only
  through its lane script and fails, never skips, when its service or credentials are missing; `*.browser.test.ts` runs
  through `bun run test:browser`, which needs Docker and Playwright's Chromium headless shell.
- Public calls return `{ data, error }`. Error messages say what happened and what to do next; they never contain
  credentials, presigned URLs or raw storage responses. The handler answers every request, never throws, and sends a
  client only the error's code, message, `retryable`, part numbers, a type refusal's `content` (`M11-K3`) and its
  `details`, field by field (`M14-F2`); everything else goes to the logger.
- The server trusts only the upload token after `/upload`: never a key, size, type or upload ID from a request body.
- Never print, log or commit credentials, and never log a presigned URL.
- Live R2 tests write only under `live-test/cloudrop-<random>/` and delete what they create.
- Docker containers from tests carry the label `cloudrop.test` and are removed at the end of the run.
- Git: stage exact paths, conventional commits, never push unless asked. Never `git stash`, `reset`, `clean` or
  `checkout --`.
- Never clone or create worktrees in `/tmp`.

## Gates

- `bun run verify` for every change: check (Biome, file size, complexity), typecheck, test, build and package checks.
- `bun run test:rustfs`, `bun run test:wrangler` and `bun run test:live` for storage-layer changes. `test:wrangler` also
  runs the store contract on Wrangler's local D1 (`d1Executor`, Drizzle over D1): run it for those paths too.
- `bun run test:live` for server changes too: it also runs the upload protocol against real R2.
- `scripts/check-drizzle-versions.sh` for Drizzle adapter changes: it type-checks the adapter against drizzle-orm 0.45
  in a temporary copy of the package (CI job `drizzle-0-45`); the workspace installs 1.0.0-rc.5.
- `scripts/test-react-18.sh` for `cloudrop/react` changes: it runs the React tests on React 18.3.1 in a temporary copy
  of the package (CI job `react-18`); the workspace installs React 19.
- `bun run test:db` for store and adapter changes: Postgres 18 in Docker (port 19500, `CLOUDROP_POSTGRES_PORT`) and
  SQLite through `node:sqlite`; it generates the Prisma test clients and fails when Docker is missing.
- `bun run test:chaos` for client and server changes: the upload protocol runs on RustFS (port 19300) behind a
  fault-injecting proxy, stateless and with a store, and the lane fails when Docker is missing.
- `bun run test:browser` for client and example changes: the example uploads from headless Chromium to RustFS on port
  19100 (install the shell once with `bunx playwright install --only-shell chromium`, and the engines with
  `bunx playwright install firefox webkit`, in `examples/next`), in three passes: the stateless example, whose
  bucket-fault and `BUCKET_BLOCKED` rows also run on Firefox and WebKit (`M12-R61`), then `*.store.browser.test.ts`
  with its SQLite store, then `examples/vite-react` with the `examples/hono` API on its own Postgres (port 19610,
  `CLOUDROP_EXAMPLE_POSTGRES_PORT`; the API on 5181).
  `bun run test:browser:live` runs the Next example's two passes on live R2 (the Vite pass stays on RustFS); the test
  bucket's CORS rule `cloudrop-browser-tests` allows `PUT` from `http://localhost:5173` and `http://127.0.0.1:5173` with
  `content-type`, `content-disposition`, `if-none-match`, `x-amz-checksum-crc32c`, `x-amz-checksum-crc64nvme` and
  `x-amz-meta-cloudrop-id` and exposes `ETag`, `Retry-After`, `x-amz-checksum-crc32c` and `x-amz-checksum-crc64nvme`
  (set with `wrangler r2 bucket cors set` at the owner's request and checked from both origins, 2026-11-17). Change it
  only when the owner asks.
