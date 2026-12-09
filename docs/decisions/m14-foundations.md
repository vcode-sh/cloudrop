# M14: 1.1.0, the shared contracts

Rulings for the types and limits that the server, the stores and the client of 1.1.0 share: the error's `details`, the
wire additions, the upload token, the body caps, the storage driver's `peek`, the store's optional methods and the
typing of routes and plugins. 1.1.0 is the release for bulk uploaders (hundreds of files per job, per-file metadata,
batched completion). The store's rulings are in [m14-store.md](m14-store.md), the server's in
[m14-server.md](m14-server.md), the client's in [m14-client.md](m14-client.md) and the review's in
[m14-review.md](m14-review.md).

Every entry here is additive under [stability.md](../guide/stability.md): a 1.0.x client works with a 1.1.0 server and a
1.1.0 client with a 1.0.x server.

### M14-F1: an error carries `details`, and the server's own refusals fill it

- **Decision:** `CloudropError`, `CloudropErrorOptions` and the wire's `ErrorBody` gain an optional
  `details: ErrorDetails` with five optional fields: `reason`, `limit`, `actual`, `unit` (`"bytes"`, `"files"` or
  `"seconds"`) and `scope`. The server fills it on its own refusals: `FILE_TOO_LARGE`
  (`{ limit, actual, unit: "bytes", scope: "file" }`), `TOO_MANY_FILES` (`{ limit, actual, unit: "files" }`),
  `QUOTA_EXCEEDED` from the store's quota
  (`{ reason: "quota_exceeded", limit, actual, unit: "bytes", scope: "account" }`), `BODY_TOO_LARGE`
  (`{ limit, unit: "bytes" }`) and the `FORBIDDEN` of an owner being erased (`{ reason: "account_erasing" }`). A
  refusal a route or a plugin returns keeps its own `details` through `uploadRefusal` and `completeRefusal`, and
  `unauthorized()` and `forbidden()` take them as a second argument, `{ details }`, carried on the `Refusal` into the
  error the client is sent.
- **Why:** `error.message` may be reworded in any release, so an app that words errors in its users' language needs
  the limit and the measured value as data, and needs to tell one `FORBIDDEN` or `QUOTA_EXCEEDED` from another without
  a new error code per reason.
- **If wrong:** A client older than 1.1 ignores the field. An app that compared a whole error body with `toEqual` sees
  one more key on the five refusals above.
- **Status:** in force.
- **Visible in:** `src/errors.ts`, `src/protocol/types.ts`, `src/server/upload-request.ts`,
  `src/server/store-upload.ts`, `src/server/http.ts`, `src/server/refusal.ts`.

### M14-F2: `details` leaves the server field by field

- **Decision:** `errorBody()` copies `details` as it copies `content` (`M11-K3`): `reason` only when it matches
  `/^[a-z0-9:_-]{1,64}$/i`, `scope` only when it matches `/^[a-z0-9_-]{1,32}$/i`, `limit` and `actual` only as safe
  integers of 0 or more, `unit` only from its three values. A field that does not fit is dropped and the rest kept; no
  other key is ever sent; when nothing fits the body has no `details`.
- **Why:** A callback or a plugin in plain JavaScript can put anything there: a sentence with a user's data, a file
  key, a stack. An identifier without spaces cannot carry prose.
- **If wrong:** An app whose reason uses another character (a dot, a slash) finds it dropped: the guide names the
  form.
- **Status:** in force.
- **Visible in:** `src/server/error-body.ts`, `src/server/error-body.test.ts`.

### M14-F3: `CloudropError.toJSON()`

- **Decision:** A `CloudropError` has `toJSON()`, which answers `name`, `code`, `message`, `retryable`, `parts`,
  `content`, `details`, `file` and `retryAfter` (whole seconds). `JSON.stringify(error)` therefore now includes
  `message` and `retryAfter`, and no longer includes `status` and `storageCode`.
- **Why:** `retryAfter` is a getter, so a spread copy kept in React state lost it, and an error stored as JSON had no
  message. The storage's own status and code are for logs, never for what an app serializes toward a client.
- **If wrong:** Code that read `status` or `storageCode` from a JSON copy of an error, which no guide described, reads
  the error object instead.
- **Status:** in force.
- **Visible in:** `src/errors.ts`, `src/errors.test.ts`.

### M14-F4: each endpoint has its own body cap

- **Decision:** `/sign`, `/complete` and `/abort` read 64 KiB, as every endpoint did in 1.0. `/complete-batch` reads
  256 KiB. `/upload` reads 64 KiB plus `maxFiles × maxFileMetadataBytes` of the largest route that declares
  `fileMetadata`, at most 256 KiB. `createCloudrop({ maxBodyBytes })`, 65,536 to 1,048,576, replaces the cap of
  `/upload` and `/complete-batch` only. `BODY_TOO_LARGE` names the limit in its message and in `details`. The Node
  adapter buffers at most one chunk past 1 MiB, the most any endpoint can be set to read, and leaves the endpoint's own
  cap to the handler.
- **Why:** A batch of 100 files with 1 to 2 KiB of metadata each, or of 100 tokens, does not fit in 64 KiB. The three
  endpoints that carry one token gain nothing from a larger body, so they keep the smallest cap. `/upload`'s cap cannot
  depend on the route, which is named inside the body.
- **If wrong:** A server with one `fileMetadata` route reads up to 256 KiB at `/upload` for every route. The Node
  adapter holds up to about 1 MiB per request before the handler refuses it, where it held 64 KiB.
- **Status:** in force.
- **Visible in:** `src/server/body-limit.ts`, `src/server/http.ts`, `src/server/handler.ts`, `src/node.ts`,
  `src/protocol/types.ts`.

### M14-F5: the upload token carries `fileMetadata` and may be deferred; its cap is 24 KiB

- **Decision:** `UploadTokenPayload` (still `v: 1`) gains `fileMetadata?: unknown`, the file's own validated metadata,
  and `deferred?: true`, a multipart token signed before the storage has the upload. A deferred token has `partSize`
  and no `uploadId`: every later call reads the upload id from the file's row, so the token never changes and
  `/sign`'s answer keeps its 1.0 shape. `MAX_TOKEN_LENGTH` rises from 16,384 to 24,576 characters.
- **Why:** 4 KiB of per-file metadata beside 2 KiB each of route metadata and authorize result, a 1,024-byte key and a
  255-character name come to about 15 KiB of base64url. Refreshing a deferred token would force the client to rewrite
  its resume record after the first `/sign`.
- **If wrong:** A 1.0.x server refuses a token over 16 KiB issued by a 1.1 instance beside it during a rolling deploy:
  turn `fileMetadata` on once every instance runs 1.1, as with any new option.
- **Status:** in force.
- **Visible in:** `src/server/token.ts`, `src/server/token.test.ts`.

### M14-F6: the wire additions

- **Decision:** `Endpoint` gains `"complete-batch"` (`CompleteBatchRequest { tokens }`,
  `CompleteBatchResponse { results }`, one `CompleteBatchItemResult` per token in request order); `FileDescriptor`
  gains `metadata?`; `FileTicket` gains `DeferredMultipartTicket` (`kind: "multipart-deferred"`, with `partSize` and
  `partCount` and no part URLs); `ErrorBody` gains `details?`. `RouteTypes` gains `fileMetadata?` and the entry exports
  `RouteFileMetadata`. `Jsonified` moves to `src/protocol/jsonified.ts`, a file move only.
- **Why:** A dedicated endpoint keeps `/complete` single-shaped and gives a 1.0.x server an unambiguous answer, `404
  NOT_FOUND`, on which a 1.1 client falls back to `/complete`. A server sends the deferred ticket only from a route
  that opted in.
- **If wrong:** A `switch` over `FileTicket["kind"]` without a `default` branch does not compile, which the stability
  guide asks for.
- **Status:** in force.
- **Visible in:** `src/protocol/types.ts`, `src/protocol/jsonified.ts`.

### M14-F7: `StorageDriver.peek`, an object's info and first bytes in one read

- **Decision:** `StorageDriver` gains the optional `peek(key, end)`: one `Range: bytes=0-<end>` GET that answers the
  object's info (as `head` reports it, without `checksumCrc64nvme`, with the size from `Content-Range`'s total) and the
  bytes. `null` for a missing object. An empty object answers `416` to any range, so the driver reads it with `head`.
  `r2()` and `s3()` implement it; a hand-written driver without it keeps working, since the server then calls `head`.
- **Why:** Verifying a single PUT and sniffing its first 4 KiB took a `HEAD` and a ranged `GET`: two Class B requests
  and two round trips per file. R2 answers a ranged GET with the metadata, the type and the total size
  (`r2-spike-findings.md`, Q13), and does not compress it ("HEAD and compression").
- **If wrong:** A storage whose ranged GET omits `Content-Range`, `ETag` or `Last-Modified` answers a non-retryable
  `STORAGE_ERROR` ("incomplete response") where `head` worked. The contract suite runs the case on every backend.
- **Status:** in force.
- **Visible in:** `src/storage/driver.ts`, `src/storage/s3/objects.ts`, `src/storage/lazy-driver.ts`,
  `src/testing/storage-contract/objects.ts`.

### M14-F8: the store's optional methods and columns

- **Decision:** `CloudropStore` extends `StoreBatch`, four optional methods: `getMany(ids)`,
  `claimBatch(ids, claim, now, leaseMs)` (rows locked in byte order of id), `completeBatch(items, claim, now)` (one
  usage write per owner, no `replace`) and `retryUntil(id, until, now)`. `NewFile` gains `fileMetadata?` and a record
  gains `fileMetadata?` and `confirmRetryUntil?`, all optional. A store with `retryUntil` also answers overdue rows
  from `stale({ kind: "expire" })`. The store also gains the optional readonly property
  `usageTracking?: "internal" | "external"`, by which it says who counts its owners' bytes (`M14-D6`). Without a method the server calls the per-file one; only
  `confirmationRetryWindowMs` needs `retryUntil` and answers `INVALID_CONFIG` without it.
- **Why:** An interface an app implements gains optional members only in a minor release (stability guide, tier 2).
- **If wrong:** A hand-written store that ignores `NewFile.fileMetadata` keeps no copy of it in the row; `onComplete`
  still gets the value, from the token.
- **Status:** in force.
- **Visible in:** `src/server/store-batch.ts`, `src/server/store.ts`, `src/server/file-record.ts`.

### M14-F9: new type parameters come last, and new context fields appear only when used

- **Decision:** `RoutePolicy`, `RouteCallbacks`, `Route`, `RouteFunction`, `route()`, `KeyContext`, `CompleteContext`
  and `AfterCompleteContext` each gain the per-file metadata as a type parameter appended after the existing ones, with
  a default. The context fields 1.1 adds (`fileMetadata`, `verifiedAttributes`, and `files` in `admit`) are not added
  to `ReservedName`. In the types, an authorize result's field of one of those names is left out of that context. At
  runtime `fileMetadata` is set only on a route with the schema, and `verifiedAttributes` only for a file whose
  `afterVerify` hooks answered at least one attribute. No plugin does so unasked: `contentChecks()` answers
  `detectedType` only with `reportType: true` (`M14-S3`), so installing it changes no route's context. `CompleteData` leaves a `CloudropError` out of what `onComplete` returns. `RoutePolicy` and
  `RouteCallbacks` move to files of their own.
- **Why:** An explicit type argument list written for 1.0 must keep compiling, and so must an authorize result that
  happens to use one of the names. A 1.0 route that spreads the rest of its context
  (`({ request, file, metadata, ...auth }) => auth`) must get the keys it always got: the first draft set
  `verifiedAttributes: {}` on every completion and changed that route's `data`, and the second still did so for every
  recognised file on a server with `contentChecks()`, which reported the type by default.
- **If wrong:** On a route that declares `fileMetadata`, an authorize result's own `fileMetadata` field is replaced in
  the context by the file's; rename the field.
- **Status:** in force.
- **Visible in:** `src/server/route-context.ts`, `src/server/route-callbacks.ts`, `src/server/route-policy.ts`,
  `src/server/route.ts`, `src/server/complete-steps.ts`, `src/server/upload-request.ts`.

### M14-F10: the plugin API changes (experimental, outside semver)

- **Decision:** `beforeUpload` may return a `ReadonlyMap` from a file's `id` to the error that file is refused with,
  besides one error for the whole request. `ServerHooks` gains `firstBytes`, how many of a file's first bytes
  `afterVerify` reads (1 to 4096), and `AfterVerifyContext` gains `firstBytes?`, set when the server read them while
  verifying, and `fileMetadata`. `afterVerify` may return `{ attributes }`, which `onComplete` receives as
  `verifiedAttributes`. `PluginFile` gains `fileMetadata?`. `AbortContext.reason` gains `"expired"`. The functions that
  run the hooks move to `src/server/plugin-hooks.ts`.
- **Why:** One `.exe` in a folder of 50 photos must refuse one file, not 50; a plugin that already read the first
  bytes should hand the route what it found instead of the route reading them again.
- **If wrong:** A plugin written for 1.0 keeps working: every addition is optional. The changelog names them, as the
  stability guide asks for the plugin API.
- **Status:** in force.
- **Visible in:** `src/server/plugins.ts`, `src/server/plugin-hooks.ts`.

### M14-F11: `onEvent`

- **Decision:** `createCloudrop({ onEvent })` receives a `CloudropServerEvent`: `upload.started`, `upload.completed`,
  `upload.complete_failed` (with the `stage` and whether it was `busy`), `upload.aborted` and
  `batch_complete.finished`. It is called through `emit`, which contains it as the logger is contained: a throw or a
  rejected promise is logged and dropped, and no answer waits for it. An event never carries a token, a signed URL or
  a credential.
- **Why:** An app that records why confirmations fail had to wrap the handler, the store and the logger to learn which
  file failed at which step.
- **If wrong:** A slow `onEvent` delays nothing; one that must not lose an event writes it somewhere durable itself.
- **Status:** in force.
- **Visible in:** `src/server/events.ts`, `src/server/config.ts`.

### M14-F12: the route's lifetimes and limits

- **Decision:** `RoutePolicy` gains `tokenTtlSeconds` (300 to 604,800, default 86,400), `urlTtlSeconds` (60 to 3,600,
  default 900), `confirmationRetryWindowMs` (1,000 to the token's life, default none), `maxFileMetadataBytes` (1 to
  4,096, default 2,048, only with `fileMetadata`) and `deferMultipart` (default false). `createCloudrop` gains
  `verifyConcurrency` (1 to 32, default 8). `confirmationRetryWindowMs`, `deferMultipart` and `afterCompleteBatch`
  need a store, as `owner` and `afterComplete` do. Each is checked at construction; a value outside its bounds is
  `INVALID_CONFIG` naming the option.
- **Why:** 7 days is the longest a storage signs a URL for; under 5 minutes a slow connection could not finish one
  part. The defaults are 1.0's constants, so a route that sets nothing behaves as before.
- **If wrong:** A rotated `secret` must be kept for the longest `tokenTtlSeconds` of any route, which the server guide
  now says.
- **Status:** in force.
- **Visible in:** `src/server/route-policy.ts`, `src/server/route-config.ts`, `src/server/store-config.ts`,
  `src/server/config-readers.ts`, `src/server/config.test.ts`.
