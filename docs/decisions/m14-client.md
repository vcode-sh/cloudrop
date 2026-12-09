# M14: 1.1.0, the client

Rulings for `cloudrop/client`, `cloudrop/react` and `cloudrop/persistence` in 1.1.0: the pre-upload pipeline, batched
completion, resumable metadata and filters, file sources, the pool's ceiling and the helpers. The shared contracts are
in [m14-foundations.md](m14-foundations.md).

Every entry here is additive under [stability.md](../guide/stability.md): a 1.1.0 client works with a 1.0.x server, a
page written for 1.0 behaves as it did until it sets a new option, and the records 1.0 kept in IndexedDB are read as
they were.

### M14-C1: a listed upload carries its metadata, never its token

- **Decision:** `ResumableUpload` gains `metadata` and, when the file had its own, `fileMetadata`, typed from the
  route's schemas as JSON keeps them (`Jsonified`, `undefined` where none was sent). The token, the key and the
  fingerprint stay out, as `M3-U77` ruled. The values are the listing's own copies: IndexedDB hands out a structured
  clone on every read, so nothing more is cloned or frozen. `resume()`, `discard()` and the hooks take a listing with
  or without `metadata`.
- **Why:** An app with one route for many containers (posts, albums) could not tell which unfinished upload belongs to
  the page it shows, and one opened cloudrop's database to find out. A page that kept a 1.0 listing, which had seven
  fields, must still pass it to `resume()`.
- **If wrong:** A listing typed by hand as `ResumableUpload` now needs `metadata`; one passed to `resume()` or
  `discard()` does not.
- **Status:** in force.
- **Visible in:** `src/client/types.ts`, `src/client/resumable.ts`, `src/client/forget.test.ts`.

### M14-C2: `where` filters the list; a filter that throws leaves that upload out

- **Decision:** `resumable(route?, { where })` lists the uploads `where` answers a truthy value for. A `where` that
  throws for one upload leaves that upload out and the others listed; a filter that is not `{ where: function }`
  answers `INVALID_INPUT` before anything is read. `where` receives the whole listed upload, `hasLocalSource`
  included, which is set before the filter runs: a superset of the specification's `{ metadata, fileMetadata, route }`.
  `useResumable(route?, { where })` applies the latest render's `where` during render, on the list already read, and
  returns the same array while the same uploads pass.
- **Why:** A record another version wrote, or one saved without metadata, makes `upload.metadata.postId` throw:
  answering an error would hide every other upload behind one odd record, and a rejection nobody handles would leave
  the hook empty for good. Filtering in render changes the list in the render that changes the filter, without a read
  of IndexedDB, and an inline arrow function, new on every render, must not hand effects a new array each time.
- **If wrong:** A bug in an app's `where` shows as a shorter list, not as an error. With a source store, `resumable()`
  and the hook ask the store about every upload of the route, also those `where` then leaves out.
- **Status:** in force.
- **Visible in:** `src/client/resumable.ts`, `src/react/use-resumable.ts`, `src/client/forget.test.ts`,
  `src/client/sources.test.ts`, `src/react/use-resumable.test.ts`.

### M14-C3: a file's own metadata travels as `{ file, metadata }`

- **Decision:** `start()` and `upload()` take, in a list, `{ file, metadata }` objects beside `File`s. The metadata is
  sent as the descriptor's `metadata`, must be JSON data (checked before any request, as the route's metadata is), is
  kept in the upload's record as the optional `fileMetadata`, and is sent again when a resumed upload starts over. Its
  type is the route's `fileMetadata` input; a client created without the server's type takes anything.
- **Why:** The record must hold it: a resume that starts over asks `/upload` again and has only the record.
  `RouteFileMetadata` answers `undefined` for the untyped default, which would forbid per-file metadata to plain
  JavaScript and to `createCloudropClient()` without a type argument.
- **If wrong:** A single `{ file, metadata }` outside a list is refused as no `File`: the types say list.
  `FileMetadataOf` exists only until `RouteFileMetadata` itself answers `unknown` for an untyped server.
- **Status:** in force.
- **Visible in:** `src/client/upload-options.ts`, `src/client/arguments.ts`, `src/client/persist.ts`,
  `src/client/types.ts`, `src/client/prepare.test.ts`, `src/client/sources.test.ts`.

### M14-C4: `prepareFile` runs before `/upload`, and its failure is one file's

- **Decision:** `prepareFile(file, { index, total, signal })` runs once per file, `prepareConcurrency` (1 to 32,
  default 4) at a time across the job, and may answer another `File`, the file's metadata, or a skip. A file is
  `preparing` from `start()` until its chunk's `/upload` is asked, also while it waits for its turn. A throw, a
  rejection or an answer of another shape fails that file only: a `CloudropError` as thrown, anything else as
  `INVALID_INPUT` with the thrown value as `cause`. `retry()` runs again the steps a file did not pass: `prepareFile`
  never for a file it passed, also when `beforeStart` then failed that file, since it would run on its own output. A
  retried file belongs to the retry's chunk from the moment `retry()` is called: the chunk it failed in, which may
  still prepare its other files, no longer asks for it. `pause()` of a preparing file lets the steps finish and holds
  the file before its first `PUT`; `abort()` ends it at once and fires the `signal`. Each step is raced with the
  signal it was given, `prepareFile` with its file's and `beforeStart` with the job's: once it fires, the file or the
  job ends without waiting for the step, the `prepareFile` turn is free for the next file, and what the step answers
  later is dropped. `resume()` runs no step: it compares the picked file with the prepared one, so an app that
  replaces files passes the picked file through the same step first, or keeps the files (`M14-C13`).
- **Why:** `INVALID_INPUT` needs no new error code and is not retryable, which stops the client's own retries; the
  app's function knows better and may throw the code it wants. One status for waiting and running keeps a file from
  flipping between `queued` and `preparing` while a job of 1,500 files is prepared chunk by chunk. Without the
  chunk's ownership a file retried while its first chunk still prepared was asked for by both chunks: two `/upload`
  entries, two objects and `onComplete` twice. A function that ignores its `signal` held `done`, `upload()` and
  `close()` for as long as it ran.
- **If wrong:** An app cannot tell a file whose `prepareFile` runs from one that waits for it; its own function knows.
  A `prepareFile` that ignores its signal goes on running behind the file that ended, beyond `prepareConcurrency`. A
  `beforeStart` that never answers still holds the files of its chunk that were cancelled one by one, until the job
  is aborted. A `prepareFile` that builds a new `File` without the original's `lastModified` makes the upload
  impossible to resume with a picked file.
- **Status:** in force.
- **Visible in:** `src/client/prepare.ts`, `src/client/entry.ts`, `src/client/prepare.test.ts`.

### M14-C5: `chunkSize` streams a job, and `beforeStart` runs once per chunk

- **Decision:** With `chunkSize`, a job's files go in chunks, each through `prepareFile`, `beforeStart` and its own
  `/upload`, inside one `UploadJob`. `chunkConcurrency` (1 to 6, default 2) chunks are at a time between their first
  `prepareFile` and their `/upload`'s answer; their `PUT`s are the pool's. `beforeStart({ files, signal })` gets the
  files of the chunk that are still to be sent and answers one entry per file or nothing; its throw, an answer of
  another length, or an invalid entry (including an empty `skip.reason`) fails every file of the chunk without
  mutating earlier files. A retry of several files goes through the same chunks. `done` answers
  `data: null` only when one `/upload` asked for every file of the job and was refused. When a chunk's `/upload` is
  refused as a whole with an error that is not retryable and is not about that request's size (`TOO_MANY_FILES`,
  `BODY_TOO_LARGE`), the refusal holds for the job: the files of the chunks not yet asked, of that `start()` or
  `retry()`, fail with it, neither prepared nor asked for. A chunk already asked gets its own answer, and files
  already uploading go on.
- **Why:** The first photos of a gallery upload within the first round trip instead of after 1,500 files were hashed.
  A chunk's refusal is its files' error, since the other chunks go on. A signed-out user's job of 30 chunks asked
  `/upload` 30 times for the same `401`, after preparing every file.
- **If wrong:** A `chunkSize` over the route's `maxFiles` has every chunk refused with `TOO_MANY_FILES`: the client
  does not know the route's limit before it asks. A refusal for good that only one chunk would have met, such as a
  quota its files alone pass, also ends the chunks behind it; `retry()` asks for them.
- **Status:** in force.
- **Visible in:** `src/client/prepare.ts`, `src/client/arguments.ts`, `src/client/prepare.test.ts`.

### M14-C6: a skipped file is final, is no error of the job, and still has an `error` to read

- **Decision:** A file `prepareFile` or `beforeStart` skips ends `skipped`: never sent, with `skip: { reason, data }`
  on its snapshot and its outcome. Its outcome and snapshot also carry `error`, `ABORTED` with `details.reason`
  `"skipped"`. The job's `error` is the first file that ended failed or aborted, never a skipped one; `totals.skipped`
  counts them and they are left out of the bytes, as failed and aborted files are. `upload(route, file)` of a skipped
  file answers that error. In React a skipped file calls neither `onUploaded` nor `onError`, and `clear()` removes a
  job whose files ended done, aborted or skipped.
- **Why:** An outcome without `error` would have broken every `else` branch written for 1.0 (`outcome.error.message`),
  the guide's own example among them, at compile time. A duplicate an app skipped on purpose must not make `if
  (error)` show a failure.
- **If wrong:** A page that renders `file.error` for every file shows the skip's message; it reads `status` first, as
  for `aborted`.
- **Status:** in force.
- **Visible in:** `src/client/types.ts`, `src/client/entry.ts`, `src/client/job-run.ts`, `src/client/job-snapshot.ts`,
  `src/react/upload-store.ts`, `src/react/job-tracker.ts`.

### M14-C7: an `/upload` the server finds too large is asked again in pieces

- **Decision:** On `413 BODY_TOO_LARGE` for an `/upload` of two or more files, the client asks for the same files in
  pieces: enough to fit `error.details.limit` with one piece to spare, or two halves when the answer names no limit,
  each cut again while it is still too large. Each piece has its own idempotency key, the ask's key with `-0`, `-1`
  and so on. A piece that fails as a whole fails its files with that error, and they ask again one by one as any
  refused file does. One file whose request is too large fails with `BODY_TOO_LARGE`.
- **Why:** The server reads nothing of a body over its cap, so nothing is reserved and asking again is safe. The cap
  is the server's setting, 64 KiB to 1 MiB, which the client learns only from the refusal. Two asks under one key
  would end each other's rows (`M5-T104`).
- **If wrong:** After a piece whose answer was lost, the rows it reserved wait for the sweep: no later ask carries
  that piece's key.
- **Status:** superseded on 2026-12-09, before any release carried it, by the review of the client. An `/upload`
  answered `413 BODY_TOO_LARGE` fails as in 1.0.1: `done` answers `{ data: null, error }`, the error now with the
  server's `details.limit` (`M14-C18`), and the client asks nothing more for it. `chunkSize` (`M14-C5`) is how an app
  sends a job too large for one request. Three reasons: the split changed what a 1.0 app gets from the same call,
  uploaded files where it handled `BODY_TOO_LARGE` with `data: null`, which [stability.md](../guide/stability.md)
  allows only behind a new option; it went beyond the specification; and a piece whose answer was lost left the rows
  it reserved to the sweep, as "If wrong" says. The batch call's own handling of `413` and of the files limit
  (`M14-C9`) stays.
- **Visible in:** `src/client/endpoints.ts`, `src/client/prepare.test.ts` (the `413` fails the job, after one request).

### M14-C8: `batchComplete` confirms files through a buffer per route

- **Decision:** With `batchComplete` (default off), a file whose bytes are sent waits in a buffer of its route. The
  buffer is sent as one `/complete-batch` when it holds `maxBatchSize` files (default 32, at most 100), when a file
  has waited `flushDelayMs` (default 1500; 0 to 60,000, as `firstFlushDelayMs`, anything else is `INVALID_CONFIG`),
  and at once when every file of some job is in a buffer, in a call or settled. A job's first batch uses
  `firstFlushSize` and `firstFlushDelayMs` when given. Calls of one route may overlap. Each file gets the answer for
  its own token, so repairs, retries, waits and doubts are those of `/complete`; a call that fails as a whole is every
  file's failure. A file cancelled while it waits leaves the buffer and ends aborted with its `/abort`; one whose call
  left is not cut off. On `404 NOT_FOUND` the files of that call, those cancelled meanwhile left out, the files
  waiting in any buffer, at once, and every later file of the client go through `/complete`. When the server is on
  another origin than the page, and until some `/complete-batch` call of the client has had an HTTP answer, a call
  that was actually sent and ends `NETWORK_ERROR` (not a local `headers()` or `account()` throw) is read as that 404
  for its own files: each asks `/complete`, keeping the doubt that the call completed it, and the first of those
  `/complete` calls that gets an HTTP answer switches the client to `/complete` for good, as the 404 does. On `400
  INVALID_INPUT` without a limit for a call of several files, which the server answers before anything ran (tokens of
  two owners, some with a row in the store and some without), each file of that call asks `/complete` for itself. A
  result the client cannot read, such as one of a `kind` a newer server added, is that file's unreadable answer
  (`SERVER_ERROR`, the file kept); only a `results` list of another length makes the whole answer unreadable, which
  fails every file of the call and aborts none.
- **Why:** The spec's `ConfirmBuffer` fenced a cleared buffer with a generation number; here one file cancels, not the
  buffer, so each file carries the flag. Waiting out the delay when nothing more can arrive would add 1.5 s to every
  small job. A 1.0 server answers 404 to any unknown endpoint, and so does a wrong `basePath`, for which `/complete`
  answers the same. But 1.0.1 sends that 404 without CORS headers, so a page on another origin has its preflight for
  `/complete-batch` fail and sees `NETWORK_ERROR`, never `NOT_FOUND`: read as a failure of the network, the batch
  repeated for good and no file completed. A network that is down fails the `/complete` calls too, and changes
  nothing. On the page's own origin, and without a page, no preflight exists and the 404 is read as one, so there a
  call without an answer is sent again as a batch: the chaos lane caught the first version, which read every lost
  answer of a first batch as the missing endpoint and ended batching for the client's life after one reset. Files left
  waiting out `flushDelayMs` after the fallback would be the only ones of the client still
  delayed. A delay over 24.8 days overflows `setTimeout`, which then fires at once, and a file that waits a minute
  for its batch serves no page.
- **If wrong:** A file retried after a failed call arrives alone and is sent once the files of its job are back or the
  delay passed. A client whose first batch call met an outage that ended before its `/complete` calls left stops
  batching against a 1.1 server, until the page reloads; so does a page that met a 1.0 instance during a rolling deploy.
  In an outage that began before any batch call was answered, each attempt costs the batch call and one `/complete` per
  file. (When the last active peer of a job fails, cancels, or is skipped, `job.ts` notifies `confirm.drain`, so waiting
  files flush immediately rather than waiting out `flushDelayMs`.)
- **Status:** in force.
- **Visible in:** `src/client/confirm.ts`, `src/client/answers.ts`, `src/client/upload.ts`, `src/client/options.ts`,
  `src/client/confirm.test.ts`, `src/client/confirm-fallback.test.ts`, `src/client.test.ts`.

### M14-C9: a batch keeps to the server's limits, its own count first

- **Decision:** A batch's JSON body stays under 256 KiB (`LARGE_BODY_BYTES`), counted from the tokens' lengths; one
  token alone is always sent. When the server answers `BODY_TOO_LARGE` the budget becomes `details.limit`, or half the
  refused body without one; when an `INVALID_INPUT` or `TOO_MANY_FILES` refusal's `details` name a limit in `files`
  below what was sent, as the server does for a route's `maxFiles`, that becomes the route's batch size (domain errors
  such as `QUOTA_EXCEEDED` never trigger shrinking). Either way the same files are sent again at once
  in calls that fit, and only when the limit makes the call smaller.
- **Why:** Tokens carry the route's and the file's metadata and reach several KiB, so 32 of them can pass a cap that
  100 small ones do not. `maxBatchSize` defaults to 32 and a route's `maxFiles` to 10: the client cannot know the
  route's limit before the server names it.
- **If wrong:** The first batch of each route over its `maxFiles` costs one refused round trip. A server with
  `maxBodyBytes` under 256 KiB costs one more.
- **Status:** in force.
- **Visible in:** `src/client/confirm.ts`, `src/client/confirm-fallback.test.ts`.

### M14-C10: the pool grows to 12, past 8 only on a fed link

- **Decision:** `concurrency: "auto"` grows to 12 slots instead of 8. From 8 slots on it adds one only when the closed
  window carried at least 128 bytes per millisecond per slot, about 1 Mbit/s each. A number may be 1 to 32, and `{
  start, max }`, each 1 to 32, sizes the pool the same way between the app's bounds, without that condition. Halving
  is unchanged.
- **Why:** Many small files are mostly round trips, which more connections hide. The pool grows on any 10 % rise
  between two windows and shrinks only on an error, so on a slow link noise alone walks it to its ceiling: with 12
  that would split a 1 Mbit/s uplink into parts that each take longer and lose more to a dropped connection. Below the
  condition `"auto"` behaves as in 1.0, which the 1.0 test still shows.
- **If wrong:** The threshold is chosen, not measured: a link between 8 and 12 Mbit/s stays at 8 to 11 slots.
- **Status:** in force.
- **Visible in:** `src/client/pool.ts`, `src/client/options.ts`, `src/client/pool.test.ts`.

### M14-C11: a deferred multipart ticket is a multipart one whose first `/sign` waits for the pool

- **Decision:** The client reads a `multipart-deferred` ticket as a multipart ticket without URLs and marks it. Every
  part is signed through `/sign`. Until one `/sign` has answered, a `/sign` first takes a slot of the pool, in the
  place of the file's first `PUT`, and holds it for the call. The token is the ticket's for `/sign`, `/complete` and
  `/abort`. The record is a multipart record. Resumed before any `/sign` created the upload, it gets `NOT_UPLOADED`
  from the resume's first `/complete`, which is read as every part missing, so the parts go in one round.
- **Why:** Each file's parts are signed when its run starts, which for a queue of 300 files is at once: without the
  slot every one would open its upload in the storage in the first second, which the route deferred to avoid.
- **If wrong:** A `/sign` gives its slot back before the file's `PUT` asks for one, so the next file's `/sign` can
  pass first: the storage holds at most one upload more per slot than the pool is sending.
- **Status:** in force.
- **Visible in:** `src/client/answers.ts`, `src/client/sender.ts`, `src/client/deferred.test.ts`.

### M14-C12: `credentials`

- **Decision:** `createCloudropClient({ credentials })` sets the `credentials` of every request to the upload server:
  `"include"` (the default, 1.0's fixed value), `"same-origin"` or `"omit"`. Any other value is `INVALID_CONFIG`.
- **Why:** An app that signs in with `headers` alone, in a web view or behind a QR-code session, should not need
  `Access-Control-Allow-Credentials` nor trip a browser's third-party cookie rules.
- **If wrong:** None known.
- **Status:** in force.
- **Visible in:** `src/client/post.ts`, `src/client/options.ts`, `src/client/endpoints-headers.test.ts`.

### M14-C13: a source store keeps the files, and never fails an upload

- **Decision:** `persist.sources` takes a `FileSourceStore` (`put`, `get`, `remove`, `clear`, and optional `has`, each
  scoped by the client's namespace). The client calls `put` once an upload's record is made, `remove` when the page gives the upload
  up (done, cancelled, replaced), on `discard()` and when a record is deleted as expired, and `clear` on `forget()`
  and at the end of `close({ abort: true })`. Calls run one after another, so a `remove` never passes its `put`, and a
  call that throws or rejects is dropped. A call that has not settled after 10 seconds is no longer waited for: the
  next one runs, and the late call ends by itself, its failure dropped too. An upload that ends while its `put` still
  waits in the queue is never written, and gets no `remove`. `resumable()` sets `hasLocalSource` from `has` when the
  store provides it (avoiding full Blob reads) and falls back to `get`.
  `resume(upload)` without a file reads the kept one, which passes `isSameFile` like a picked file; without one it
  fails `INVALID_INPUT` with `details.reason` `"no_local_source"` before any request, and a kept file that fails the
  check is removed from the store and answers the same error, so the page asks for a pick. Without records
  (persistence off, no Web Locks) the store is never called. `createCloudropClient` answers `INVALID_CONFIG` for
  `persist.sources` on a client that keeps records and was given neither a `namespace` nor an `account` that is a
  string.
- **Why:** A phone's browser that reloads a tab must not ask for 40 photos again. At sign-out no photo of the user may
  stay on a shared device, also of an upload the page did not hold. The store is the app's code or the browser's
  quota: neither may fail a file whose bytes are on their way, and a call of it that never settles must not hold
  `forget()` and `close({ abort: true })`, the sign-out calls, behind it. Ten seconds is what an `/abort` may take,
  which `close()` waits for as well. Under the namespace `""`, which every client without one shares, the browser's
  next user could resume an upload from a file they never picked. A kept file that is not the upload's stayed listed
  as available, and each `resume(upload)` failed the same way. A job of many small files wrote each file after its
  upload had ended, only to remove it.
- **If wrong:** A `get` behind a slow `put` of a large file delays `resumable()`. `close({ abort: true })` drops the
  files of uploads whose records stay until `forget()`: they then resume with a picked file. A `put` that takes over
  10 seconds is passed by what was queued behind it: a `remove` or a sign-out's `clear` that passes it leaves the
  file in the store until the store's own limits or a later `forget()` drop it, and a `get` that passes it answers no
  file. A store whose every call hangs still costs 10 seconds per call queued. An app that passes `namespace: ""` on
  purpose is not refused.
- **Status:** in force.
- **Visible in:** `src/client/sources.ts`, `src/client/persist.ts`, `src/client/resumable.ts`, `src/client/resume.ts`,
  `src/client/close.ts`, `src/client/options.ts`, `src/client/sources.test.ts`, `src/client.test.ts`.

### M14-C14: a kept single PUT is a record of kind `single`, which a 1.0 client deletes

- **Decision:** With `persist.includeSingle`, an upload sent in one `PUT` is locked and recorded as a multipart one
  is, with `kind: "single"` and a plan of 0 parts (`partSize: 0`, `partCount: 0`); a multipart record has no `kind`,
  as in 1.0, and gains only the optional `fileMetadata`. The database stays version 1. A resumed single `PUT` asks
  `/complete` first; `NOT_UPLOADED` then means its one part is missing, so the client asks `/sign` for a URL, sends
  the file and completes, under the same ticket. Whether a ticket is kept for a resume (at `pagehide`, after
  `close()`, after a retryable failure of `upload()`) now follows the record, not the ticket's kind, with one
  exception: a single `PUT` the bucket stored. The page that gives that one up sends its `/abort` and deletes its
  record, as for a single `PUT` it keeps no record of, in 1.0 and now; a single `PUT` that has not landed keeps its
  record and sends none. A resumed one keeps its record until its first `/complete` has said what the bucket holds.
  The store sweeps expired records of every namespace on a client's first `save()` and on each `list()`, no longer
  on every `save()`; an expired record is never listed.
- **Why:** A 1.0 client rebuilds every record as a multipart ticket (`{ ...record, kind: "multipart" }`) and would
  send a single `PUT`'s token to `/sign` with part numbers. With a plan of 0 parts its own check (`isPartPlan`) fails,
  and it deletes the record as any it cannot use: run against 1.0.1's `records.ts` on 2026-12-09, a `single` record
  was deleted on the first read and a 1.1 multipart record with `fileMetadata` was listed. "Keep the record, send no
  `/abort`" was written for parts, which the bucket's lifecycle rule removes when nobody resumes them; no rule
  removes a stored object, so one given up that way stayed in the bucket for good. With a record per small file,
  reading every record on every save made a job of n files read n² records.
- **If wrong:** While a tab still runs 1.0, the single-`PUT` records of the origin are deleted whenever that tab reads
  or writes the store: those uploads cannot resume and are uploaded again. Their kept files stay in the source store
  until its own limits or `forget()` drop them. A tab that dies between a single `PUT` and its `/complete` leaves the
  record, and `forget()` or `discard()` of it leave the object, as 1.0 left it: the record does not say whether the
  `PUT` landed, and an `/abort` that deleted a stored object could delete a completed file. A record that expires
  while a client lives stays on disk until the next `list()` or the next page.
- **Status:** in force.
- **Visible in:** `src/client/records.ts`, `src/client/persist.ts`, `src/client/resume.ts`, `src/client/upload.ts`,
  `src/client/file-run.ts`, `src/client/close.ts`, `src/client/sources.test.ts`, `src/client/records.test.ts`.

### M14-C15: `createStableEtaEstimator`

- **Decision:** `createStableEtaEstimator({ now? })` answers `{ etaSeconds, stalled }` from `update(snapshot)`, which
  takes a job's snapshot or what `useUpload` returns. It uses the constants of the spec's Section 3.4: no estimate
  before 3.5 s and 2 % of the bytes; one speed sample per 350 ms, averaged with a weight of 0.16; the estimate changes
  at most every 1.8 s, goes down freely and up only after being over 1.35 times the shown one for 6 s; no byte for 6 s
  is a stall. It differs from its model in three ways: it answers a number, not a sentence; while no file is
  `uploading` it answers `null` and no stall, and that time is no sample; and `stalled` is also reported during the
  warm-up. It answers 0 only for a job that is through: once no byte is left it answers `null` for a view without a
  counted file (an empty one, or one whose files were all cancelled, skipped or failed) and while a failed file is
  left. `cloudrop/client` exports it and `createCloudropClient` does not import it.
- **Why:** Wording and rounding are the app's, in its users' language. A paused job is not a slow connection. The
  clock is injected so a test needs no fake timers. A snapshot's totals leave out failed, aborted and skipped files,
  so 0 bytes left of 0 read as "0 seconds left" on a page that had nothing on its way.
- **If wrong:** The estimate does not count down between two changes; an app that wants seconds ticking interpolates
  itself.
- **Status:** in force.
- **Visible in:** `src/client/eta.ts`, `src/client/eta.test.ts`.

### M14-C16: `createInvalidationCoalescer`

- **Decision:** `createInvalidationCoalescer({ delayMs = 5000, run })` answers `schedule(...keys)`, `flush()` and
  `cancel()`. The first `schedule` starts one wait of `delayMs`; `run` then gets every key scheduled since the last
  run, each once, in the order first asked. A `run` that returns a promise is waited for, and what is scheduled
  meanwhile starts the next wait when it settles. `delayMs: 0` runs at once. A failure of a run the timer started is
  thrown again in a task, as a listener's is (`M3-U8`).
- **Why:** A list refetched for each of 50 files a second passes an API's read limit; keys let one coalescer cover the
  photo list and the quota.
- **If wrong:** None known.
- **Status:** in force.
- **Visible in:** `src/client/coalescer.ts`, `src/client/coalescer.test.ts`.

### M14-C17: `cloudrop/persistence` and `indexedDbBlobStore`

- **Decision:** The new entry `cloudrop/persistence` exports `indexedDbBlobStore({ maxTotalBytes, maxFileBytes,
  maxFiles })`, a `FileSourceStore`, with the types `BlobStoreOptions` and `FileSourceStore`. It keeps files in its
  own database `cloudrop-files` (version 1, split into two stores: `meta` for `{ key, namespace, size, order }` and
  `blobs` for the `File` objects), keyed by namespace and upload id. Defaults: 256 MiB in
  total, no smaller limit per file, 500 files; the limits are for the database, across namespaces. When a new file
  would pass a limit, the files kept longest are dropped first, by a counter that rises with every `put`, until it
  fits; a file over `maxFileBytes` or `maxTotalBytes` is not kept and drops nothing. Because `meta` holds only small
  records, `put`, `has` (via `meta.count()`), and `clear` never deserialize stored `File` Blobs. The store caches its
  IndexedDB connection (resetting on `close`/`versionchange` and retrying once if closed), uses `"readonly"`
  transactions for `get` and `has`, and rejects when the browser refuses. A limit that is not a number of 1 or more is
  `INVALID_CONFIG`. No OPFS (`M3-U65`).
- **Why:** Bytes on disk without a bound are a support problem on phones. A counter orders two files kept in the same
  millisecond. Separating `meta` and `blobs` avoids O(N²) Blob deserialization across large mobile queues, and caching
  the connection avoids opening/closing the DB on every file. The client's own database stays version 1 and untouched.
- **If wrong:** A `get` does not refresh a file's age: a file read often is dropped as early as one never read.
  Reading every metadata row to count bytes costs one `getAll` on `meta` per `put`, of at most `maxFiles` tiny rows.
- **Status:** in force.
- **Visible in:** `src/persistence.ts`, `src/persistence.test.ts`.

### M14-C18: the client keeps an error's `details`

- **Decision:** The client reads `details` from an error body (`M14-F1`), keeping the five fields of the right type
  and nothing else, on every endpoint's errors and on each failed item of a batch.
- **Why:** `M14-C9` acts on `details.limit`, an app reads it from the `BODY_TOO_LARGE` of an `/upload` (`M14-C7`),
  and words `FILE_TOO_LARGE` from it. A proxy's or another version's body must not put arbitrary keys on an error.
- **If wrong:** A `unit` or `reason` the type does not list is kept as the server sent it.
- **Status:** in force.
- **Visible in:** `src/client/answers.ts`.

### M14-C19: the hooks pass the pipeline through

- **Decision:** `useUpload`'s options take `prepareFile`, `prepareConcurrency`, `beforeStart`, `chunkSize` and
  `chunkConcurrency`, used by every upload the hook starts, from the latest render. `upload()` and `resumeUpload()`
  take what the client's take: `{ file, metadata }` lists, and no file for an upload with a local source.
  `isUploading` is true while a file is preparing; `totals` has `skipped`.
- **Why:** A dock that shows "preparing 40 of 1,500" needs no state of its own beside the hook's files.
- **If wrong:** The steps cannot differ between two `upload()` calls of one hook; a page that needs that calls the
  client.
- **Status:** in force.
- **Visible in:** `src/react/types.ts`, `src/react/use-upload.ts`, `src/react/upload-store.ts`,
  `src/react/use-upload.test.ts`.
