# M14: 1.1.0, integration and review

Rulings made while the parts of 1.1.0 were put together and reviewed before release. The shared contracts are in
[m14-foundations.md](m14-foundations.md).

### M14-R1: size ceilings follow the measured size

- **Decision:** The ceilings in `scripts/size-limit.config.ts` that 1.1.0's features reach are raised to about 25% over
  the size measured for the release, as the owner set them for 1.0 (`M12-P1`). The owner said so again for this
  release (2026-12-09): a ceiling is raised rather than a feature cut. Measured 2026-12-09, with
  the new ceiling: `cloudrop/client` 19.08 kB (14.33 kB in 1.0.1), 18 to 23 kB; `cloudrop` summed 50.38 kB, 60 to
  63 kB; `cloudrop (bundled)` 35.39 kB, 40 to 44 kB; `cloudrop + adapters/sql (bundled)` 58.44 kB, 60 to 72 kB;
  `cloudrop/adapters/sql` 32.73 kB, 32 to 40 kB; `cloudrop/adapters/drizzle` 34.63 kB, 34 to 42 kB;
  `cloudrop/adapters/prisma` 32.23 kB, 32 to 39 kB; `cloudrop/store` 18.02 kB, 20 to 22 kB. `cloudrop/persistence`
  (1.04 kB) gets its own ceiling of 2 kB. The helpers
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
