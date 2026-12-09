# M14: 1.1.0, the database store

Rulings for the store in 1.1.0: the one additive migration (`file_metadata`, `confirm_retry_until`), the batch methods
of `M14-F8` in the SQL core and the memory store, `usageTracking`, and `defineMinimalStore`. The shared contracts are
in [m14-foundations.md](m14-foundations.md).

Every entry here is additive under [stability.md](../guide/stability.md): a store built as in 1.0, over tables as 1.0
made them, behaves as it did.

### M14-D1: one migration, two nullable columns and one partial index

- **Decision:** 1.1 adds to the files table `file_metadata text` and `confirm_retry_until` (`timestamptz(3)` on
  Postgres, `INTEGER` milliseconds on SQLite and D1), both nullable, and the partial index
  `<files>_status_confirm_retry_until_idx` on `(status, confirm_retry_until) WHERE confirm_retry_until IS NOT NULL`.
  The plain DDL, `cloudropPgTables()`, `cloudropSqliteTables()` and the Prisma models declare the columns; the Drizzle
  tables declare the index too, and Prisma users add its line to the migration by hand, as for the erasing index.
- **Why:** The spec names the two columns. The index is this ruling's own: `stale` reads the pending files past their
  retry deadline on every sweep page, and without it that read walks every unfinished upload of every app, also of
  the apps that never set `confirmationRetryWindowMs`; on D1 those rows are billed. A partial index holds only the
  rows that have a deadline, so an upload that never fails a completion pays nothing for it. Measured on Postgres
  18.6 with 300,000 files, 20,000 of them pending with a live token and 60 with a deadline (2026-12-09): the range
  reads 61 buffers in 0.06 ms with the index, and 4,681 buffers in 4.4 ms without it, every pending row with a live
  token. On the same table `getMany` of 100 ids took 0.25 ms, `claimBatch` of 100 rows 1.9 ms and `completeBatch` of
  100 rows of 100 owners 2.4 ms, each by primary key.
- **If wrong:** A table without the index answers the same pages, only slower. The index holds a row for every file
  that ever got a deadline, completed ones included, since the deadline is kept as set (`M14-D10`); they sit outside
  the `pending` range the sweep reads.
- **Status:** in force.
- **Visible in:** `src/store/sql/tables.ts` (`filesUpgrade`), `src/testing/db/schema.ts`,
  `src/adapters/drizzle/postgres-tables.ts`, `src/adapters/drizzle/sqlite-tables.ts`,
  `src/testing/db/prisma/*/cloudrop.prisma`, `docs/guide/store.md` ("Upgrading from 1.0").

### M14-D2: the store reads which columns it has, once, and again when a call needs one

- **Decision:** The first-call schema check reads every column of the files table, 1.1's two included, in one
  statement. When that fails, it checks the 1.0 columns as before (a missing one is still `INVALID_CONFIG`) and then
  each new column, and remembers which are absent. A files table without both is served by statements that name
  neither (`M14-D3`). Two calls need a column: a `reserve` of a file whose `fileMetadata` is not null, and
  `retryUntil`. On such a table each reads the schema once more, through the store's own executor, and is refused with
  `INVALID_CONFIG` holding the upgrade's exact SQL for the dialect and the configured names when a column is still
  missing; when the migration has run since, the store switches to the full statements for every later call. Inside
  `transaction()` the schema is not read again: the call is refused at once, and the next call outside reads it.
- **Why:** A minor release must not stop an app that has not migrated (the spec's "existing schemas keep working"),
  and a migration should not need a restart. A probe before every such call on an upgraded table would cost a
  statement per upload; reading again only on the way to a refusal costs nothing once the columns exist. A read
  inside a transaction would need a second connection while the first is held, which a small pool cannot give.
- **If wrong:** A process that read the table before the migration keeps answering records without the two fields,
  and `stale` without overdue rows, until one of its own calls needs a column or it restarts. An app that migrated
  and uses neither option sees no difference.
- **Status:** in force.
- **Visible in:** `src/store/sql/tables.ts` (`checkSchema`, `upgradeNeeded`), `src/store/sql/store.ts` (`serving`),
  `src/store/sql/files-upgrade.db.integration.test.ts`.

### M14-D3: a row of a 1.0 table reads as a record with both new fields null

- **Decision:** Every record a shipped store answers has `fileMetadata` and `confirmRetryUntil`, `null` when the
  column is missing or empty. On a 1.0 table `reserve` ignores a null or absent `fileMetadata`, `stale` answers no
  overdue rows, and `getMany`, `claimBatch` and `completeBatch` work as on an upgraded one.
- **Why:** The record's two fields are optional only for a hand-written store that keeps neither; a shipped store
  answering `undefined` on one schema and `null` on another would make a test's `toEqual` depend on the migration.
- **If wrong:** Code that compared a whole record from `api.file` with `toEqual` sees two more keys, as with any new
  field a minor release adds.
- **Status:** in force.
- **Visible in:** `src/store/sql/records.ts` (`recordColumns`, `toRecord`), `src/store/sql/stale.ts`,
  `src/testing/store-rows.ts`.

### M14-D4: `claimBatch` never waits for a row

- **Decision:** On Postgres `claimBatch` is one statement that filters to claimable rows (`pending`, or `completing`
  with an expired lease) and locks only those in byte order of id with `FOR UPDATE SKIP LOCKED`, leaving already
  completed, ended, or live-completing rows unlocked. A claimable row another transaction holds is passed over and
  judged from the statement's snapshot, where a `pending` or `completing` row answers `busy`. It needs no
  `lock_timeout` inside `transaction()`. On SQLite and D1 it is one batch: an update and a read of every row, using
  unary `+status` so SQLite probes the primary key index instead of scanning every `pending` row.
- **Why:** With `transaction: true` a completion holds its rows while `onCompleteBatch` runs. A batch that waited
  for one of them would hold its other 99 files behind it, and the cap a single `claim` uses cannot be applied to a
  batch: a lock timeout fails the statement, so every row would answer `busy` and the transaction would be lost. A
  statement that waits for no row cannot deadlock on one, whatever order two callers send their ids in.
- **If wrong:** A row held for a moment by another writer (an `attach`, a `retryUntil`, the sweep ending it) answers
  `busy` where a single `claim` would have waited a few milliseconds and answered what the row became. The client
  retries a busy file, as it does today.
- **Status:** in force.
- **Visible in:** `src/store/sql/postgres-batch.ts`, `src/store/sql/sqlite-batch.ts`,
  `src/testing/store-contract/batch.ts`.

### M14-D5: `completeBatch` locks in order, waits, and counts each owner once

- **Decision:** On Postgres `completeBatch` is one statement: it locks the rows that are `completing` with its claim
  in byte order of id, waiting for each, completes them, and moves each owner's counters once by the sum of that
  owner's rows; rows without an owner move none. A row left unchanged that still reads `completing` is read again,
  as `complete` does, so the answer is the row as it is. On SQLite and D1 it is one batch: the usage statement
  first, counted from the rows while they are still `completing` with the claim, then the files statement under the
  same condition, then a read.
- **Why:** Unlike a claim, a completion must not give up a row: its caller holds the claim and has run `onComplete`.
  Lock order stays files then usage, as in every other writer.
- **If wrong:** Two batches that each complete files of the same two owners can take those owners' usage rows in
  different orders; Postgres ends one (`40P01`) and the store runs it again, as it does for any call. The server
  sends one owner per batch.
- **Status:** in force.
- **Visible in:** `src/store/sql/postgres-batch.ts`, `src/store/sql/sqlite-batch.ts`.

### M14-D6: `usageTracking: "external"` keeps no counters, and refuses a quota

- **Decision:** `sqlStore`, `drizzleStore` and `prismaStore` take `usageTracking?: "internal" | "external"`, default
  `"internal"`. With `"external"` no statement of the store names the usage table, the schema check reads the files
  table alone, and the table need not exist. The store carries the value as the optional readonly property
  `usageTracking` of `CloudropStore`, and `createCloudrop` refuses both `quota` and `erase` with a store that says
  `"external"`, at construction, with an `INVALID_CONFIG` naming both options. As the second line, `reserve` with an owner and a
  non-null `limit` throws `INVALID_CONFIG` and writes nothing. `usage(owner)` answers the counters counted from the owner's rows at the time of the call, with
  no erase mark. `reconcile` answers false and `owners` an empty page. Any other value throws `INVALID_CONFIG` at
  construction.
- **Why:** An app with its own ledger pays for a second set of counters and a usage-row lock per upload and
  completion. A limit silently ignored would be a quota that is configured and not enforced. Refused only where it
  arrives, the mistake surfaced at a user's `/upload` as a retryable `SERVER_ERROR`; a property on the store lets
  `createCloudrop` see how it was built and refuse at start, and being optional it leaves a hand-written store as it
  was. Counting from the rows keeps `api.usage` true at the cost of a read; zeros would look like an answer.
- **If wrong:** `api.usage` reads every row of the owner, slow for an owner with very many, and not what `quota`
  would have been held to at that instant under concurrent uploads. An app that wants both its own ledger and
  cloudrop's quota keeps `"internal"`.
- **Status:** in force.
- **Visible in:** `src/store/sql/store.ts`, `src/store/sql/untracked.ts`, `src/store/sql/postgres-reserve.ts`,
  `src/store/sql/sqlite.ts`, `src/adapters/drizzle.ts`, `src/adapters/prisma.ts`, `src/server/store.ts`,
  `src/server/store-config.ts`, `src/testing/store-contract/transaction.ts`.

### M14-D7: with `usageTracking: "external"` there is no erase mark

- **Decision:** The erase mark lives in the usage table, so a store without that table keeps none. `markErasure`
  throws `INVALID_CONFIG` naming `api.eraseOwner` and what to call instead; `erasing` answers an empty page, `erased`
  and `reopen` false; `reserve` reads no mark and never answers `"erased"`.
- **Why:** A mark kept somewhere `reserve` does not lock would let an upload start after the erasure finished, the
  guarantee `M12-O2` exists for. Refusing the call says so; half an erasure would not. The app that counts for
  itself also knows which of its accounts are gone, and refuses them in `authorize`.
- **If wrong:** An app that needs `eraseOwner` keeps `"internal"`, or erases with `revokeUploads`, `files` and
  `deleteFile`. A mark set while the store was `"internal"` is not read after a switch to `"external"`.
- **Status:** in force.
- **Visible in:** `src/store/sql/untracked.ts`, `docs/guide/store.md`
  ("Counting in your own tables").

### M14-D8: `defineMinimalStore` fills in nine methods

- **Decision:** `cloudrop/store` exports `defineMinimalStore(store)` and the type `MinimalStore`: `reserve`, `attach`,
  `get`, `claim`, `release`, `complete`, `end`, `stale` and `cleaned` are required, every other member optional. It
  adds, only where the store has no function of that name: `usage` (zeros, no mark), `reconcile` (false), `owners` and
  `erasing` (an empty page), `erased` and `reopen` (false), and `list`, `revoke` and `markErasure`, which throw
  `INVALID_CONFIG` naming the method and the `api` calls that need it. It then calls `defineStore`, and returns the
  same object typed `CloudropStore`. `defineStore` is unchanged.
- **Why:** The benign answers are true of a store with no counters and no marks, and the sweep asks `erasing` on
  every run. `list`, `revoke` and `markErasure` have no true empty answer: an empty listing would hide files, and a
  revoke that ends nothing would leave uploads running after a sign-out.
- **If wrong:** The server logs a store's throw and answers a retryable `SERVER_ERROR`, so the caller of
  `api.files` reads the method's name in the log, not in the error. A minimal store's `reserve` that ignores `limit`
  ignores a quota: the guide says to enforce it or throw.
- **Status:** in force.
- **Visible in:** `src/store/define-minimal-store.ts`, `src/store.ts`, `src/store/define-store.test.ts`.

### M14-D9: the ids of a call travel as one JSON parameter

- **Decision:** `getMany`, `claimBatch` and `completeBatch` bind their ids, and a completion's results, as one JSON
  text: `json_array_elements_text` and `json_to_recordset` on Postgres, `json_each` and `json_extract` on SQLite and
  D1.
- **Why:** D1 takes at most 100 bound parameters in a statement and a batch has up to 100 ids beside its other
  values; the Postgres drivers bind an array each in its own way, and `reserve` already passes its files as JSON
  through all of them.
- **If wrong:** A SQLite built without its JSON functions (before 3.38 they were a compile-time option) fails these
  three methods; `node:sqlite`, better-sqlite3, libsql and D1 have them.
- **Status:** in force.
- **Visible in:** `src/store/sql/bind.ts` (`ids`), `src/store/sql/postgres-batch.ts`, `src/store/sql/sqlite-batch.ts`.

### M14-D10: the retry deadline is set once and kept, and `stale` answers overdue rows in its own order

- **Decision:** `retryUntil` is one guarded update on both dialects: it sets `confirm_retry_until` on a `pending` or
  `completing` row that has none. Nothing clears the column, so a completed or ended row keeps the deadline of its
  first failed completion. `stale({ kind: "expire" })` reads a third range: `pending` rows with
  `confirm_retry_until < before` whose `expires_at` is not before the cut-off, so a row past both deadlines is
  answered once. The page keeps its order and its cursor, `expires_at` then id. A `completing` row is never overdue
  by its retry deadline: it leaves by its token and its lease, as before.
- **Why:** The sweep pages by one cursor; a second order for overdue rows would need a second cursor in a sweep
  report that has one. Keeping the deadline costs no write on completion and tells an operator which files failed
  once.
- **If wrong:** Overdue rows come after every row past its token in a page, so a backlog of expired uploads is swept
  first.
- **Status:** in force.
- **Visible in:** `src/store/sql/reads.ts` (`retryUntil`), `src/store/sql/stale.ts`,
  `src/testing/memory-store-reads.ts`, `src/testing/store-contract/batch.ts`.

### M14-D11: `memoryStore` has the four methods and the two fields

- **Decision:** The memory store of `cloudrop/testing` implements `getMany`, `claimBatch`, `completeBatch` and
  `retryUntil`, each one atomic unit like its other writes, keeps `fileMetadata` and `confirmRetryUntil` on every
  row, and answers overdue rows from `stale`. `claim` and `claimBatch` judge a row with one function.
- **Why:** The server's batch paths and `confirmationRetryWindowMs` run in the unit lane only on a store that has
  them, and an app's tests of those options need the same.
- **If wrong:** A test that wants the server's per-file fallback removes the methods from a spread copy of the
  store.
- **Status:** in force.
- **Visible in:** `src/testing/memory-store-batch.ts`, `src/testing/memory-store-reads.ts`,
  `src/testing/memory-store-methods.ts`.
