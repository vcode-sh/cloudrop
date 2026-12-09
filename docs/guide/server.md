# Server

This page is for developers setting up cloudrop on their server. It covers everything that runs there: creating the
server with `createCloudrop`, choosing a storage driver, defining routes and who may use them, what the upload token is
and what it allows, mounting the handler in your framework, which origins may call it, and the `cloudrop.api` file
operations. For the browser side, see [Client](client.md). To keep a row per upload in your database (`onComplete` once,
quotas, revocation, cleanup), see [Database store](store.md).

## Create the server

```ts
// lib/cloudrop.ts
import { createCloudrop, route, unauthorized } from "cloudrop";

// storage is r2() unless you pass one: it reads the four CLOUDROP_R2_* variables on the first request.
export const cloudrop = createCloudrop({
  routes: {
    avatar: route(
      {
        accept: "image/*",
        maxSize: "5MB",
        authorize: async ({ request }) => {
          const user = await getUser(request); // your app's session lookup
          return user ? { userId: user.id } : unauthorized();
        },
      },
      { prefix: ({ userId }) => `users/${userId}/avatars` },
    ),
  },
});
```

`createCloudrop` checks every option when it is called and throws a `CloudropError` with code `INVALID_CONFIG` for the
first mistake it finds, checking the options in a fixed order. Its message names the option and the fix. A
misconfigured server fails when it starts, not on a user's first upload. Settings that come from the environment
(`CLOUDROP_SECRET` and the storage variables) are read on the first request instead, so a build needs no secrets; one
still missing then makes every request answer 500 and logs `INVALID_CONFIG` once. With `NODE_ENV=development` they are
checked when `createCloudrop` runs too, so a dev server fails as soon as the server module loads.

| Option | What it does | Default |
| --- | --- | --- |
| `storage` | Where files go: `r2({ ... })` or `s3({ ... })`. | `r2()`, from `CLOUDROP_R2_BUCKET`, `CLOUDROP_R2_ACCOUNT_ID`, `CLOUDROP_R2_ACCESS_KEY_ID` and `CLOUDROP_R2_SECRET_ACCESS_KEY` |
| `routes` | The upload routes, by name. At least one. A name uses letters, digits, `-` and `_`, at most 64. | |
| `secret` | The secret that signs upload tokens: text of at least 32 characters, or a list of them (see [Rotate the secret](#rotate-the-secret)). | env `CLOUDROP_SECRET` |
| `basePath` | Where the handler is mounted. A leading slash, no trailing slash, no query. | `"/api/cloudrop"` |
| `trustedOrigins` | Exact origins, such as `["https://app.example.com"]`, or a predicate `(origin, request) => boolean \| Promise<boolean>` for dynamic subdomains/LAN origins (see [Origins](#origins)). Static lists never take `"*"` or wildcard patterns. | `[]` |
| `multipartThreshold` | Files larger than this go in parts. Bytes or a size such as `"64MB"`. Routes can override it per route. | 64 MiB |
| `plugins` | Plugins with server hooks (see [Hooks](#hooks)). | `[]` |
| `logger` | Where failures inside the handler and configuration warnings go: any object with `error(message, error)` and `warn(message)`, such as `console` or a pino logger. | `console` |
| `store` | A database store, such as `sqlStore(...)` from `cloudrop/adapters/sql` (see [Database store](store.md)). | none: stateless |
| `quota` | With a store: each owner's limit in bytes, or `null` for none, asked once per `/upload`. | none |
| `completionLeaseMs` | With a store and no transaction: how long a `/complete` holds its file while `onComplete` runs. Longer than your slowest `onComplete`. | 300000 |

Generate a secret with `openssl rand -base64 32`. Use a different secret for every deployment: a token verifies
wherever its secret is configured.

Sizes such as `maxSize` and `multipartThreshold` take a number of bytes or a string with a unit: `"512KB"`, `"5MB"`,
`"1.5GB"`. `KB`, `MB`, `GB` and `TB` are binary units (1 KB = 1024 bytes), the same as `KiB`, `MiB`, `GiB` and `TiB`.

### Rotate the secret

Pass a list. The first secret signs new tokens; every secret in the list verifies. Put the new secret first and keep the
old one until its tokens expire: 24 hours later, or the longest [`tokenTtlSeconds`](#lifetimes) of your routes:

```ts
secret: [process.env.NEW_SECRET as string, process.env.OLD_SECRET as string],
```

### Settings from the environment

The library reads the environment only through `process.env`, and only when the runtime has one. On a runtime without
`process.env`, pass `secret` and the storage credentials explicitly.

## Choose a storage driver

### R2

```ts
import { r2 } from "cloudrop";

const storage = r2({ bucket: "media" });
```

| Option | Default |
| --- | --- |
| `bucket` | env `CLOUDROP_R2_BUCKET`. The exact bucket name. |
| `accountId` | env `CLOUDROP_R2_ACCOUNT_ID`. 32 hexadecimal characters, from the R2 overview page in the Cloudflare dashboard. |
| `accessKeyId` | env `CLOUDROP_R2_ACCESS_KEY_ID` |
| `secretAccessKey` | env `CLOUDROP_R2_SECRET_ACCESS_KEY` |
| `jurisdiction` | `"eu"` or `"fedramp"` for a bucket in that jurisdiction. Omit it for the default location. |
| `publicUrl` | Where the bucket is served publicly: a custom domain or `r2.dev` URL, a path allowed, such as `"https://cdn.example.com/files"`. |
| `fetch` | Replaces the global `fetch`. |

An option that is unset or empty falls back to its variable. One `INVALID_CONFIG` error lists everything missing at
once, on the first request (when the server is created, in development). An option you pass is checked when `r2()` is
called.

With every variable set, `r2()` needs no argument at all:

```sh
CLOUDROP_R2_ACCOUNT_ID=<32 hexadecimal characters>
CLOUDROP_R2_ACCESS_KEY_ID=<access key id>
CLOUDROP_R2_SECRET_ACCESS_KEY=<secret access key>
CLOUDROP_R2_BUCKET=media
```

```ts
const storage = r2();
```

### Any S3-compatible service

```ts
import { s3 } from "cloudrop";

// Reads CLOUDROP_S3_ENDPOINT, CLOUDROP_S3_REGION, CLOUDROP_S3_BUCKET, CLOUDROP_S3_ACCESS_KEY_ID and
// CLOUDROP_S3_SECRET_ACCESS_KEY for any setting not passed.
const storage = s3({ endpoint: "https://s3.us-east-1.amazonaws.com", region: "us-east-1" });
```

`s3()` takes `endpoint`, `region`, `bucket`, `accessKeyId` and `secretAccessKey`, each from its option or its variable,
as `r2()` does, so with all five variables set `s3()` needs no argument. `endpoint` is an `http` or `https` URL with no
query or fragment; a path in it is kept as a prefix of every request, for a service behind a proxy path. `publicUrl` and
`fetch` work as for `r2()`.

Pass the driver to `createCloudrop` as `r2()` or `s3()` returns it. When a setting comes from the environment, the
server finds the driver's lazy check by the driver object itself, so a copy or a wrapper, such as `{ ...r2(), put }` for
logging, loses it. With a storage setting missing, every upload then fails with `STORAGE_ERROR`, and the log has
`cloudrop: a storage request failed.` with the `INVALID_CONFIG` on every request, instead of the single line saying
every request answers 500 until it is fixed. A wrapper is safe when every setting is passed as an option.

Which permissions the credentials need: [Bucket setup](bucket-setup.md#credentials-and-permissions).

## Define routes

A route is one kind of upload: what files it accepts, how large, who may upload, and where the files go.

```ts
import { route, unauthorized } from "cloudrop";
import { z } from "zod"; // any Standard Schema library: zod, valibot, arktype

const photo = route(
  {
    accept: ["image/png", "image/jpeg", "image/webp"],
    maxSize: "10MB",
    maxFiles: 20, // files per /upload call; the default is 10
    metadata: z.object({ albumId: z.string() }),
    authorize: async ({ request, metadata }) => {
      const user = await getUser(request); // your app's session lookup
      if (!user) return unauthorized();
      return { userId: user.id };
    },
  },
  {
    prefix: ({ userId, metadata }) => `users/${userId}/albums/${metadata.albumId}`,
    onComplete: async ({ file, userId }) => {
      await savePhoto({ id: file.id, key: file.key, userId }); // your app's database write
      return { key: file.key };
    },
  },
);
```

| Option | What it does |
| --- | --- |
| `accept` | MIME types in lower case, such as `"image/png"`, `"image/*"` or `"*/*"`. One string or a list. The file name's extension must agree with its type: `photo.png` sent as `image/jpeg` is refused. |
| `maxSize` | The largest file, in bytes or a size such as `"5MB"`. At most what the storage allows for one object. |
| `maxFiles` | Files per `/upload` call, and tokens per `/complete-batch` call, 1 to 100. Default 10. |
| `metadata` | Any [Standard Schema](https://standardschema.dev) (zod, valibot, arktype). The client sends metadata with the upload; the server validates it. Its output, as JSON, must fit in 2 KiB. A route without a schema refuses metadata. |
| `fileMetadata`, `maxFileMetadataBytes` | A schema for metadata each file carries of its own, and the most bytes its output may take as JSON (default 2048, at most 4096). See [Metadata of each file](#metadata-of-each-file). |
| `tokenTtlSeconds`, `urlTtlSeconds`, `confirmationRetryWindowMs` | How long an upload may be completed, how long one signed URL lives, and how long a file whose completion failed may be tried again. See [Lifetimes](#lifetimes). |
| `deferMultipart` | With a store: a multipart upload is created when the client first asks for its part URLs, not at `/upload`. See [Many large files](#many-large-files-defermultipart). |
| `authorize` | Required. Decides who may upload (see [Authorize uploads](#authorize-uploads)). |
| `prefix` | The folder for generated keys. A key is `<prefix>/<ulid><ext>`, such as `users/42/avatars/01JD5Z3K7Q2X8M4N6P9R0S1T2V.png`. Default: the route's name, so a route `avatar` writes `avatar/01JD5Z3K7Q2X8M4N6P9R0S1T2V.png`. Return `""` to write at the bucket root. A route's name must not be the first folder of another route's `prefix`: with a route `users` and an avatar route whose prefix is `users/42/avatars`, `deletePrefix("users/")` empties both routes. |
| `key` | The whole key instead of `<prefix>/<ulid><ext>`. Pass `prefix` or `key`, not both. A custom key must be unique (see below). |
| `visibility` | `"public"` or `"private"`. `"public"` needs the storage's `publicUrl`. Default: `"public"` when the storage has a `publicUrl`, otherwise `"private"`. |
| `replace` | With a store and `owner`: one file per owner, such as an avatar. A completed file deletes the owner's previous files on the route ([One file per owner](store.md#one-file-per-owner-replace)). |
| `admit` | Your own admission rules, once per `/upload`: one verdict per file. See [Admit files one by one](#admit-files-one-by-one). |
| `onComplete` | Runs inside `/complete` once the file is verified. What it returns reaches the client as `data.data`, as JSON. Return a `CloudropError` to [refuse the file](#oncomplete). |
| `onCompleteBatch` | `onComplete` for every file of one `/complete-batch` at once. See [Completing many files at once](#completing-many-files-at-once). |
| `owner` | With a store: who the file counts against for `quota` and `api.usage`, such as a user or team id, or `null`. |
| `afterComplete` | With a store: runs once the completion is recorded, at most once and best effort; the place for emails and webhooks. |
| `afterCompleteBatch` | With a store: `afterComplete` once for all the files one `/complete-batch` completed, such as one queue call for all of them. |

A route that takes any type of file says so with `accept: "*/*"`. The extension check still applies to the types
cloudrop knows, so `photo.png` sent as `image/jpeg` is still refused, and a file the browser gives no type is stored as
`application/octet-stream`:

```ts
const attachment = route(
  {
    accept: "*/*",
    maxSize: "100MB",
    authorize: async ({ request }) => {
      const user = await getUser(request); // your app's session lookup
      return user ? { userId: user.id } : unauthorized();
    },
  },
  { prefix: ({ userId }) => `users/${userId}/attachments` },
);
```

`prefix`, `key` and `onComplete` receive what `authorize` returned, plus `request`, `metadata`, on a route with
[`fileMetadata`](#metadata-of-each-file) the file's own `fileMetadata`, and, for `prefix` and `key`, the `file` (`id`,
`name`, `size`, `type`, `ext`). `onComplete` receives the stored `file` (`id`, `key`, `name`,
`size`, `type`, and `url`, the public URL on a public route or `null`).

Because the result is spread into every context, `authorize` may not return a field named `request`, `metadata`,
`file`, `data`, `tx`, `route` or `signal`: TypeScript refuses it, since cloudrop sets or may set those names itself.
Wrap such a value in a field of your own, such as `{ order: { route } }`. TypeScript can check only the keys a type
names: a result typed with an index signature, such as `Record<string, string>` or a JWT payload
(`{ [claim: string]: unknown }`), compiles and may still carry one of these names, which then shadows cloudrop's field
or is shadowed by it. Return the claims you need as a plain object instead, such as
`({ userId: payload.sub, role: payload.role })`.

In every callback and plugin hook, `request` is for its headers and `url`:
[its body is already read](#the-requests-body-is-already-read).

**Retiring a route.** With a [store](store.md), a route's rows keep its name after you remove it from `routes`, and
`api` types `route` as the names your server has. Keep a retired route declared, with an `authorize` that refuses,
until its rows are erased: its files keep their `onDelete`, and every record `api` answers names a route the server
knows:

```ts
import { forbidden, route } from "cloudrop";

const scans = route(
  { accept: "image/*", maxSize: "10MB", authorize: () => forbidden("This upload is closed.") },
  {
    // Kept as it was: the route's files still run it when api deletes or erases them.
    onDelete: ({ file, owner, reason }) => {
      console.info(`scan ${file.id} of ${owner ?? "no owner"} ${reason}`);
    },
  },
);
```

No upload reaches its other callbacks again, so drop them, except `owner` under a
[quota](store.md#owners-and-quota), which otherwise warns at start that the route counts against no limit.

### Metadata of each file

`metadata` is one value for the whole `/upload`: the album the files go into. `fileMetadata` is a schema for what each
file carries of its own: its width and height, when it was taken, a checksum. The client sends it beside the file's
name, size and type ([Client](client.md)).

```ts
const photo = route(
  {
    accept: "image/*",
    maxSize: "50MB",
    maxFiles: 50,
    metadata: z.object({ albumId: z.string() }),
    fileMetadata: z.object({ width: z.number().int(), height: z.number().int(), takenAt: z.string().optional() }),
    authorize,
  },
  {
    onComplete: async ({ file, metadata, fileMetadata }) => {
      await savePhoto({ id: file.id, albumId: metadata.albumId, ...fileMetadata }); // your app's database write
    },
  },
);
```

Each file's metadata is validated alone. A file whose metadata fails the schema, is nested more than 32 levels deep or
is over `maxFileMetadataBytes` as JSON is refused alone with `INVALID_METADATA`, and the request's other files go on;
so is a file that sends metadata to a route without `fileMetadata`. The schema's output reaches `prefix`, `key`,
`admit` and the plugins' `beforeUpload` as `fileMetadata`, is signed into the file's upload token, and comes back, in
its JSON form, in `onComplete`, `afterComplete`, the batch callbacks and the plugins' `afterVerify`. With a store it is
also kept on the file's row. Like everything in the token, the browser can read it: never a secret.

A request with rich metadata for many files is larger than one without. `/upload` reads 64 KiB, plus room for the
metadata of the largest route that declares `fileMetadata` (`maxFiles` × `maxFileMetadataBytes`), up to 256 KiB;
`createCloudrop({ maxBodyBytes })` sets the limit of `/upload` and `/complete-batch` yourself, up to 1 MiB.

### Lifetimes

| Option | Default | What it is |
| --- | --- | --- |
| `tokenTtlSeconds` | 86400 (24 hours) | How long an upload may be resumed and completed: the life of its token and, with a store, of its pending row. 300 to 604800 (7 days). |
| `urlTtlSeconds` | 900 (15 minutes) | How long one signed URL lives; the client renews it through `/sign`. 60 to 3600. The last URL of an upload ends this long before its token, or half the token's life when that is shorter, so a `PUT` started under it can still be completed. |
| `confirmationRetryWindowMs` | none | With a store: how long a file whose completion failed may be tried again, counted from its first failure. 1000 to the token's life. |

A short `tokenTtlSeconds` frees an abandoned upload's reserved quota sooner; a long one lets a slow or interrupted
upload resume later. Keep a [rotated secret](#rotate-the-secret) for the longest of your routes'.

**The retry window.** Without it, a file that was uploaded and whose `/complete` keeps failing holds its reserved bytes
until its token expires. With `confirmationRetryWindowMs`, the first failed completion of a file starts a clock: every
failure counts (the file is not there yet, a part is missing, the storage or your `onComplete` failed), except the
answer that another request is completing the file. Once the window has passed, the next `/complete` or
`/complete-batch` of the file, or the [sweep](store.md#the-sweep), ends the upload: its row becomes `expired`, its
reserved bytes are released, its object and its open multipart upload are removed, the plugins' `onAbort` hears
`"expired"`, and the client is answered `UPLOAD_EXPIRED`. Give the window room for a client to send missing parts
again. It needs a store with `retryUntil`, which the adapters' stores have.

`api.expireUpload(id)` ends one unfinished upload the same way, at once: for an upload your app knows is dead, such as
one whose album was deleted. It answers `{ id, expired }`: `expired` is `false` for a file that is completing,
completed or already ended.

### Many large files: deferMultipart

A file over `multipartThreshold` is a multipart upload, and `/upload` creates it in the storage before it answers. A
queue of 200 large files then holds 200 open uploads while the browser sends four at a time, and a user who cancels
after the third leaves 197 to abort. With `deferMultipart: true` and a store, `/upload` only writes the file's row and
answers a `"multipart-deferred"` ticket, without part URLs; the first `/sign` for the file creates the upload and
records it on the row. Two first `/sign`s at once leave one upload: the one that loses aborts what it created and
signs for the other's.

A client older than 1.1 cannot upload such a ticket: turn the option on once no page runs one. Small files on the same
route are single `PUT`s as before.

### Keys

The server chooses every key; the client's file name reaches it only when your own `prefix` or `key` function puts
it there. Otherwise the name appears only in the stored `Content-Disposition` header. Keys from `prefix` and `key` are
checked the same way: `.` and `..` segments, empty segments, a leading `/`, control characters and keys over 1024
bytes are refused, and Unicode is normalized to NFC. `prefix` must also return a string without a leading `/`.

A bad key is a bug in your route, not the user's mistake: the check throws, `/upload` answers `SERVER_ERROR` (HTTP 500)
and the server logs which route built the key and why it was refused.

One bad key is the user's: a key built from `file.name`. Real names hold what a key cannot: macOS names a folder's
icon file `Icon` and a carriage return, and Linux and macOS allow tabs and line breaks in a name. When the key is
unusable only for control characters the name has, or for a `.`, a `..` or an empty part (a leading, trailing or
doubled `/`) the name has, that file alone is refused with `INVALID_INPUT` ("This file's name has a control
character (U+000D), which this upload cannot store. Rename the file, then add it again."), and the request's other
files go on. Everything else in a name goes into the key as it is: a `/` starts a folder, and a `\`, a no-break
space, and a leading or trailing space or dot stay. Replace what your keys should not hold, or leave the name out of
the key, as the default key does: `<prefix>/<ulid><ext>` takes only letters and digits of the name's extension.

A custom `key` must be unique. A rejected or aborted upload's object is deleted by key once a `HEAD`, or a create-only
completion, shows the object is this upload's. That delete is not conditional: another file stored under the same key
between the two requests would be deleted.

### Private and public routes

A file on a public route gets a public URL in `file.url`. A private route needs a bucket without a public domain: when
the storage has a `publicUrl`, anyone who learns a key can read the file. `createCloudrop` logs a warning when a private
route uses storage with a `publicUrl`. Serve private files with `cloudrop.api.getUrl(key)`, which signs a short-lived
link.

## Authorize uploads

Every route needs `authorize`. It receives `{ request, metadata }` and returns either a plain object with the facts
later steps need, or a refusal: `unauthorized()`, `forbidden()`, `rateLimited(seconds)` or a `CloudropError`:

```ts
authorize: async ({ request }) => {
  const user = await getUser(request); // your app's session lookup
  return user ? { userId: user.id } : unauthorized("Sign in to upload photos.");
},
```

- `unauthorized()` refuses the upload with `UNAUTHORIZED`. Its message reaches the user; the default is "Sign in to
  upload files here."
- `forbidden()` refuses a signed-in user who may not upload (a quota, a plan, a role) with `FORBIDDEN`. The default
  message is "You are not allowed to upload files here. Ask the site owner for access if you think this is wrong."
- Both take `{ details }` as a second argument, since 1.1: data the client reads as
  [`error.details`](errors.md#details), to word the refusal itself or to branch on why, such as
  `forbidden("This album is locked.", { details: { reason: "album_locked:exported" } })`.
- A public route must say so: `authorize: allowAnyone`. Public uploads are never a default.
- `prefix`, `key` and `onComplete` go in `route()`'s second argument. TypeScript types their context from what
  `authorize` returns, in whatever order the options are written.
- What `authorize` returns is signed into the upload token, which the browser can read. Return ids, never secrets.
- The client sends cookies with every call to your server (`credentials: "include"`), so `authorize` can read the
  session from `request`. A page on another site needs cookies set for that: see [Deployment](deployment.md).

Refuse a signed-out user with `unauthorized()` and a signed-in user who may not upload with `forbidden()`, so the user
is not told to sign in when they already have:

```ts
authorize: async ({ request }) => {
  const user = await getUser(request); // your app's session lookup
  if (!user) return unauthorized();
  if (user.plan === "free") return forbidden("Uploads need a paid plan. Upgrade in Settings, then try again.");
  return { userId: user.id };
},
```

### Refuse with a wait or another code

`rateLimited(seconds, message?)` refuses with `RATE_LIMITED`, retryable, answered `429` with a `Retry-After` of
`seconds` rounded up, at least 1. The default message is "Too many upload requests. Try again in 30 seconds.". The
client waits that long before it asks again; a wait longer than its 20-second backoff cap is not waited for, and the
file fails with the retryable `RATE_LIMITED`, which `retry()` asks again for later. A `seconds` that is negative or
not a finite number is your bug: the handler logs the `TypeError` and answers `500`.

```ts
import { CloudropError, rateLimited, route, unauthorized } from "cloudrop";

authorize: async ({ request }) => {
  const user = await getUser(request);
  if (!user) return unauthorized();
  const wait = await uploadLimiter.secondsUntilFree(user.id); // your app's rate limiter
  if (wait > 0) return rateLimited(wait);
  if (await maintenance()) {
    return new CloudropError("SERVER_ERROR", "Uploads are paused for an hour.", { retryable: true });
  }
  return { userId: user.id };
},
```

`authorize`, a plugin's `beforeUpload` and the route's `admit` may refuse with a `CloudropError` of these codes,
answered with this status:

| Code | Status |
| --- | --- |
| `UNAUTHORIZED` | 401 |
| `FORBIDDEN`, `QUOTA_EXCEEDED` | 403 |
| `RATE_LIMITED` | 429, with `Retry-After` when it came from `rateLimited()`; the client reads it as `error.retryAfter` |
| `FILE_TOO_LARGE`, `FILE_TYPE_NOT_ALLOWED`, `TOO_MANY_FILES`, `INVALID_METADATA`, `INVALID_INPUT` | 400 |
| `SERVER_ERROR` (your `retryable` is kept) | 500 |

- The client gets the error's code, message and `retryable`, a type refusal's `content` and its
  [`details`](errors.md#details). Its `parts`, `file` and `cause` stay on the server.
- `RATE_LIMITED` is always sent retryable, even from `new CloudropError("RATE_LIMITED", "...")` without
  `retryable: true`. Its `Retry-After` is at most 86400 (a day).
- Any other code is a bug: the client gets the generic, non-retryable `SERVER_ERROR` and the log names the code and
  the list above.
- A refusal is not a failure: nothing is logged.
- A refusal from `authorize` is answered before the [account check](#the-upload-token-and-what-it-allows) (`ACCOUNT_CHANGED`) and
  before any plugin runs, so a tab left open after another sign-in that is also over its limit gets `RATE_LIMITED`,
  not `ACCOUNT_CHANGED`. A refusal from a plugin's `beforeUpload` comes after the account check.
- An error from a copy of cloudrop older than 1.0 is answered `500`, and the log says to install cloudrop once; a
  second 1.x copy's error is recognised.

### Admit files one by one

`authorize` answers for the whole request. `admit` answers for each file: a quota in your own tables, a count per
album, a size per plan. It runs once per `/upload`, after the route's own checks and the plugins' `beforeUpload`, and
sees only the files those accepted, in request order, each with the `key` it will be stored under.

```ts
admit: async ({ files, metadata, userId }) => {
  const album = await albumBudget(userId, metadata.albumId); // your app's lookup: { bytesLeft, filesLeft }
  let closed = false;
  return files.map((file) => {
    closed ||= album.filesLeft < 1 || album.bytesLeft < file.size;
    if (closed) {
      return new CloudropError("QUOTA_EXCEEDED", "This album is full.", {
        details: { reason: "album_quota_exceeded", scope: "container" },
      });
    }
    album.filesLeft -= 1;
    album.bytesLeft -= file.size;
    return "allow";
  });
},
```

Return one verdict per file, in the order given: `"allow"`, or the `CloudropError` that file is refused with while the
others go on. Return one `CloudropError` instead to refuse the whole request. The codes are the ones above, and a
refusal's [`details`](errors.md#details) let the client word it. Anything else is a bug: the handler logs the
`TypeError` and answers `500`. A file `admit` refuses was accepted by every plugin, so each plugin's `onAbort` hears
`"rejected"` for it.

Nothing is reserved when `admit` runs, so two requests at once can both be admitted into the last free place: check
again in [`onComplete`](#oncomplete), where a write under your own lock decides. A database store's own `quota` needs
no `admit`: it reserves each file's bytes at `/upload` ([Owners and quota](store.md#owners-and-quota)).

### Read the session

`request` is a standard `Request`, whatever framework mounts the handler, with its body already read (see
[below](#the-requests-body-is-already-read)). With [better-auth](https://www.better-auth.com), pass its headers to
`getSession`:

```ts
import { route, unauthorized } from "cloudrop";
import { auth } from "./auth"; // your better-auth instance

const avatar = route(
  {
    accept: "image/*",
    maxSize: "5MB",
    authorize: async ({ request }) => {
      const session = await auth.api.getSession({ headers: request.headers });
      return session ? { userId: session.user.id } : unauthorized();
    },
  },
  { prefix: ({ userId }) => `users/${userId}/avatars` },
);
```

With your own session cookie, read it from the `Cookie` header:

```ts
// Returns the value as sent: decodeURIComponent it if your cookie is encoded.
function readCookie(request: Request, name: string): string | undefined {
  for (const pair of request.headers.get("cookie")?.split(";") ?? []) {
    const [key, ...value] = pair.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

// In the route's policy:
authorize: async ({ request }) => {
  const user = await findUserBySession(readCookie(request, "session")); // your app's session lookup
  return user ? { userId: user.id } : unauthorized();
},
```

An app that sends a bearer token instead of a cookie reads `request.headers.get("authorization")`; the client side is in
[Client](client.md#send-a-bearer-token).

### The request's body is already read

The handler reads and parses the body before any of your code runs, and a `Request` body can be read once. So in
`authorize`, `owner`, `prefix`, `key`, `onComplete`, `afterComplete`, the plugin hooks `beforeUpload` and `afterVerify`,
and `onDelete` (which gets a `request` only for a replacement), `request.json()`, `request.text()` and
`request.formData()` throw (on Node: `Body is unusable`). The hook fails with it: from `authorize`, the upload answers
`SERVER_ERROR` (HTTP 500).

Read these instead:

- `request.headers`: cookies, `authorization`, anything the client's [`headers` option](client.md#send-a-bearer-token)
  sends;
- `request.url`: the URL the handler was called at;
- `metadata`: what the page sent with the upload, validated by the route's schema. It is the one channel for the
  page's own data, so declare a `metadata` schema for anything `authorize` needs beyond the session;
- `file`, in `prefix`, `key`, `onComplete` and the plugin hooks.

## The upload token and what it allows

`/upload` answers each accepted file with a **ticket**: the file's key, its upload URLs and an **upload token**. The
token carries everything later calls need: the route, the key, the size and type, what `authorize` returned and the
validated metadata. It is signed with your secret, so the server keeps no state and trusts nothing else a client sends.
It is signed, not encrypted: the browser can read it.

What happens in `/upload`:

1. The handler checks the request: `POST`, an allowed origin, `Content-Type: application/json`, a body of at most
   64 KiB ([more with per-file metadata](#metadata-of-each-file)).
2. The body is `{ route, files, metadata, idempotencyKey }`. The route must exist (`UNKNOWN_ROUTE`), the number of
   files must be within `maxFiles` (`TOO_MANY_FILES`), and each file entry needs a name, size and type. File names are
   normalized to NFC before they are counted (1 to 255 Unicode code points) and stored. A name with a NUL character,
   which Postgres cannot store, or with a lone surrogate (text that is not valid Unicode) is refused for that file
   alone with `INVALID_INPUT`, and the request's other files go on; every other character is kept, control characters
   included, and reaches the `Content-Disposition` header percent-encoded (a route that puts the name in the key
   refuses more: see [Keys](#keys)). `idempotencyKey` is optional:
   16 to 128 letters, digits, `-` or `_` (`INVALID_INPUT` otherwise). The client sends a new one for each ask and the
   same one on every retry of it; without a store it is checked and ignored, with one a retry
   [supersedes the attempt whose answer was lost](store.md#what-changes-for-the-client). Never reuse a key for a new
   ask: a request with a key ends the pending uploads of earlier requests with the same key, route and owner. On a
   route without `owner`, or when it answers null, the key does nothing.
3. The route's metadata schema validates the metadata (`INVALID_METADATA`). Metadata nested more than 32 arrays or
   objects deep is refused before the schema sees it, and its JSON must fit in 2 KiB.
4. `authorize` runs. A refusal it returns (`unauthorized()`, `forbidden()`, `rateLimited()` or a `CloudropError`)
   answers the whole request here: no file is checked, `owner` does not run, the account is not compared and no
   plugin runs.
5. Each file's own metadata is validated ([`fileMetadata`](#metadata-of-each-file)), its type and size are checked
   against the route (`INVALID_METADATA`, `FILE_TYPE_NOT_ALLOWED`, `FILE_TOO_LARGE`), and its key is built. A refused
   file does not stop the others.
6. With a store and `owner`, the owner is read. When the client sent an `x-cloudrop-account` header (its
   [`account` option](client.md#guard-against-a-changed-account)) and it differs from that owner, the whole request is
   refused with `ACCOUNT_CHANGED` before anything is reserved. A request without the header is not checked.
7. Plugins' `beforeUpload` hooks run, each on the files the plugins before it left.
8. The route's [`admit`](#admit-files-one-by-one) runs on the files the plugins left.
9. Only then is anything reserved in the store or signed.

Then the rules that follow from a stateless token:

- **`authorize` runs only in `/upload`.** The token is the authority for that file for 24 hours, or the route's
  [`tokenTtlSeconds`](#lifetimes). A session revoked
  mid-upload can still finish the upload, so check the session again in `onComplete` when that matters: `request`
  carries the caller's cookies and headers.
- **Upload URLs live 15 minutes**, or the route's `urlTtlSeconds`. The client renews them through `/sign`. Every URL
  ends at least that long before its token, so a `PUT` started under the last one can still be completed; in a token's
  last 15 minutes `/sign` answers `UPLOAD_EXPIRED`.
- **`/abort` is cleanup, not revocation.** Until the token expires, whoever holds it can get a new single-`PUT` URL,
  upload and complete, and can delete its own completed file through `/abort`. An expired token still aborts an
  unfinished upload, but never deletes a stored file.
- **`keep` narrows `/abort` without a store.** `/abort { token, keep: true }` never deletes an object that landed, even
  with a live token: it only aborts an unfinished multipart upload, since the server cannot tell whether `onComplete`
  ran. The client's `discard()` sends it, so discarding an upload whose `/complete` may have finished keeps the file.
  With a [database store](store.md) the row decides as for any `/abort`, and `keep` changes nothing. `keep` must be a
  boolean when sent (`INVALID_INPUT` otherwise).
- **A removed route.** `/abort` still cleans up, and runs `onAbort`, after a deploy removed or renamed the token's route.
  `/sign` and `/complete` refuse such a token with `UNKNOWN_ROUTE`.

A [database store](store.md) changes the first and third rules: `api.revokeUploads` ends a user's unfinished uploads
at their next call, and `/abort` never deletes a completed file.

What `/complete` verifies, which is the real guarantee:

- **Single `PUT`:** a `HEAD` of the object. Its size, type and upload id must match the token. When a plugin reads the
  file's first bytes, as [`contentChecks()`](plugins.md#contentchecks) does, one ranged `GET` answers both.
- **Multipart:** the bucket's list of parts. Every part's size must match the plan; completion uses the server's part
  list, never the client's. A missing or wrong-sized part answers `PARTS_MISSING` with its number, and the client sends
  it again.
- For a single `PUT`, a wrong size or type deletes the object and answers `VERIFICATION_FAILED`. A multipart upload's
  type is set by the server when it creates the upload, so only part sizes can be wrong, and those are sent again.
- An object another upload wrote under the same key is never deleted: it answers `VERIFICATION_FAILED` (single `PUT`)
  or `ALREADY_EXISTS` (multipart).

What the server signs or sets, so the bucket itself refuses anything else:

- **A single `PUT` URL** signs the exact size and type, `If-None-Match: *` (a URL can never overwrite an object), the
  upload id in `x-amz-meta-cloudrop-id`, and the `Content-Disposition`.
- **A multipart upload** gets its type, upload id and `Content-Disposition` from the server when it is created. Each
  part URL signs only that part's exact size.

The `Content-Disposition` is `inline` for raster images, video and audio, and `attachment` for everything else,
including HTML, SVG and XML. That keeps an uploaded HTML or SVG file from running as a page on a public bucket domain.

Why it works this way: the M2 decisions in [docs/decisions](../decisions/README.md) and
[the design](../superpowers/specs/2026-11-15-cloudrop-design.md#7-security-and-verification).

## Hooks

### onComplete

`onComplete` is a route option. It runs inside `/complete`, after the file is verified, at least once per file. Its JSON
result reaches the client as `data.data`; without `onComplete`, `data.data` is `null`. With a [database store](store.md)
it runs once per file, and on a store built with `transaction: true` its writes through `tx` commit with the upload;
`owner`, `afterComplete` and `onDelete` are store callbacks, described there.

**Refuse a file.** `authorize` and `admit` decide before a byte is uploaded, and things change meanwhile: the album
fills up, the post is deleted. `onComplete` refuses a file by returning a `CloudropError`, as `onDelete` does.

A refusal that is not retryable ends the upload: what `onComplete` wrote through `tx` rolls back, the file's row ends
`rejected`, its object is deleted, the plugins' `onAbort` hears `"rejected"`, and the client gets the error with its
[`details`](errors.md#details). A retryable one, such as `rateLimited(5)`, rolls back too, but keeps the object and the
upload, and the client sends `/complete` again after the wait. A throw stays what it was: a failure, answered as a
retryable `SERVER_ERROR`. The codes it may return are the ones `/complete` may send
([Errors](errors.md#upload-endpoint-errors)).

Outside a transaction, `onComplete` may run more than once for a `file.id`: without a store, and with a store that has
no transaction, a run the app accepted can be followed by another when its answer was lost on the way to the client,
when the completion could not be recorded, or when the lease passed. A second run must answer what the first one
answered. A rule that counts this very file, such as "the album is full", would otherwise refuse it, and the server
would delete the object of a photo your app has recorded. So look the file up by `file.id` first, and return its result
before any rule that could refuse. Nothing is rolled back for you either: refuse before you write.

```ts
// Without a transaction: the same file may come again, so the app's own record answers first.
onComplete: async ({ file, metadata }) => {
  const saved = await findPhoto(file.id); // your app's lookup, by the stable file.id
  if (saved) return { photoId: saved.id };
  const album = await getAlbum(metadata.albumId);
  if (album.photos >= 20) {
    return new CloudropError("QUOTA_EXCEEDED", "This album is full.", { details: { reason: "album_full" } });
  }
  const photo = await insertPhoto(album, file); // with file.id as a unique key
  return { photoId: photo.id };
},
```

On a store built with `transaction: true`, a route from `store.route()` needs no lookup: what `onComplete` writes
through `tx` commits with the completion or not at all, so a run that recorded the photo is never followed by another.

```ts
// With a transaction: the photo and the completion commit together, so no run meets a photo it recorded.
onComplete: async ({ tx, file, metadata }) => {
  const album = await lockAlbum(tx, metadata.albumId); // your app's row lock
  if (album.photos >= 20) {
    return new CloudropError("QUOTA_EXCEEDED", "This album is full.", { details: { reason: "album_full" } });
  }
  const photo = await insertPhoto(tx, album, file);
  return { photoId: photo.id };
},
```

### Completing many files at once

`POST /complete-batch` takes `{ tokens }`, the tokens of up to `maxFiles` files of one route (and, with a store, of one
owner), and answers `{ results }`: one per token, in request order, each what `/complete` would have answered for that
token, `{ kind: "completed", file, data }` or `{ kind: "failed", error }`. The client sends it when its `batchComplete`
option is on ([Client](client.md)). It works on every route:

- **The rows are read at once**, and a file completed before is answered from its row.
- **The files are verified in the storage several at a time** (`createCloudrop({ verifyConcurrency })`, 8 by default,
  32 at most), with the plugins' `afterVerify`, while no database connection is held.
- **A route with only `onComplete`** then completes each file as `/complete` would, in request order, each in its own
  transaction or lease: one file's failure never undoes another's.
- **A route with `onCompleteBatch`** completes them together, in one transaction on a store that has one: the rows are
  claimed in one statement, the callback runs once with every verified file, and the files it accepts are completed in
  one statement.

```ts
const photo = store.route(
  { accept: "image/*", maxSize: "50MB", maxFiles: 50, metadata: z.object({ albumId: z.string() }), authorize },
  {
    owner: ({ userId }) => userId,
    onCompleteBatch: async ({ tx, items }) => {
      // Each item has its own metadata: one batch may hold photos for several albums.
      const byAlbum = Map.groupBy(items, (item) => item.metadata.albumId);
      const refused = new Set<string>();
      // In one order, so two batches never wait for each other's albums in a circle.
      for (const albumId of [...byAlbum.keys()].sort()) {
        const photos = byAlbum.get(albumId) ?? [];
        const album = await lockAlbum(tx, albumId); // one lock per album
        const room = Math.max(0, album.limit - album.photos);
        await insertPhotos(tx, album, photos.slice(0, room)); // one insert of many rows
        for (const { file } of photos.slice(room)) refused.add(file.id);
      }
      return items.map(({ file }) =>
        refused.has(file.id)
          ? { ok: false, error: new CloudropError("QUOTA_EXCEEDED", "This album is full.") }
          : { ok: true, data: { id: file.id } },
      );
    },
    afterCompleteBatch: async ({ items }) => {
      await queue.addBulk(items.map((item) => thumbnailJob(item.file))); // one queue call
    },
  },
);
```

`onCompleteBatch` answers one outcome per item, in the order given. When at least one item is accepted (`{ ok: true }`),
the transaction commits: accepted items are recorded and refused items (`{ ok: false, error }`) are ended `rejected`
atomically inside that same transaction, with their bucket objects deleted — so write through `tx` only for accepted
items, never before deciding whether an item is refused. When `onCompleteBatch` throws, or refuses **every** item in
the batch, the whole transaction rolls back (undoing any writes through `tx`); a throw keeps every object and answers
each file a retryable `SERVER_ERROR`, while all-refused items are ended `rejected` and their objects deleted. Each item carries its own `auth`, the authorize snapshot of its
token, since the files may come from several `/upload` calls. Its `metadata` is its own for the same reason: a batch is
the files of one route and, with a store and an `owner`, of one owner, never of one `/upload` request. So group the
items by what each one says, as the example does by `albumId`, and never read `items[0]` for the others; on a route
without `owner`, or without a store, the items may be different users' files too. Outside a transaction the callback
may be handed a file it accepted before, as [`onComplete`](#oncomplete) may: answer such a file what it was answered
then, before any rule that could refuse it. An item answered `{ ok: true }` without `data` has no result, and the
client is sent `null`. A route with `onCompleteBatch` and no `onComplete` gets a single `/complete` as a batch of one,
and one with both gets each endpoint's own; the same holds for `afterCompleteBatch` and `afterComplete`. A `replace`
route completes one file per request.

The request is refused as a whole, with `INVALID_INPUT`, when it has no tokens or more than 100, more than the route's
`maxFiles` (the error's `details` carry the `limit`), tokens of different routes or owners, or tokens with a row in the
store beside tokens without one. A token that does not verify fails alone. The answer's `Retry-After` is the longest
wait of its files. Size a transactional store's timeout for the batch: Prisma's interactive transactions end after 5
seconds by default.

### onDelete

With a store, `onDelete({ file, owner, reason })` runs when one of the route's completed files is deleted by
`api.deleteFile`, a `replace: true` completion or `api.eraseOwner`, so an audit trail or a pointer of yours follows the
file. A throw keeps the file, as a failure; a `CloudropError` it returns keeps the file as a refusal, and the caller
answers that error. With `transaction: true` it runs inside the deletion's transaction with `tx`; otherwise before the
deletion, at least once. See [`onDelete`](store.md#ondelete).

### Plugin hooks

Plugins add server hooks through `createCloudrop({ plugins })`. Each plugin is `{ id, server }`, and `server` takes any
of these functions:

| Hook | When it runs |
| --- | --- |
| `beforeUpload` | In `/upload`, after authorization and the size and type checks, before the route's `admit` and before anything is signed. Its context carries the accepted `files` and the route's `accept`. Return a `CloudropError` to refuse every file, a `Map` from a file's `id` to the error that file is refused with to refuse some, and nothing (`undefined` or `null`) to accept them. |
| `afterVerify` | In `/complete` and `/complete-batch`, once per file, after verification, before `onComplete`. Its context carries the `file`, the route's `accept` and the `storage` driver, and `firstBytes` when the plugin declares `firstBytes: n` (1 to 4096) and the server could read them while it verified the file. Return `{ attributes }` to hand `onComplete` what was read, as `verifiedAttributes`. Return a `CloudropError` that is not retryable to refuse the file: the object is deleted and the error reaches the client. A retryable one (such as `rateLimited(5)` from a throttled scanner) keeps the object, as a throw does, and the client sends `/complete` again. The codes `/complete` may send are listed in [Errors](errors.md#upload-endpoint-errors); any other is answered as the generic `SERVER_ERROR`, logged, and keeps the object. Return nothing (`undefined` or `null`) to accept it. |
| `onAbort` | When a file `beforeUpload` accepted is refused (by a later plugin or by `admit`), cannot be started, is rejected at `/complete` (a failed check, a plugin's or `onComplete`'s refusal, a multipart upload the bucket no longer has), is ended through `/abort`, or is expired by `api.expireUpload` or a passed retry window. Release a reservation here. `reason` says which; with `"expired"` from `api.expireUpload` or the sweep, `auth` is `null`, since they have the file's row and no token. |
| `extendRoute` | Once per route, in `createCloudrop`. Throw a `CloudropError` with `INVALID_CONFIG` to refuse the route. |

```ts
import { type CloudropPlugin, CloudropError } from "cloudrop";

// Typed with what the routes' authorize returns, so auth.userId is a string in every hook.
const quota: CloudropPlugin<{ userId: string }> = {
  id: "quota",
  server: {
    beforeUpload: async ({ files, auth }) => {
      const ok = await reserveQuota(auth.userId, files); // your app's quota check
      return ok ? undefined : new CloudropError("FORBIDDEN", "You are out of storage. Delete some files first.");
    },
    onAbort: async ({ file }) => {
      await releaseQuota(file.id); // your app's cleanup, idempotent by file.id
    },
  },
};
```

`auth` in every hook is the JSON form of what `authorize` returned, the snapshot signed into the upload token: a
`Date` there is its ISO string, so read it back with `new Date(auth.since)`, and a field that was `undefined` has no
key at all, so its type is optional (`teamId?: string`). A plugin typed `CloudropPlugin<TAuth>`
reads `auth` as that JSON form of `TAuth`, and `createCloudrop` refuses it, as a type error, beside a route whose
`authorize` can answer without those fields, such as one with `allowAnyone`. An untyped `CloudropPlugin`, such as
`contentChecks()`, reads `auth` as `unknown` and fits every server.

A `beforeUpload` that returns one error refuses every file of the job with its code and message; one that returns a
`Map` refuses those files alone, and the plugins after it, and `admit`, no longer see them. `FORBIDDEN` says the user is
signed in but may not upload this; the message says what to do (see [Errors](errors.md#upload-endpoint-errors)).

A plugin of your own that refuses a file for its type can say what it found, as `contentChecks()` does: pass
`{ content: { declared, detected, reason } }` as the third argument of a `FILE_TYPE_NOT_ALLOWED` error (see
[What a refusal carries](plugins.md#what-a-refusal-carries)). The client is sent those three fields and nothing else
the object holds; with any other code, `content` is left out.

Nothing runs when an abandoned upload's token expires, so a reservation also needs its own expiry. A database store's
`quota` reserves and releases bytes for you, with no plugin (see [Database store](store.md#owners-and-quota)).
cloudrop's own plugins are in `cloudrop/plugins`: [`contentChecks()`](plugins.md#contentchecks) refuses a file whose
content is not the type it was sent as.

### Make hooks idempotent

Hooks can run more than once. A retried or replayed request repeats `afterVerify` and `onComplete` (on `/complete`) and
`onAbort` (on `/abort`), and a resumed upload runs `afterVerify` and `onComplete` again. Without a store, every
`/complete` of a multipart upload the bucket no longer has runs `onAbort` with `reason: "rejected"` again, also after
an `/abort` that already ran it: the server keeps no record of the upload it ended, and the client's own `/abort` of
that ticket follows as one more. `onDelete` can run twice for one file too; with a transaction only its writes through
`tx` commit once. Make their side effects idempotent by the stable `file.id`: for example, insert with `file.id` as
the primary key and ignore a duplicate. A database store answers a finished upload's retries from its row instead
(see [what it guarantees](store.md#what-it-guarantees)).

The client also sends a slow call again. A `/complete` slower than 120 s, or an `/upload` slower than 30 s, counts as no
answer and is retried (see [Stalled requests](client.md#stalled-requests)), so keep `onComplete` and `authorize` well
under that, and `onComplete` idempotent. A retried `/upload` runs `authorize` and `beforeUpload` again: the
`idempotencyKey` it carries lets a store release what the lost attempt reserved, not plugins.

An app that must refuse a late upload after `/abort` (see [the token](#the-upload-token-and-what-it-allows)) checks its
own record in `afterVerify`, such as a released quota reservation, and refuses it there, which deletes the object.

## Events

`createCloudrop({ onEvent })` is told what the server did, as data: for metrics, traces and a record of failed
completions.

```ts
createCloudrop({
  routes,
  onEvent: (event) => {
    if (event.type === "upload.complete_failed" && !event.busy) {
      metrics.increment("upload.confirm_failed", { route: event.route, stage: event.stage, code: event.code });
    }
  },
});
```

| Event | When | Fields besides `type` and `route` |
| --- | --- | --- |
| `upload.started` | An `/upload` was answered with tickets. | `owner`, `acceptedCount`, `rejectedCount`, `durationMs` |
| `upload.completed` | A file completed, by `/complete` or `/complete-batch`. | `fileId`, `key`, `size`, `owner`, `replayed` (a retry answered from the file's row), `durationMs` |
| `upload.complete_failed` | A file's completion failed. | `fileId` (null when the token did not verify), `owner`, `stage`, `code`, `retryable`, `busy`, `cause` (what a callback or the store threw), `durationMs` |
| `upload.aborted` | An upload ended without a file. | `fileId`, `reason`: `"aborted"`, `"rejected"`, `"failed"` or `"expired"` |
| `batch_complete.finished` | A `/complete-batch` was answered; each of its files also had its own event. | `completedCount`, `replayedCount`, `failedCount`, `durationMs` |
| `sign.completed` | A `/sign` succeeded (single renewal or multipart parts). | `fileId`, `kind` (`"single"` or `"parts"`), `partCount`, `deferredCreated`, `durationMs` |
| `request.refused` | Any non-2xx refusal not already reported by `upload.complete_failed` (origin, body cap, `/upload` `authorize`/`admit`/rate limit, `/sign`, `/complete-batch`, `/abort`). | `endpoint`, `route` (known route name or `null`), `code`, `status`, `retryable`, `durationMs` |

`stage` says where a completion failed: `"token"`, `"row"` (the store's row had ended, or another request held it),
`"verify"` (the bucket), `"after_verify"` (a plugin), `"claim"`, `"on_complete"` or `"store"`. `busy` is true when
another request is completing the file, which is no failure of the file. `owner` is the store's owner of the file, null
without one.

`onEvent` cannot break an answer: a throw or a rejected promise is logged and dropped, and no answer waits for it. An
event never carries a token, a signed URL or a credential. A minor release may add an event type or a field: keep a
`default` branch.

## Mounting the handler

`cloudrop.handler(request)` takes a `Request` and always resolves to a `Response`; it never throws. It serves `POST`,
and the CORS preflight `OPTIONS`, at `<basePath>/upload`, `/sign`, `/complete` and `/abort`. With the default
`basePath`, that is `/api/cloudrop/upload` and so on.

### Next.js

```ts
// app/api/cloudrop/[...all]/route.ts
import { toNextHandler } from "cloudrop/next";
import { cloudrop } from "../../../../lib/cloudrop";

export const { GET, POST, OPTIONS } = toNextHandler(cloudrop);
```

`next build` loads `lib/cloudrop.ts`. Settings from the environment are read on the first request, so the build needs
no secrets.

### Node http and http2

```ts
import http from "node:http";
import { toNodeHandler } from "cloudrop/node";
import { cloudrop } from "./lib/cloudrop";

http.createServer(toNodeHandler(cloudrop)).listen(3000);
```

`toNodeHandler` takes the request's origin from `Host` (or HTTP/2's `:authority`) and the scheme from the connection,
never from `X-Forwarded-*` or `:scheme`, because that origin decides the same-origin check. Rather than guess an origin
such as `localhost`, it answers `400` when:

- the request has no `Host` (or `:authority`);
- `Host` is sent twice;
- the host is malformed: it carries userinfo, a path or an invalid port;
- `host` and `:authority` name different origins;
- the request target is not a path, such as the absolute form `POST http://host/api/cloudrop/upload`. Browsers send that
  form only to proxies, and accepting it would let the target choose the origin.

A hand-built request without `rawHeaders` is read from `headers` alone.

### Other frameworks

Every framework below hands cloudrop the request as it came, with its whole path and its body unread. Each recipe was
checked against the framework's own documentation; Express and Fastify were also run, with the versions in
[`M12-P4`](../decisions/m12-policy.md). The traps they share:

- **The body must reach cloudrop unread.** A body parser that runs first leaves nothing to read, and every `/upload`
  answers `400 INVALID_INPUT`. Mount cloudrop before any parser, or switch the parsers off for its path.
- **The whole path.** The handler matches `basePath`, so a mount that strips the prefix (Hono's and Elysia's `mount`)
  hands it `/upload`, which it answers `404`. Use a catch-all route instead.
- **Every method, `OPTIONS` included.** The handler answers the CORS preflight itself, and any method but `POST` with
  `METHOD_NOT_ALLOWED`.
- **No CORS middleware over its path**, such as `hono/cors`, `@fastify/cors` or Elysia's `cors()`: it answers the
  preflight itself, by its own rules, and cloudrop's never runs. Scope it to your other routes.
- **The origin the framework sees** is the one the same-origin check compares with the page's. Behind a proxy that
  terminates TLS or rewrites `Host`, list the public origin in `trustedOrigins` ([Origins](#origins)).

#### Express 5

Mount it at the path, before any body parser:

```ts
import express from "express";
import { toNodeHandler } from "cloudrop/node";
import { cloudrop } from "./lib/cloudrop";

const app = express();
app.use("/api/cloudrop", toNodeHandler(cloudrop));
app.use(express.json()); // body parsers after cloudrop
app.listen(3000);
```

`app.use` keeps the whole path for cloudrop. As a route, Express 5 needs a named wildcard:
`app.all("/api/cloudrop/*splat", toNodeHandler(cloudrop))`. With `express.json()` first, every `/upload` answers
`400 INVALID_INPUT`.

#### Fastify 5

Fastify parses JSON and text bodies before a route runs, so cloudrop goes in a plugin of its own that removes the
parsers, and takes the request over with `reply.hijack()`:

```ts
import Fastify from "fastify";
import { toNodeHandler } from "cloudrop/node";
import { cloudrop } from "./lib/cloudrop";

const app = Fastify();
const node = toNodeHandler(cloudrop);
app.register(async (scope) => {
  scope.removeAllContentTypeParsers(); // only inside this plugin: your other routes keep theirs
  scope.addContentTypeParser("*", (_request, _payload, done) => done(null)); // leave the body unread
  scope.all("/api/cloudrop/*", async (request, reply) => {
    reply.hijack();
    await node(request.raw, reply.raw);
  });
});
await app.listen({ port: 3000 });
```

Without the two parser lines every `/upload` answers `400 INVALID_INPUT`. `request.raw.url` keeps the whole path,
also under a plugin `prefix`, and `all` takes `OPTIONS`.

#### Hono

```ts
import { Hono } from "hono";
import { cloudrop } from "./lib/cloudrop";

const app = new Hono();
app.all("/api/cloudrop/*", (c) => cloudrop.handler(c.req.raw));

export default app;
```

`c.req.raw` is the standard `Request`. The path is your `basePath` followed by `/*`. Use `app.all`, not `app.post`,
and not `app.mount`, which strips the prefix. Keep `hono/cors` off that path: scope it to your other routes, for
example `app.use("/api/app/*", cors())`, as the [Hono guide](hono.md) does.

#### Bun

```ts
import { cloudrop } from "./lib/cloudrop";

Bun.serve({
  port: 3000,
  routes: {
    "/api/cloudrop/*": (request) => cloudrop.handler(request),
  },
  fetch: () => new Response("Not found", { status: 404 }), // your app's other requests
});
```

#### Elysia

```ts
import { Elysia } from "elysia";
import { cloudrop } from "./lib/cloudrop";

new Elysia().all("/api/cloudrop/*", ({ request }) => cloudrop.handler(request), { parse: "none" }).listen(3000);
```

`parse: "none"` keeps Elysia from reading the body, which it does as soon as a handler asks for `body`. `.mount()`
strips the prefix: use `.all`.

#### SvelteKit

```ts
// src/routes/api/cloudrop/[...path]/+server.ts
import type { RequestHandler } from "@sveltejs/kit";
import { cloudrop } from "$lib/cloudrop";

export const fallback: RequestHandler = ({ request }) => cloudrop.handler(request);
```

`fallback` answers every method the file does not export, `OPTIONS` included. With `adapter-node`, set `ORIGIN` to
the site's origin, such as `ORIGIN=https://app.example.com`: without it the adapter takes every request as `https`, so
a site served over `http` sees its own pages as cross-origin and gets `ORIGIN_NOT_ALLOWED`. Behind a proxy, set
`PROTOCOL_HEADER` and `HOST_HEADER` instead, as the adapter's documentation says.

#### React Router 7

A resource route, in framework mode:

```ts
// app/routes.ts: route("api/cloudrop/*", "routes/cloudrop.ts")
// app/routes/cloudrop.ts
import type { LoaderFunctionArgs } from "react-router";
import { cloudrop } from "../lib/cloudrop";

export const loader = ({ request }: LoaderFunctionArgs) => cloudrop.handler(request);
export const action = loader;
```

Export both and no default component. React Router sends `OPTIONS` to the `loader`, and `POST` to the `action`, so
with the `action` alone every preflight fails.

#### Astro

```ts
// src/pages/api/cloudrop/[...path].ts
import type { APIRoute } from "astro";
import { cloudrop } from "../../../lib/cloudrop";

export const prerender = false;
export const ALL: APIRoute = ({ request }) => cloudrop.handler(request);
```

The route renders on demand, so the site needs a server adapter; `prerender = false` is what keeps it out of a static
build. `ALL` takes `OPTIONS`.

#### Nuxt and Nitro

Nuxt 3 and 4, and Nitro 2, run h3 v1, which builds the `Request` with `toWebRequest`:

```ts
// server/api/cloudrop/[...path].ts
import { defineEventHandler, toWebRequest } from "h3";
import { cloudrop } from "../../../lib/cloudrop";

export default defineEventHandler((event) => cloudrop.handler(toWebRequest(event)));
```

Keep the file name without a method (not `[...path].post.ts`), or `OPTIONS` gets `405`. h3 v1 trusts a client's
`X-Forwarded-Proto` when it builds the URL: behind a TLS proxy that gives the right origin, and a client that sends it
falsely only makes its own request fail. Nitro 3 runs h3 v2, where the event carries the `Request` itself:

```ts
import { defineHandler } from "h3";
import { cloudrop } from "../../../lib/cloudrop";

export default defineHandler((event) => cloudrop.handler(event.req));
```

#### Deno and Cloudflare Workers

```ts
// main.ts, on Deno
import { cloudrop } from "./lib/cloudrop.ts";

Deno.serve((request) => cloudrop.handler(request));
```

```sh
deno run --allow-net --allow-env=NODE_ENV,CLOUDROP_SECRET,CLOUDROP_R2_ACCOUNT_ID,CLOUDROP_R2_ACCESS_KEY_ID,CLOUDROP_R2_SECRET_ACCESS_KEY,CLOUDROP_R2_BUCKET main.ts
```

`--allow-net` lets the server listen and reach the bucket. `--allow-env` lets it read its settings: `r2()` and the
secret come from the `CLOUDROP_*` variables, and `NODE_ENV` decides whether it checks them at start. `r2()` reads
`NODE_ENV` as it is built, so without that permission a run with no terminal, or under `--no-prompt`, stops at start
with Deno's `NotCapable`, before `Deno.serve` is reached. In a terminal Deno asks first, and a denial stops it the
same way. Name the variables, as above, or pass a plain `--allow-env`; with `s3()`, name the `CLOUDROP_S3_*`
variables instead.

```ts
// src/index.ts, a Cloudflare Worker
import { cloudrop } from "./cloudrop";

export default {
  fetch: (request: Request) => cloudrop.handler(request),
};
```

Route your app's other paths before these when the server has any. On Workers, pass `secret` and the storage
credentials explicitly unless your Worker exposes `process.env` (see
[Settings from the environment](#settings-from-the-environment)); creating the server from the Worker's `env`:
[Deployment](deployment.md#cloudflare-workers). How the server's parallel storage calls fit Workers' subrequest limits
has not been measured yet.

## Origins

The handler accepts:

- requests from its own origin;
- requests from `trustedOrigins`, exact origins such as `"https://app.example.com"`, never `"*"`;
- requests without an `Origin` header, which come from servers and native apps, unless `Sec-Fetch-Site: cross-site`
  shows a browser that dropped it. `Origin: null` is refused.

Everything else gets `ORIGIN_NOT_ALLOWED`. The handler also requires `Content-Type: application/json`, so a page on
another origin must pass a CORS preflight first. The handler answers that preflight itself and allows the headers it
asks for; an `OPTIONS` from an allowed origin that is not a preflight for `POST` gets `METHOD_NOT_ALLOWED`.

### What an origin is

An entry of `trustedOrigins` is compared, character for character, with the `Origin` header the browser sends, so it
must be exactly that text. `createCloudrop` throws `INVALID_CONFIG` for anything a browser cannot send as a page's
origin, and `api.checkBucket({ origins })` and the command's `--origin` refuse the same values, by the same rule:

| You write | A browser sends | So |
| --- | --- | --- |
| `"https://app.example.com/"`, `"https://app.example.com:443"`, `"https://App.Example.com"` | `https://app.example.com` | Refused; the message names the origin to use: scheme, host and a non-default port, lowercase, no path. |
| `"https://*.example.com"`, `"*"` | never a pattern | Refused as "a pattern, not an origin". List each origin; there are no wildcards. |
| `"https://bücher.example"` | `https://xn--bcher-kva.example` | Refused; the message names the punycode form, which is what to list. |
| `"null"`, `"file://"`, `"data:..."` | `null`, which every sandboxed frame and local file shares | Refused: trusting `null` would trust them all. |
| `"ws://app.example.com"`, `"wss://..."`, `"ftp://..."` | never: no page is loaded over these | Refused: a page is loaded over `http` or `https`, or over an app's own scheme. Name the origin of the page that uploads. |
| `"https://a.example$(id)"`, `"https://shop&co.example"`, `"https://a..example"` | never: no browser loads a page from such a host | Refused. A host is an address (`127.0.0.1`, `[::1]`), or a name of letters, digits, `-` and `_` in parts joined by single dots, with or without a last dot. The URL parser accepts more punctuation than that (`$ ( ) & ' " ! ; = + , ~`), so the check is cloudrop's own. |
| `"https://app.example.com:99999"`, `"https://1.2.3.4.5"`, `"app://localhost:65536"` | never: the URL parser reads no such port or host | Refused: "its host or port is not valid". A port is at most 65535, and a host of numbers is an address of four parts. |
| `"https://user:secret@app.example.com"` | `https://app.example.com` | Refused: an origin holds no user name or password. The message names the origin to use and does not repeat what you wrote, since it may hold a password. |
| `"capacitor://localhost"`, `"tauri://localhost"`, `"chrome-extension://<id>"` | the same text | Accepted: an app's own scheme, in lowercase (below). |
| `"https://app.example.com"`, `"http://localhost:5173"`, `"https://my_app.example.com"`, `"http://127.0.0.1:3000"` | the same text | Accepted. |

**Webviews and extensions.** A page inside an app shell or a browser extension has an origin with the app's own
scheme, and the webview sends it as it is:

| Where the page runs | Its `Origin` |
| --- | --- |
| Capacitor on iOS | `capacitor://localhost` |
| Capacitor on Android | `https://localhost` or `http://localhost`, by `androidScheme` |
| Tauri on macOS and Linux | `tauri://localhost` |
| Tauri on Windows and Android | `http://tauri.localhost` (or `https://tauri.localhost`, by `useHttpsScheme`) |
| A Chrome extension page | `chrome-extension://<extension id>` |
| A Firefox extension page | `moz-extension://<the installation's UUID>`, different on every install |

For a scheme other than `http` and `https`, `trustedOrigins` accepts `scheme://host` or `scheme://host:port`, all in
lowercase: the scheme starts with a letter and may hold letters, digits, `+`, `-` and `.`; the host holds letters,
digits, `.` and `-`; the port is 1 to 5 digits. That is the form the Fetch standard gives the `Origin` header
([`Origin`](https://fetch.spec.whatwg.org/#origin-header)). `file:` is never accepted. Check what your shell really
sends in its network inspector before you list it: by the URL standard alone a page on such a scheme has an
[opaque origin](https://url.spec.whatwg.org/#origin) and would send `null`, and it is the webview that makes the
scheme behave like `https`. The bucket's CORS rule needs the same origin, because the bytes leave from that page too.

The handler sees its own origin in the request URL and trusts no `X-Forwarded-*` header. **Behind a proxy that
terminates TLS or rewrites `Host`, your own pages look cross-origin:** list the app's public origin in
`trustedOrigins`. The first time the handler refuses a request from an origin, it logs a warning naming the refused
origin and the one it sees, for up to 16 origins.

Same-origin versus cross-origin setups, cookies across sites and which origin the bucket's CORS rule lists:
[Deployment](deployment.md).

## File API

`cloudrop.api` works on the same storage from your server. Every call returns `{ data, error }`.

| Call | What it does |
| --- | --- |
| `getUrl(key, { expiresIn?, download? })` | A URL to read the object. With a `publicUrl` and no options: the plain public URL. Otherwise a presigned `GET`, valid for at least `expiresIn` seconds (default 3600). `download` names the saved file. |
| `headObject(key)` | The object's size, type, ETag, metadata and upload time, or `null` when it does not exist. |
| `putObject(key, body, options?)` | A small server-side upload, up to the storage's single-`PUT` limit. |
| `deleteObject(key)` | Deletes one object. Deleting a missing key succeeds. |
| `deleteObjects(keys)` | Deletes many objects; each key ends up in `deleted` or in `failed` with its own error. |
| `copyObject(from, to)` | Copies an object. |
| `deletePrefix(prefix)` | Empties a folder prefix ending in `/`, such as `"users/42/"`, then lists it again to prove it is empty. For erasure requests. |
| `checkBucket({ origins? })` | Reports the bucket's CORS rule, lifecycle rule and public-access conflicts (see below). |

With a store, `api` also has `file`, `files` (filtered by route, name and type, newest or oldest first), `allFiles`
(the files of every owner, in any status, for your admin tools: call it behind your own admin check), `usage`,
`revokeUploads`, `expireUpload` ([Lifetimes](#lifetimes)), `deleteFile`, `eraseOwner`, `reopenOwner`, `reconcile` and
`sweep` (see [Database store](store.md#file-operations)).
The `*Object` calls work on the bucket by key and never touch the store: with a store, delete an uploaded file with
`deleteFile(id)`, which also ends its row and frees the owner's quota.
For an account deletion, one `eraseOwner` call refuses the owner's uploads from then on and the sweep finishes the
erasure ([Erasing an owner](store.md#erasing-an-owner)); `deletePrefix` empties a folder you name.

`getUrl` signs at the start of an `expiresIn` window and the URL stays valid for two windows, so every viewer in one
window gets the same, cacheable URL.

**Keys are read in NFC.** `/upload` stores every key in Unicode's NFC form, and every `api` call that takes a key or a
prefix normalizes it the same way, so `"users/Zoé/"` names the same folder however the text was typed or wherever it
came from (macOS file names and some keyboards produce the decomposed form, NFD). What that means for an object
another tool wrote under a key that is not NFC: on R2 nothing, since R2 keeps both forms as one object; on S3 and
other stores that compare keys byte for byte, `api` cannot reach that object. Call the storage driver for it, which
sends a key exactly as given: `storage.head(key)`, `storage.delete(key)`, `storage.list(prefix)`.

### checkBucket

```ts
const { data: report, error } = await cloudrop.api.checkBucket({ origins: ["https://app.example.com"] });
// report.cors, report.lifecycle, report.publicAccess: each { status: "ok" | "problem" | "unknown", message },
// and `advice` beside an "ok" that could be better
```

It checks:

- **`cors`:** whether browsers on `origins` (default: `trustedOrigins`) may `PUT` with the headers cloudrop signs.
  A rule that answers those uploads without exposing `Retry-After` is named as advice, and the check stays `ok`.
- **`lifecycle`:** whether an enabled rule aborts incomplete multipart uploads across the bucket.
- **`publicAccess`:** whether a private route stores files on a bucket with a public URL.

`cors` and `lifecycle` come back `unknown` when the credentials may not read that setting (an R2 object token cannot)
or the storage cannot report it (Wrangler's local R2 answers `501 NotImplemented`). `cors` is also `unknown` when no
origin was given; `lifecycle` does not depend on origins. With an R2
admin read token, R2's answers have not been measured yet. Any other storage failure fails the call.

In development (`NODE_ENV=development`, exactly), the handler checks lifecycle and public access once on the first
request and checks CORS once for each allowed `Origin` a request arrives with, logging a warning for each problem. More
on what it can and cannot see: [Bucket setup](bucket-setup.md#what-checkbucket-can-tell-you).
