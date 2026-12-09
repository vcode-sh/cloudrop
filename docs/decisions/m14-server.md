# M14: 1.1.0, the server

Rulings for the server in 1.1.0: per-file metadata, `admit`, per-file plugin refusals, `onComplete` refusals,
`/complete-batch`, events, expiry and the confirmation retry window, `api.expireUpload`, deferred multipart and
`contentChecks()`. The shared contracts are in [m14-foundations.md](m14-foundations.md).

### M14-S1: each file's metadata is judged alone

- **Decision:** `/upload` validates every file's `metadata` with the route's `fileMetadata` schema: the depth check
  (32 levels), the schema, one `JSON.stringify`, then the cap `maxFileMetadataBytes`. A file that fails is refused
  alone with `INVALID_METADATA`, before its key is built, and the others go on; on a route without the schema a file
  that sends metadata is refused the same way. The schema's output reaches `prefix`, `key`, `admit` and the plugins'
  `beforeUpload`; the JSON taken once goes into the token and the row, and comes back in every completion callback and
  in `afterVerify`. A route without the schema gets none of the new keys (`M14-F9`).
- **Why:** One malformed file must not cost a batch of 50, and a schema's `toJSON` may answer differently each time it
  runs, so what is measured is what is signed.
- **If wrong:** A page that sends per-file metadata to a route without the schema loses those files; before 1.1 the
  field was ignored, and no 1.0.x client sends it.
- **Status:** in force.
- **Visible in:** `src/server/schema.ts`, `src/server/upload.ts`, `src/server/upload-request.ts`,
  `src/server/upload-file-metadata.test.ts`.

### M14-S2: admission runs in three steps, and each may refuse single files

- **Decision:** A file passes the route's own checks, then each plugin's `beforeUpload`, then the route's `admit`,
  and only then is anything reserved or signed. A plugin refuses files alone with a `Map` from id to error: they leave
  the request, so later plugins and `admit` never see them, and the plugins before it get `onAbort("rejected")` for
  them. `admit` answers one verdict per file (`"allow"` or a `CloudropError`) or one error for the whole request; a
  file it refuses is released on every plugin. Every refusal passes through `uploadRefusal`. Any other answer is the
  plugin's or the route's bug: a `TypeError` naming it, answered 500, after the plugins released the files with
  `"failed"`. `admit` is handed copies of the files. A refused file's ticket keeps the wait of a refusal such as
  `rateLimited()`, and the 200 answers the longest as `Retry-After`.
- **Why:** A type check must not consume an album's budget, so plugins run first; a domain quota admits a prefix of a
  batch and refuses its tail, which one verdict for the request cannot say.
- **If wrong:** Nothing is reserved while `admit` runs, so two requests can be admitted into one free place: the guide
  says to check again in `onComplete`.
- **Status:** in force.
- **Visible in:** `src/server/upload-admission.ts`, `src/server/plugin-hooks.ts`, `src/server/upload-admit.test.ts`.

### M14-S3: `contentChecks()` refuses the whole request at `/upload` unless asked, and reports the type only when asked

- **Decision:** `contentChecks()` gains two options, both checked at construction like `allow` and `deny`.
  `uploadRefusal?: "request" | "file"`, default `"request"`: a file sent as a refused type refuses the whole `/upload`
  with the error, message and `content` 1.0 answered; with `"file"` the plugin answers the map of `M14-S2`, so each
  such file is refused alone, with its own `content`, and the request's other files are signed. `reportType?: boolean`,
  default false: only with `true` does `afterVerify` answer `{ attributes: { detectedType } }` when the bytes show a
  known type, which `onComplete` receives as `verifiedAttributes`; without it `afterVerify` answers no attributes and
  the context has no `verifiedAttributes` key. In every mode the plugin declares `firstBytes: 4096`, reads
  `context.firstBytes` when the server provides them and `storage.getRange` otherwise.
- **Why:** The use of a shipped plugin is covered by semver ([stability](../guide/stability.md), "Three tiers"), and
  the 1.0 guide said "A refusal at `/upload` refuses the whole request": an app may rely on no file of such a request
  being signed. A route written for 1.0 as `({ request, file, metadata, ...auth }) => auth` must keep its `data` and
  stored `result` with the plugin installed (`M14-F9`), so the detected type cannot arrive by default. The per-file
  refusal stays worth having: one `.html` in a folder of 50 photos refuses all 50 otherwise, the wire already has a
  per-file refusal (`RejectedFile`), and the client already reads `error.content` from one.
- **If wrong:** An app that wants one file refused among many must set `uploadRefusal: "file"`, and one that wants the
  detected type `reportType: true`; neither arrives by upgrading. The first draft of 1.1 made both the default, on the
  reasoning that the plugin API is outside semver, which is true of writing a plugin and not of using this one.
- **Status:** in force.
- **Visible in:** `src/plugins/content-checks.ts`, `src/plugins/content-checks-upload.test.ts`,
  `src/plugins/content-checks-read.test.ts`.

### M14-S4: a single PUT is verified and sniffed in one storage request

- **Decision:** When a plugin declares `firstBytes` (1 to 4096, checked at construction), the storage has `peek` and
  the upload is a single PUT of at least one byte, `/complete` verifies it with `storage.peek(key, n - 1)` instead of
  `head`, `n` being the largest `firstBytes` of the plugins capped at the file's size, and hands the bytes to
  `afterVerify`. Otherwise it calls `head`, as before: a multipart upload, a file declared empty, a driver without
  `peek`. Reading the bytes adds nothing to what `onComplete` receives: `verifiedAttributes` is set only when an
  `afterVerify` answered `{ attributes }` for the file, which `contentChecks()` does only with `reportType: true`
  (`M14-S3`).
- **Why:** One Class B request and one round trip per file instead of two (`M14-F7`).
- **If wrong:** A storage read that fails while `contentChecks()` is installed now answers the retryable
  `STORAGE_ERROR` of a failed verification, where the plugin's own failed read answered the retryable `SERVER_ERROR`.
  The object is kept either way.
- **Status:** in force.
- **Visible in:** `src/server/complete-verify.ts`, `src/server/complete-steps.ts`, `src/server/config-readers.ts`,
  `src/plugins/content-checks-read.test.ts`.

### M14-S5: `onComplete` refuses a file by returning a `CloudropError`

- **Decision:** A `CloudropError` that `onComplete` returns, or an `onCompleteBatch` item's `{ ok: false, error }`, is
  rebuilt by `completeRefusal` and judged as an `afterVerify` refusal is. Not retryable: the transaction rolls back
  (under a lease the claim is released), then the row is claimed and ended `rejected` as for any refusal, the object
  is deleted, the plugins hear `onAbort("rejected")` and the client gets the error. Retryable, or a code `/complete`
  cannot send: the same rollback or release, the object and the row are kept, and the error is answered with its
  wait. A throw is unchanged. Without a store the object is deleted and the plugins told.
- **Why:** A place that filled up between `/upload` and `/complete` is a verdict on the file, not a server failure; a
  throw left the object stored and the client retrying for 24 hours.
- **If wrong:** Between the rollback and the claim that ends the row, another request may claim it and run
  `onComplete` again: that request's outcome stands, and this one answers what the row then says. Under a lease
  nothing `onComplete` wrote is rolled back, as the guide says. Outside a transaction (no store, or a store without
  one) `onComplete` may run again for a file an earlier run accepted: an answer lost on the way, a completion that
  could not be recorded, a lease that passed. A callback that then refuses, such as "album full" counting this very
  file, has the server delete the object of a file the app recorded. The behaviour stays, since a refusal must end the
  upload in every mode; the contract is the callback's, stated in its doc comment and in the server guide: look the
  file up by `file.id` first and answer what was answered before, ahead of any rule that could refuse. In a
  transaction, with writes through `tx`, no run that recorded the file is followed by another.
- **Status:** in force.
- **Visible in:** `src/server/complete-callbacks.ts`, `src/server/store-complete-attempt.ts`,
  `src/server/store-complete.ts`, `src/server/complete-refuse.test.ts`.

### M14-S6: `POST /complete-batch`

- **Decision:** The request is refused as a whole, with `INVALID_INPUT`, when `tokens` is not a list of 1 to 100, has
  more entries than the route's `maxFiles` (with `details: { limit, actual, unit: "files" }`; a `replace` route's
  limit is 1), names more than one route, mixes tokens with and without a row, or, with a store, has rows of more than
  one owner. Otherwise it answers 200 with one result per token in request order, each what `/complete` would answer:
  a token that does not verify fails alone, a token sent twice is completed once and answered twice, and the
  response's `Retry-After` is the longest wait of its items. Rows are read with `getMany` (else `get` per id, one after
  another), files are verified `verifyConcurrency` at a time with no connection held, and a storage driver that throws
  fails its file alone. On a route with `onCompleteBatch` the verified files complete in one transaction or lease:
  `claimBatch` (else `claim` per id in byte order), the callback once, `completeBatch` (else `complete` per item). In a
  transaction, when at least one file is accepted, refused items are ended `rejected` directly inside the committing
  transaction under the held claim so no post-commit release/re-claim race exists; when every claimed item is refused,
  the transaction rolls back so any writes the callback made through `tx` are undone, and the refused rows are then
  ended as in `M14-S5`. Refused objects are deleted in one deduplicated `deleteMany`. An outcome `{ ok: true }` without
  `data` is a result of `undefined`, sent as `null`, as when `onComplete` returns nothing. A throw, a wrong answer or a
  result over 16 KiB rolls the whole unit back and answers each claimed file a retryable `SERVER_ERROR`; so does a claim
  lost inside a transaction (leaving refused siblings' objects untouched). When no file is left to complete (every one
  was settled by its row or its verification) no transaction is opened and no row claimed. A `busy` row answers that
  file the busy error. Routes with neither `onComplete` nor `onCompleteBatch` (and not `replace`) also take this single
  batch unit (`claimBatch` + `completeBatch` in one transaction). Routes with only `onComplete`, and `replace` routes,
  complete each verified file as `/complete` does, in request order. Tokens without rows run the same pipeline on the
  bucket alone.
- **Why:** 50 round trips, transactions and container locks become one, and one file's refusal must not undo its 49
  siblings. `completeBatch` has no `replace`, so a replacing route keeps the single path, which deletes the previous
  file.
- **If wrong:** A client that batches more tokens than the route's `maxFiles` gets the limit as data and must split.
- **Status:** in force.
- **Visible in:** `src/server/complete-batch.ts`, `src/server/store-complete-batch.ts`,
  `src/server/store-complete-unit.ts`, `src/server/complete-batch.test.ts`, `src/server/store-complete-batch.test.ts`,
  `src/server/store-complete-unit.test.ts`.

### M14-S7: each endpoint calls its own callback when a route has both

- **Decision:** `/complete` calls `onComplete` and `afterComplete`; `/complete-batch` calls `onCompleteBatch` and
  `afterCompleteBatch`. A route with only the batch callback gets a single `/complete` as a batch of one, and a route
  with only the per-file callback gets a batch file by file; `afterCompleteBatch` then still runs once, with every file
  the request completed.
- **Why:** An app adopts batching by adding one callback, and a 1.0.x client that still calls `/complete` keeps
  working on that route.
- **If wrong:** A route with both must keep them equivalent: which one runs depends on the client's endpoint.
- **Status:** in force.
- **Visible in:** `src/server/complete-callbacks.ts`, `src/server/store-complete.ts`.

### M14-S8: where events come from

- **Decision:** `upload.started` is emitted for an `/upload` answered with tickets, never for one refused as a whole.
  `upload.aborted` is emitted once per file whose upload ended without a file: at an `/upload` answered with tickets,
  each file a plugin or `admit` refused alone, the store's quota refused or the storage could not start; a file
  refused at `/complete`; an `/abort`; an expiry by a request, `api.expireUpload` or the sweep, which emits it with
  `"expired"` for every pending row it ends. An `/upload` refused as a whole emits none, also when a plugin or `admit`
  refused it, or threw, after earlier plugins had accepted the files: those plugins hear `onAbort`, and no event
  follows it. Each `/complete` and each file of a batch emits
  `upload.completed` or `upload.complete_failed`. The stage is where the failure arose: `token`, `row` (the row
  settled it, a live claim included), `verify`, `after_verify`, `claim`, `on_complete` (the callbacks, a replacing
  `onDelete` and a result no row keeps) and `store` (a store call that threw, with its `cause`). A token that did not
  verify reports `route: ""` and `fileId: null`. The stage, `busy` and the cause travel on the error object under a
  registered symbol, as its wait does, never in what is sent.
- **Why:** The endpoint that answers is the one place that sees every outcome, and the step that failed is the one
  place that knows why.
- **If wrong:** An app that counts refused `/upload` requests reads them from its own `authorize`, `admit` and
  plugins: `onAbort` and `upload.aborted` do not pair one to one.
- **Status:** in force.
- **Visible in:** `src/server/events.ts`, `src/server/complete.ts`, `src/server/upload.ts`,
  `src/server/events.test.ts`.

### M14-S9: lifetimes come from the route

- **Decision:** A token's `exp` is now plus the route's `tokenTtlSeconds`. A URL signed at `/upload` or `/sign` lives
  `min(urlTtlSeconds, exp - margin - now)` with `margin = min(urlTtlSeconds, floor(tokenTtlSeconds / 2))`, the route
  being read from the token. The sweep, `deleteFile` and erasure call a row's bucket check final one URL life of its
  route after the row left pending, and the longest a route can set (3,600 s) for a row whose route is gone. The
  defaults are 1.0's constants.
- **Why:** A token of 5 minutes cannot end its last URL 15 minutes before itself.
- **If wrong:** A route whose `urlTtlSeconds` is lowered while URLs signed under the longer one are live may have a
  row marked cleaned up to that difference early.
- **Status:** in force.
- **Visible in:** `src/server/presign.ts`, `src/server/leftovers.ts`, `src/server/sign.test.ts`.

### M14-S10: the confirmation retry window

- **Decision:** On a route with `confirmationRetryWindowMs`, every failed completion attempt that leaves the row open
  records `store.retryUntil(id, now + window, now)`; the store keeps the first. All failures count, `NOT_UPLOADED` and
  `PARTS_MISSING` included, except `busy`. A replay and a failure before the row is read record nothing. A
  `/complete`, `/complete-batch`, or `/sign` that finds a `pending` row whose deadline is strictly past refuses it
  with `UPLOAD_EXPIRED` (`/complete` and `/complete-batch` also end it `expired`, abort its multipart upload, delete
  its own object, and tell plugins `onAbort("expired")` with the token's authorize snapshot). The sweep ends the
  overdue rows `stale` answers, one grace after
  the deadline, and tells the plugins with `auth: null`; at a token's own expiry it tells no plugin, as in 1.0.
- **Why:** The window bounds how long a file that cannot be confirmed holds quota. Counting every failure matches the
  option's words and what the pilot app recorded by hand.
- **If wrong:** A window shorter than a parts repair expires an upload the client was still fixing. A `completing`
  row past its lease is not expired by a request: it is claimed again, and expires once that attempt hands it back.
- **Status:** in force.
- **Visible in:** `src/server/store-complete.ts`, `src/server/store-expire.ts`, `src/server/sign.ts`,
  `src/server/sweep.ts`, `src/server/store-expire.test.ts`.

### M14-S11: `api.expireUpload(id)`, and `onAbort` without a token

- **Decision:** `api.expireUpload(id)` ends a `pending` row as `M14-S10` does and answers `{ id, expired }`, `expired`
  being whether this call ended it; any other row, and no row, answer `false`. Without a store it answers
  `INVALID_CONFIG`. `AbortContext.auth` is typed `| null`: `api.expireUpload` and the sweep have the row, which keeps
  no authorize snapshot, so they pass `null`.
- **Why:** An app knows an upload is dead before its token does. A fabricated `auth` would break a plugin that reads
  it more quietly than `null` does.
- **If wrong:** A typed plugin that reads `auth` in `onAbort` no longer compiles until it handles `null`; the plugin
  API is outside semver.
- **Status:** in force.
- **Visible in:** `src/server/store-api.ts`, `src/server/store-expire.ts`, `src/server/plugins.ts`.

### M14-S12: deferred multipart uploads

- **Decision:** On a route with `deferMultipart`, `/upload` plans the parts, writes the row without an upload id and
  signs a token with `partSize` and `deferred: true`. The first `/sign` creates the upload and records it with
  `store.attach`; when `attach` answers false it aborts the upload it created and signs for the id the row holds, or
  answers `UPLOAD_EXPIRED` when the row is no longer pending. When `attach` throws, its write may have landed: the row
  is read again, and the new upload is aborted only when the row does not hold its id; when the row cannot be read
  either, the upload is kept, for the sweep to end with the row, and the answer is the retryable store error. The
  signing time is checked before the upload is created, so a `/sign` in the token's last margin answers
  `UPLOAD_EXPIRED` and opens nothing. `/sign`, `/complete`, `/complete-batch` and `/abort`
  read the upload id from the row. A `/complete` before any `/sign` answers `NOT_UPLOADED` without a storage request.
  A deferred token on a server without the row answers `INVALID_TOKEN`.
- **Why:** A queue of hundreds of large files opened hundreds of uploads it might never use; the token never changes,
  so the client's resume record needs no rewrite (`M14-F5`).
- **If wrong:** An upload created by a `/sign` whose abort after a lost race also fails stays open until the bucket's
  lifecycle rule removes it; the failure is logged.
- **Status:** in force.
- **Visible in:** `src/server/upload.ts`, `src/server/store-upload.ts`, `src/server/sign.ts`,
  `src/server/upload-deferred.test.ts`.
