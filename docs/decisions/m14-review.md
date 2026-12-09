# M14: 1.1.0, integration and review

Rulings made while the parts of 1.1.0 were put together and reviewed before release. The shared contracts are in
[m14-foundations.md](m14-foundations.md).

### M14-R1: size ceilings follow the measured size

- **Decision:** The ceilings in `scripts/size-limit.config.ts` that 1.1.0's features reach are raised to about 25% over
  the size measured for the release, as the owner set them for 1.0 (`M12-P1`). The owner said so again for this
  release (2026-12-09): a ceiling is raised rather than a feature cut. Measured 2026-12-09, with
  the new ceiling: `cloudrop/client` 19.77 kB (14.33 kB in 1.0.1), 18 to 23 kB; `cloudrop` summed 51.13 kB, 60 to
  63 kB; `cloudrop (bundled)` 35.98 kB, 40 to 44 kB; `cloudrop + adapters/sql (bundled)` 59.04 kB, 60 to 72 kB;
  `cloudrop/adapters/sql` 32.73 kB, 32 to 40 kB; `cloudrop/adapters/drizzle` 34.63 kB, 34 to 42 kB;
  `cloudrop/adapters/prisma` 32.22 kB, 32 to 39 kB; `cloudrop/store` 18.02 kB, 20 to 22 kB. `cloudrop/persistence`
  (1.04 kB) gets its own ceiling of 2 kB; `cloudrop/react` is 3.24 kB (ceiling 4 kB). The helpers
  (`createStableEtaEstimator`, `createInvalidationCoalescer`) and `indexedDbBlobStore` stay outside what
  `createCloudropClient` imports, so an app that uses none of them ships none of them.
- **Why:** The client gained the pre-upload pipeline, batched completion, file sources, single-`PUT` records and
  deferred tickets; a ceiling guards against accidents and never blocks work.
- **If wrong:** An app that uses none of the new options ships about 3.8 kB more client. Semver does not cover bundle
  size; the release notes give the sizes.
- **Status:** in force.
- **Visible in:** `scripts/size-limit.config.ts`, `packages/cloudrop/CHANGELOG.md`.

### M14-R2: the store's code shape is version 2

- **Decision:** `StorePaths.version` goes from 1 to 2. The code a store carries for the server (`M12-S1`) changed
  shape in 1.1: `completeStored` takes other arguments, and batch completion and deferred uploads were added.
- **Why:** A store built by a 1.0.x copy of cloudrop beside a 1.1 server would fail with a raw `TypeError` inside a
  request. With the version it is refused at start with the message for a second installed copy.
- **If wrong:** None for an app with one copy of cloudrop, which is the only supported installation.
- **Status:** in force.
- **Visible in:** `src/server/store-paths.ts`, `src/server/store-config.ts`, `src/store/paths.ts`,
  `src/store/define-store.test.ts`.

### M14-R3: a listing is typed with its route's metadata, at the cost of one pattern

- **Decision:** `client.resumable()` and `useResumable()` answer `ResumableUpload<TName, TMetadata, TFileMetadata>`
  with the route's metadata types, as the specification asks. `resume()` and `discard()` accept an upload typed for
  1.0 (`ResumableUpload<"files">`, whose metadata is `unknown`). One pattern stops type-checking: passing such an
  annotated upload back into the listing's own array methods, `uploads.indexOf(upload)`. Both examples did so; they
  now find the upload by id.
- **Why:** A listing whose `metadata` is `unknown` would make every `where` cast. The array method is checked against
  the element type, which no signature of ours can loosen.
- **If wrong:** A compile error in that pattern on upgrade, with a one-line fix named in the changelog. Nothing
  changes at runtime.
- **Status:** in force.
- **Visible in:** `src/client/types.ts`, `examples/next/components/upload/unfinished-uploads.tsx`,
  `examples/vite-react/src/components/unfinished-uploads.tsx`.

### M14-R4: dynamic `trustedOrigins` predicate

- **Decision:** `createCloudrop({ trustedOrigins })` accepts either a static list of exact origins (`readonly string[]`)
  or a predicate `(origin: string, request: Request) => boolean | Promise<boolean>` (`TrustedOriginCheck`). Same-origin
  requests still pass without calling the predicate; `"null"` and malformed origins are rejected by `isExactOrigin`
  before the predicate runs; only strict `true` allows the origin, which is echoed verbatim (never `*`); a throw or
  rejection logs and fails closed with `500 SERVER_ERROR` and no CORS headers. `checkOrigin` runs once per request
  (including `OPTIONS` preflight and dev bucket CORS checks). `api.checkBucket()` with no `origins` option answers
  `cors.status: "unknown"` when `trustedOrigins` is a predicate.
- **Why:** Multi-tenant subdomain apps (`https://<tenant>.example.com`) and LAN dev origins cannot be listed statically,
  while wildcard strings remain rejected to keep static lists explicit.
- **Status:** in force.
- **Visible in:** `src/server/config-readers.ts`, `src/server/http.ts`, `src/server/handler.ts`, `src/server/api.ts`,
  `src/server/handler-cors.test.ts`.

### M14-R5: `chunkSize` backpressure and `POST /abort-batch`

- **Decision:** Multi-chunk jobs (`chunkSize` set with `entries.length > chunkSize`) pace chunk launches through a
  bounded window of `chunkSize * chunkConcurrency` open files (`createWindow`), releasing permits as files skip, fail,
  or settle and waking waiters on abort or job-level halt. `POST /abort-batch` accepts `{ tokens: string[], keep? }` (1
  to `MAX_BATCH_TOKENS = 100`, 256 KiB default body cap) and aborts valid tokens with bounded concurrency. Clients with
  `batchComplete` or `chunkSize` automatically batch multi-file aborts through `POST /abort-batch`, falling back to
  individual `POST /abort` calls on `404 NOT_FOUND` or cross-origin preflight failure against 1.0 servers; 1.0-configured
  clients keep sending `POST /abort`.
- **Why:** Presigning 1,500 files eagerly opens 1,500 pending rows and signed URLs before file 20 finishes, causing URL
  expiry storms and hundreds of simultaneous `POST /abort` calls on cancel. Bounding open files to `chunkSize *
  chunkConcurrency` keeps the pool saturated while bounding DB rows, URL freshness, and cancel traffic.
- **Status:** in force.
- **Visible in:** `src/client/gates.ts`, `src/client/prepare.ts`, `src/server/abort.ts`, `src/client/endpoints.ts`,
  `src/client/file-run.ts`, `src/client/job-run.ts`, `src/client/launch.ts`, `src/client/prepare-backpressure.test.ts`.

### M14-R6: per-route `multipartThreshold`, complete `onEvent`, and React `scope` / snapshot ergonomics

- **Decision:**
  - `RoutePolicy.multipartThreshold?: Size` overrides `createCloudrop`'s global `multipartThreshold` for that route.
  - `CloudropServerEvent` adds `request.refused` (emitted for every non-2xx refusal not already reported by
    `upload.complete_failed`, naming only validated route names and never tokens or headers) and `sign.completed`
    (reporting single renewals, multipart part signs, and `deferredCreated` on lazy multipart open).
  - `FileSnapshot` exposes `fileMetadata` when present; `prepareFile`'s `context` and `beforeStart`'s `files` carry each
    entry's stable snapshot `id` for local preview correlation.
  - `useUpload(route, { scope })` isolates state, controls, and callbacks per `(route, scope)` pair while keeping
    unscoped hooks shared per route; `useUpload().upload(files, options)` accepts per-call `signal` and pipeline
    overrides (including `{ beforeStart: undefined }`).
- **Why:** Multi-surface apps mix different media thresholds on one server, need complete Prometheus/Loki refusal and
  signing visibility without wrapping `handler`, and isolate multi-container uploaders (galleries, albums, drafts)
  without writing bespoke React stores.
- **Status:** in force.
- **Visible in:** `src/server/route-policy.ts`, `src/server/upload.ts`, `src/server/events.ts`, `src/server/handler.ts`,
  `src/server/sign.ts`, `src/client/job-snapshot.ts`, `src/react.ts`, `src/react/use-upload.ts`.
