# Changelog

Human-friendly highlights of what's shipping in **cloudrop**.
For the full, detailed technical release notes, migration SQL, and semver upgrade checklist, see
[`packages/cloudrop/CHANGELOG.md`](packages/cloudrop/CHANGELOG.md).

---

## `1.1.0` — 2026-12-09 (Bulk Uploaders, Pipelines & Zero-Repick Resume)

Built for apps uploading dozens or hundreds of files at once — galleries, media libraries, mobile photo dumps — while
staying **100% additive** with 1.0 (every new capability is opt-in, and 1.0 clients and 1.1 servers interoperate cleanly).

### Highlights

- **Batched completion (`POST /complete-batch` + `batchComplete: true`):** Finish 30+ files in a single request and a
  single database transaction (`onCompleteBatch` / `afterCompleteBatch`), verifying objects in parallel while holding no
  DB lock. Falls back smoothly to `/complete` against 1.0 servers.
- **Per-file metadata, streaming pipeline with backpressure & `POST /abort-batch`:** Pass `{ file, metadata }` validated
  by a route's `fileMetadata` schema, prepare files lazily with `prepareFile` (EXIF, hashing, re-typing, with stable
  snapshot `id` for local previews), deduplicate chunks in `beforeStart` with non-error `skipped` status, and stream
  large queues via `chunkSize` + `chunkConcurrency` with automatic open-file backpressure (`chunkSize * chunkConcurrency`)
  so 1,000+ file queues never presign everything upfront or expire URLs. Cancelling multi-file queues batches through
  `POST /abort-batch` (with automatic `404` fallback to `/abort` on 1.0 servers).
- **Dynamic `trustedOrigins` & per-route `multipartThreshold`:** `trustedOrigins` now accepts a sync or async predicate
  `(origin, request) => boolean | Promise<boolean>` for multi-tenant subdomains and dev LAN origins (enforcing exact
  browser origins and failing closed on throws), and each route can override `multipartThreshold` for mixed media workloads.
- **Scoped React hooks & snapshot ergonomics (`cloudrop/react`):** `useUpload(route, { scope })` isolates state,
  controls, and callbacks per container (gallery, album, draft), `upload(files, options)` accepts per-call `signal` and
  pipeline overrides (such as `{ beforeStart: undefined }`), and `FileSnapshot` / `UploadItem` expose `fileMetadata`.
- **Resume after reload without re-picking files (`cloudrop/persistence`):** New `indexedDbBlobStore()` entry keeps
  picked files in IndexedDB with separate `meta`/`blobs` stores, connection caching, and automatic oldest-first eviction,
  paired with `persist: { includeSingle, sources }` and metadata-filtered `resumable(route, { where })` / `useResumable`.
- **Custom admission, completion refusals & structured telemetry:**
  - `admit` lets a route accept the valid prefix of a batch and refuse only files over a domain limit.
  - `onComplete` / `onCompleteBatch` can return a `CloudropError` to reject a file and delete its object cleanly (or
    return a retryable error like `rateLimited(5)` to keep it).
  - Structured `error.details` (`reason`, `limit`, `actual`, `unit`, `scope`) for clean custom UI copy and complete
    `onEvent` hooks (`upload.*`, `batch_complete.finished`, `sign.completed`, `request.refused`) for observability without
    leaking tokens or signed URLs.
- **Per-route lifetimes, retry windows & deferred multipart:** Configure `tokenTtlSeconds`, `urlTtlSeconds`,
  `confirmationRetryWindowMs`, `api.expireUpload(id)`, and `deferMultipart: true` (opening multipart uploads in storage
  only when the pool actually starts uploading them — cancelling a queued file makes zero bucket calls).
- **Leaner stores & faster storage checks:**
  - `usageTracking: "external"` skips the usage table completely for apps with their own ledger, and
    `defineMinimalStore()` in `cloudrop/store` builds a full store from 9 core lifecycle methods.
  - `contentChecks()` verifies and sniffs single-PUT objects in one ranged `GET` (`storage.peek`), adds opt-in per-file
    `/upload` refusals (`uploadRefusal: "file"`) and detected MIME reporting (`reportType: true`), and hardens HTML5
    doctype sniffing.
  - SQLite/D1 batch operations use primary-key lookups and single-statement multi-row inserts; Postgres `claimBatch`
    locks only claimable rows via `FOR UPDATE SKIP LOCKED`.
- **Calm UI helpers & faster client pool:** Tree-shakeable `createStableEtaEstimator` and `createInvalidationCoalescer`,
  `concurrency` up to 32 (or `{ start, max }`, with `"auto"` scaling to 12 on fast links), and configurable `credentials`
  for bearer-token SPAs.

### Hardening & Real-Life Fixes Included in 1.1.0

- Adaptive signing & URL-renewal margins so short `tokenTtlSeconds` / `urlTtlSeconds` (down to 60 s) and fast device
  clocks never discard uploaded parts or storm `/sign`.
- Transparent IndexedDB reopen-and-retry on iOS Safari silent connection drops (`InvalidStateError`) across both upload
  records and `indexedDbBlobStore`.
- Ownership verification (`cloudrop-id`) before refusal deletion on custom deterministic `key` routes so delayed
  refusal cleanup can never delete a newer completed upload.
- Eliminated duplicate `useResumable` reads / `discardingIds` flicker on `discard()` / `forget()`, `failed -> aborted`
  staleness after `close()`, and commit-to-passive-effect `onUploaded` / `onError` drops in `cloudrop/react`.

---

## `1.0.1` — 2026-12-06

- **Smarter dev-mode bucket CORS checks:** In `NODE_ENV=development`, cloudrop now checks CORS per actual incoming
  browser `Origin` (instead of warning against internal API URLs or unused `trustedOrigins`), fixing false warnings
  behind reverse proxies, tunnels, and separate API origins.

---

## `1.0.0` — 2026-11-22

First stable release under [Semantic Versioning](docs/guide/stability.md) — zero runtime dependencies, Web-platform
APIs everywhere, tested against real Cloudflare R2, RustFS behind a chaos proxy, Postgres, SQLite, Cloudflare D1, and
real browsers (Chromium, Firefox, WebKit).

- **Core server & storage (`cloudrop`, `cloudrop/next`, `cloudrop/node`):** Direct-to-bucket presigned single &
  multipart uploads, HMAC upload tokens, automatic CORS/lifecycle diagnostics (`api.checkBucket`), and the `cloudrop`
  CLI (`cloudrop setup`, `cloudrop doctor`).
- **Browser client & React hooks (`cloudrop/client`, `cloudrop/react`):** Adaptive concurrency pool, pause/resume,
  retries with `Retry-After`, offline handling, and reload-safe multipart resume backed by IndexedDB + Web Locks.
- **Database stores (`cloudrop/adapters/sql`, `drizzle`, `prisma`, `cloudrop/store`):** Exactly-once transactional
  completion on Postgres, per-owner quotas, `replace: true` single-slot routes, `api.revokeUploads`, `api.deleteFile`,
  `api.eraseOwner`, `api.reconcile`, and `api.sweep`.
- **Content verification & testing (`cloudrop/plugins`, `cloudrop/testing`):** `contentChecks()` magic-byte /
  container / HTML / SVG sniffing and in-process `testBucket` / `testClient` / `memoryStore` test fixtures.

---

## Pre-1.0 (`0.1.0` – `0.6.0`, Nov 19–21, 2026)

Rapid iterative build-out from initial direct-to-R2 protocol (`0.1.0`) through resumable multipart uploads, React hooks,
SQL/Drizzle/Prisma stores, full-lifecycle deletion & erasure (`0.3.0`–`0.5.0`), to `contentChecks()` sniffing, the
`cloudrop` CLI, and multi-engine browser & chaos testing (`0.6.0`). See every release in
[`packages/cloudrop/CHANGELOG.md`](packages/cloudrop/CHANGELOG.md).
