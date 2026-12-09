# Errors

This page is for developers handling cloudrop's errors in their app, and for anyone reading one in a log. It lists every
error code cloudrop produces: where it comes from, whether trying again can help, what it means, and what your app or
your user should do. It also explains the shape of an error and how errors move from the storage service through your
server to the browser.

## The shape of an error

Every public call returns `{ data, error }` instead of throwing for an expected failure. `error` is a `CloudropError`:

| Field | What it holds |
| --- | --- |
| `code` | A stable code from the tables below. Branch on this. |
| `message` | One or two sentences for a person: what happened and what to do next. Show this; never parse it. |
| `retryable` | `true` when the same request may succeed later. |
| `parts` | `PARTS_MISSING` only: the part numbers to send again. |
| `details` | What the error is about, as data, for an app that words it itself: `{ reason?, limit?, actual?, unit?, scope? }` ([Details](#details)). |
| `content` | `FILE_TYPE_NOT_ALLOWED` from [`contentChecks()`](plugins.md#what-a-refusal-carries), or from a plugin of your own that sets it: `{ declared, detected?, reason, kind? }`, the type the file was sent as, the type its bytes show, why it was refused and, for a refused type, what it is (`"web-page"`, `"program"`, `"script"`…). Word the refusal from it in your own language. |
| `file` | In a job, the file the error belongs to: `{ id, name }`. |
| `retryAfter` | How long to wait before trying again, in whole seconds (at most 86,400), when the answer named a wait: the `Retry-After` of `rateLimited(seconds)`, of a proxy's `429` or of a busy bucket. `undefined` when no wait is known, and on the client for a final refusal, such as `FILE_TOO_LARGE`, that shared an answer with a throttled file. |
| `status`, `storageCode` | On the server only: the storage service's HTTP status and own error code, for logs. Never shown to users. |

```ts
const { data, error } = await upload("avatar", file);
if (error) {
  if (error.code === "FILE_TOO_LARGE") showError("Pick a file under 5 MB."); // your app's error display
  else showError(error.message);
}
```

Messages never contain credentials, presigned URLs or raw storage responses. The handler sends a client only an error's
`code`, `message`, `retryable`, `parts`, `content` and `details`; everything else goes to your server's `logger`. The
wait is not in the body: it travels as the `Retry-After` header, and the client reads it from there into `retryAfter`.
`retryAfter` is a getter, not an own property, so a spread (`{ ...error }`) drops it. To keep an error in state or
send it somewhere, use `error.toJSON()`, which `JSON.stringify(error)` calls: it answers `name`, `code`, `message`,
`retryable`, `parts`, `content`, `details`, `file` and `retryAfter`, and never the storage's status or code.

### Details

`error.message` is English and may be reworded in any release. `error.details` says the same as data, so an app can
word an error in its users' language or branch on why it was refused:

| Field | What it holds |
| --- | --- |
| `reason` | The sub-reason, cloudrop's or your own: 1 to 64 letters, digits, `:`, `_` or `-`, such as `"quota_exceeded"` or `"album_locked:exported"`. |
| `limit` | The limit that was passed: bytes for a size or a quota, a count for files. A whole number of 0 or more. |
| `actual` | What was measured against it: the file's size, the number of files. |
| `unit` | What `limit` and `actual` count: `"bytes"`, `"files"` or `"seconds"`. |
| `scope` | Where the limit applies, such as `"file"`, `"account"` or `"container"`: 1 to 32 letters, digits, `_` or `-`. |

The server fills it on its own refusals:

| Error | `details` |
| --- | --- |
| `FILE_TOO_LARGE` | `{ limit, actual, unit: "bytes", scope: "file" }`: the route's `maxSize` and the file's size. |
| `TOO_MANY_FILES` | `{ limit, actual, unit: "files" }`: the route's `maxFiles` and the number sent. |
| `QUOTA_EXCEEDED` from the store's `quota` | `{ reason: "quota_exceeded", limit, actual, unit: "bytes", scope: "account" }`: the owner's quota and the file's size. |
| `FORBIDDEN` for an owner being erased | `{ reason: "account_erasing" }` |
| `BODY_TOO_LARGE` | `{ limit, unit: "bytes" }`: what the endpoint reads. |
| `INVALID_INPUT` for a `/complete-batch` with too many tokens | `{ limit, actual, unit: "files" }`: the route's `maxFiles` and the number sent. |

The client fills it on two of its own:

| Error | `details` |
| --- | --- |
| `ABORTED` for a file `prepareFile` or `beforeStart` skipped | `{ reason: "skipped" }`: the file's status is `skipped`, and its `skip` holds the reason you gave. |
| `INVALID_INPUT` from `resume(upload)` without a file | `{ reason: "no_local_source" }`: no kept file for this upload; ask the user to pick it. |

A refusal of your own carries what you give it, from `authorize`, `admit`, a plugin, `onComplete` or `onDelete`:

```ts
return new CloudropError("QUOTA_EXCEEDED", "This album is full.", {
  details: { reason: "album_quota_exceeded", limit: album.maxBytes, unit: "bytes", scope: "container" },
});
```

`unauthorized()` and `forbidden()` take it as their second argument:

```ts
return forbidden("This album is locked.", { details: { reason: "album_locked:exported" } });
```

Each field is sent only when it fits its form, and nothing else of the object is: a `reason` with a space or a dot, a
negative `limit` or a key of another name is dropped, so `details` cannot carry prose, a file key or a stack to a
browser. A client older than 1.1 ignores the field.

**The client has already retried.** A retryable error that reaches your code has been through the client's attempts
(up to 6 per request, with backoff). Offer the user a retry button rather than retrying in a loop: `retry()` on a job or
file reuses what is already stored in the bucket. What it does depends on the code and on the request that failed: the
"What to do" column below says it for each code, and [Client](client.md#retry) has the whole table.

**Configuration errors are thrown.** `INVALID_CONFIG` is the one code that is thrown instead of returned: it needs a
code change, not a retry.

## How errors travel

1. **Storage driver.** The storage service answers, and the driver turns its answer into a code such as
   `STORAGE_DENIED` or `RATE_LIMITED`. You see these codes directly from `cloudrop.api` calls.
2. **Server handler.** Before a storage failure reaches a browser, the handler logs the full error and replaces it with
   one of two codes: `RATE_LIMITED` ("The storage service is busy") when the storage was throttling, otherwise
   `STORAGE_ERROR`, retryable when the storage failure was. A browser never sees `STORAGE_DENIED`,
   `STORAGE_UNREACHABLE`, `INVALID_PART` or `CHECKSUM_MISMATCH`.
3. **Client.** The client adds seven codes of its own (`UPLOAD_REJECTED`, `ABORTED`, `NETWORK_ERROR`,
   `BUCKET_BLOCKED`, `UPLOAD_IN_USE`, `CLIENT_CLOSED`, `BROWSER_STORAGE_ERROR`) and uses a few shared codes for its own
   failures, such as `NOT_FOUND` when an upload can no longer be resumed.

The HTTP status in the tables is what the handler answers with that code.

## Upload endpoint errors

These come from the handler, in answer to `/upload`, `/sign`, `/complete`, `/complete-batch` or `/abort`.
`/complete-batch` answers `200` with one result per token: a file's failure is in its result, with the same body
`/complete` would have sent and no status of its own, and the answer's `Retry-After` is the longest wait of its files.

| Code | HTTP | Retryable | What it means | What to do |
| --- | --- | --- | --- | --- |
| `UNAUTHORIZED` | 401 | No | `authorize` returned `unauthorized()`, or a plugin refused with this code. The message is the one `authorize` or the plugin gave. | Show the message; the user usually needs to sign in. `retry()` asks `/upload` again, so it passes once they have. |
| `FORBIDDEN` | 403 | No | `authorize` returned `forbidden()`, or a plugin refused with this code: the user is signed in but may not upload this, such as over a quota or on the wrong plan. | Show the message, which says what to do. Signing in again does not help. `retry()` asks `/upload` again and is refused until what the message names has changed. |
| `ORIGIN_NOT_ALLOWED` | 403 | No | The request came from an origin the handler does not accept. | Add the page's origin to `trustedOrigins`. Behind a proxy, add the app's public origin (see [Troubleshooting](troubleshooting.md#every-request-gets-origin_not_allowed)). Once that is fixed, `retry()` goes on where the file stopped: it keeps the file's ticket and what is stored, or asks `/upload` again when the file had no ticket yet. |
| `METHOD_NOT_ALLOWED` | 405 | No | The request was not `POST`, or was an `OPTIONS` that is not a CORS preflight for `POST`. | Send `POST`. Check that nothing else is mounted at the same path. Once that is fixed, `retry()` goes on where the file stopped, with the same ticket. |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | No | The body was not sent as `Content-Type: application/json`. | Send JSON. The cloudrop client always does; check a proxy or custom client. Once that is fixed, `retry()` goes on where the file stopped, with the same ticket. |
| `BODY_TOO_LARGE` | 413 | No | The request body is over what the endpoint reads: 64 KiB, more for an `/upload` on a server with [per-file metadata](server.md#metadata-of-each-file), 256 KiB for `/complete-batch`, or the server's `maxBodyBytes`. `details.limit` is that limit in bytes. | Send fewer files in one call, in a new job: `job.retry()` sends the same request again. Or raise `maxBodyBytes`. |
| `UNKNOWN_ROUTE` | 404 | No | No route has that name, or the token's route was removed or renamed by a deploy. | Check the route name. For an old token, start a new upload: `retry()` gives the ticket up and asks `/upload` for a new one, which is refused the same way while the route is missing. |
| `INVALID_METADATA` | 400 | No | The metadata failed the route's schema, is over 2 KiB as JSON, is nested more than 32 levels deep, or was sent to a route without a schema. The message names the first problem. A file's own metadata that fails the route's [`fileMetadata`](server.md#metadata-of-each-file) the same ways refuses that file only. | Fix the metadata the page sends, in a new `start()` or `upload()`: `retry()` asks `/upload` again with the same metadata. |
| `TOO_MANY_FILES` | 400 | No | More files than the route's `maxFiles` in one `/upload`. Refuses the whole job. | Send fewer files at once, or raise `maxFiles`. `job.retry()` asks for the same files again; `retry()` of one file asks for that file alone. |
| `FILE_TOO_LARGE` | 400 | No | A file is over the route's `maxSize`. Refuses that file only. | Ask the user for a smaller file. `retry()` asks `/upload` again and is refused again unless `maxSize` was raised. |
| `FILE_TYPE_NOT_ALLOWED` | 400 | No | At `/upload`: a file's type is not in `accept`, is not a valid MIME type, or its extension does not match its type. Refuses that file only. With [`contentChecks()`](plugins.md#contentchecks), also at `/upload` for a file sent as a web page, a program, a script or an XML type the route does not name (refusing the whole request, or that file only with its `uploadRefusal: "file"`), and at `/complete` when the file's content contradicts its type or is such a type, or a file sent as `application/octet-stream` turns out to be a type `accept` does not take; the object is deleted. A `contentChecks()` refusal carries [`content`](plugins.md#what-a-refusal-carries); the route's own `accept` refusal carries none. | Show the message, or your own words built from `error.content`. Ask the user for another file, or to rename it so the extension matches. `retry()` asks `/upload` for a new ticket (after a refusal at `/complete`, it gives the old one up first) and sends the same file, which is refused again unless the server's rules changed. |
| `ACCOUNT_CHANGED` | 409 | No | With a database store and a route with `owner`: the client's [`account`](client.md#guard-against-a-changed-account) names another user than `owner` returns for the request's session, as after a sign-in as someone else in another tab. Refuses the whole `/upload`, before any plugin or reservation. | Show the message: the person reloads the page, which then shows the account signed in now, and uploads again. `retry()` asks `/upload` again and is refused until the client's `account` names the session's user. |
| `QUOTA_EXCEEDED` | 403 | No | With a database store and `quota`: the file would take its owner past their storage limit (reserved plus stored bytes). Refuses that file only; the others of the same `/upload` may fit. | Show the message. The user frees space or the app raises their `quota`; then `retry()`, which asks `/upload` again. |
| `FORBIDDEN` (account being erased) | 403 | No | With a database store and a route with `owner`: the owner was marked by [`api.eraseOwner`](store.md#erasing-an-owner), so each of their files is refused with "This account is being erased, so it can no longer upload files.", also an `/upload` whose `authorize` passed before the mark. | Show the message; the account is going away. `retry()` is refused the same way until the app calls `api.reopenOwner` for that owner. |
| `INVALID_TOKEN` | 400 | No | The upload token is not valid: not signed by a configured secret, or damaged. | Start the upload again. The client's `retry()` does this: it asks `/upload` for a new ticket. |
| `UPLOAD_EXPIRED` | 410 | No | The upload's token has expired: after 24 hours, or the route's [`tokenTtlSeconds`](server.md#lifetimes). With a database store also "This upload was cancelled or has expired": the file's row was ended by `/abort`, `api.revokeUploads`, `api.expireUpload`, a refusal, a passed `confirmationRetryWindowMs` or the sweep, or the database has no row for it. | Start the upload again. The client's `retry()` does this: it gives the ticket up and asks `/upload` for a new one, through `authorize`, so a signed-out user is refused. |
| `NOT_UPLOADED` | 409 | No | `/complete` found no object for a single `PUT`, or was sent for a [deferred](server.md#many-large-files-defermultipart) multipart upload before any `/sign` created it. | The client sends the `PUT` before `/complete`, so this means the bucket's answer was not the bucket's (a proxy answered the `PUT`) or the object was deleted since. `retry()` keeps the ticket, sends the file again, then `/complete`. |
| `PARTS_MISSING` | 409 | No | `/complete` found parts missing or of the wrong size. `parts` lists them. | Nothing at first: the client sends those parts again and completes, at most twice. When the file still fails, `retry()` keeps the ticket, sends the listed parts again (every part when the answer lists none), then `/complete`. |
| `VERIFICATION_FAILED` | 422 | No | The stored file's size or type does not match what was declared, so it was deleted; or another file is stored under this upload's key. | Start a new upload. `retry()` gives the ticket up and asks for a new one. |
| `NO_SUCH_UPLOAD` | 410 | No | The multipart upload no longer exists: it was aborted or expired, and no file of it is stored. The server ends the upload with this answer: plugins hear `onAbort` with `reason: "rejected"`, and with a [database store](store.md) the row becomes `rejected`, so the bytes it reserved are free at once. | Start a new upload. `retry()` and `resume()` give the ticket up and ask for a new one. |
| `ALREADY_EXISTS` | 409 | No | Another file already has this multipart upload's key. | Start a new upload: `retry()` gives the ticket up and asks for a new one, under a new key. With a custom `key`, make keys unique, or the retry is refused the same way. |
| `RATE_LIMITED` | 429 | Yes | `authorize` or a plugin returned `rateLimited(seconds)`, sent with `Retry-After`, or another `CloudropError` with this code, sent without one; or the storage service was throttling while the server called it, sent with the bucket's `Retry-After` when it gave one. | Try again in a moment; the client waits at least the `Retry-After`. A wait longer than 20 seconds is not waited for: the file fails with this code, `error.retryAfter` says how many seconds to wait, and `retry()` asks again. `retry()` keeps the file's ticket and what is stored, or asks `/upload` again when the file had no ticket yet. |
| `STORAGE_ERROR` | 502 | Sometimes | The server's call to the storage service failed (retryable), or the storage refused it (not retryable). Your server log has the details. | When retryable, try again. Otherwise check the server log: often credentials, permissions or the bucket name. Either way `retry()` keeps the file's ticket and what is stored, or asks `/upload` again when the file had no ticket yet. |
| `SERVER_ERROR` | 500 | Sometimes | Something in the server failed: your `authorize`, `owner`, `onComplete` or a plugin threw, or cloudrop hit a bug. Retryable when the file is stored but `onComplete` or a hook did not finish, and while an environment setting is missing. With a database store, also retryable when the store failed ("could not reach its upload records"), when `quota` failed ("could not check your storage limit"), and while another request is completing the same file ("Another request is completing this upload", sent with `Retry-After: 2` and not logged). | Check the server log. When retryable, try again; the client does. Retryable or not, `retry()` keeps the file's ticket and what is stored; after a `/complete` it sends `/complete` alone, since the file may be complete. |
| `NOT_FOUND` | 404 | No | There is no cloudrop endpoint at the requested path. | Check that `basePath` matches on the server and the client. Once it does, `retry()` goes on where the file stopped, with the same ticket. |
| `INVALID_INPUT` | 400 | No | The request body is malformed: not a JSON object, no route name, no files, a bad file entry, an `idempotencyKey` that is not 16 to 128 letters, digits, `-` or `_`, wrong part numbers, a `keep` that is not `true` or `false`, or a `/complete-batch` that cannot be taken as a whole ([Server](server.md#completing-many-files-at-once)). The Node adapter also answers it for a request it cannot read. One case refuses a single file and lets the others of the same `/upload` go on: a name with NUL or a lone surrogate, or with a control character the route's own `key` cannot hold ([Server](server.md#the-upload-token-and-what-it-allows)). | Use the cloudrop client, or fix the request your own client sends. From the cloudrop client it means something on the way changed the request: `retry()` keeps the file's ticket and sends the request again. |

`authorize`, a plugin's `beforeUpload` and the route's `admit` may refuse `/upload`, or single files of it, with a
`CloudropError` of `UNAUTHORIZED`, `FORBIDDEN`,
`QUOTA_EXCEEDED`, `RATE_LIMITED`, `FILE_TOO_LARGE`, `FILE_TYPE_NOT_ALLOWED`, `TOO_MANY_FILES`, `INVALID_METADATA`,
`INVALID_INPUT` or `SERVER_ERROR`, answered with the status this table gives its code and with the `retryable` they
set. Any other code reaches the client as the generic, non-retryable `SERVER_ERROR`, and the server log names it (see
[Server](server.md#refuse-with-a-wait-or-another-code)).

A refusal from `authorize` is answered first, after only the request's shape and its metadata are checked: before the
files' type and size, before the account check (`ACCOUNT_CHANGED`) and before any plugin runs. A tab left open after
another sign-in that is also over its limit therefore gets `RATE_LIMITED`, not `ACCOUNT_CHANGED`. A plugin's
`beforeUpload` refusal comes after the account check.

A plugin's `afterVerify`, the route's [`onComplete`](server.md#oncomplete) and `onCompleteBatch`, and with a database
store a [`replace: true`](store.md#one-file-per-owner-replace) route's `onDelete` that
[refuses the replacement](store.md#refuse-a-deletion), may refuse `/complete` with a `CloudropError`
of `UNAUTHORIZED`, `FORBIDDEN`, `QUOTA_EXCEEDED`, `RATE_LIMITED`, `FILE_TOO_LARGE`, `FILE_TYPE_NOT_ALLOWED`,
`INVALID_METADATA`, `VERIFICATION_FAILED` or `SERVER_ERROR`, rebuilt as at `/upload`: the status this table gives its
code, its message, its `retryable` (always `true` for `RATE_LIMITED`), its `details` and a type refusal's `content`,
never its `parts`. Any other code, such as a storage driver's `STORAGE_DENIED`, reaches the client as the generic, non-retryable
`SERVER_ERROR`, and the server log names it. A retryable `afterVerify` refusal, and one with a code `/complete` cannot
send, keeps the object, so the client's retry can complete the file; only a refusal that is not retryable deletes it.
The same holds for a refusal `onComplete` returns.

## Client errors

These come from `cloudrop/client`. The first seven never come from the server.

| Code | Retryable | What it means | What to do |
| --- | --- | --- | --- |
| `NETWORK_ERROR` | Yes | No answer after every attempt: your server could not be reached, or the file could not reach the bucket. A bucket that refuses a `PUT` without CORS headers looks the same to a browser, or ends as `BUCKET_BLOCKED` when the browser reported no byte sent on any attempt. Also when the client's `headers` or `account` function threw, rejected, gave nothing usable or did not answer in time, so the request was not sent. | Check the connection and retry: `retry()` keeps the file's ticket and the parts already stored, sends `/complete` alone after a `/complete` that left the page, and asks `/upload` again when the file had no ticket yet. If every upload ends this way, check the bucket's CORS rule first (see [Troubleshooting](troubleshooting.md#every-upload-ends-in-network_error)). |
| `BUCKET_BLOCKED` | Yes | In a browser: every one of the six attempts of the file's `PUT` failed before the browser reported a byte sent, while your server answered a `/sign` between them. The usual cause is the bucket's CORS rule: it misses the page's origin or a header cloudrop signs, so the browser's preflight fails. A firewall or browser extension that blocks the storage host looks the same, and so, in Firefox, do a connection that drops and a bad signature (wrong storage credentials, or the server's clock off), since Firefox reports no progress for a body sent quickly whose answer is an error. With a `fetch` option, or outside a browser (React Native included, which has no CORS and no `navigator.onLine`), the client cannot tell this apart, and the file ends with `NETWORK_ERROR` instead. | Fix the rule: `npx cloudrop doctor --origin <the page's origin>` checks it (see [Troubleshooting](troubleshooting.md#uploads-fail-with-bucket_blocked)). Then `retry()`: it keeps the file's ticket and the parts already stored, and passes once the rule, the network or the credentials are fixed. |
| `UPLOAD_REJECTED` | No | The bucket refused the bytes as signed: a different size, type or checksum, a link refused even after renewal, or another refusal. | Start a new upload: `retry()` gives the ticket up and asks for a new one. When it keeps happening, check the server's clock and the credentials' permissions. |
| `ABORTED` | No | The upload was cancelled through `abort()` or the `signal`. | Nothing, unless the user wants to start again, with a new `start()` or `upload()`: `retry()` of a cancelled file sends nothing and answers `ABORTED`. |
| `UPLOAD_IN_USE` | No | `resume()` or `discard()` found the upload held in this page or another tab. | Finish or cancel it there, then try again: `retry()` of the refused `resume()` job runs its checks again. |
| `CLIENT_CLOSED` | No | `start()`, `upload()` or `resume()` on a client after its [`close()`](client.md#close-the-client), such as the last user's client after a sign-out. | Use the client of the user who is signed in now. `retry()` of the refused job answers `CLIENT_CLOSED` again. |
| `BROWSER_STORAGE_ERROR` | No | The browser's storage for unfinished uploads could not be read or written. Only `resumable()`, `resume()`, `discard()` and `forget()` answer it; `discard()` also when the browser refuses Web Locks. | Nothing for the upload: a browser storage failure never stops uploads; only resuming after a reload may not work. `retry()` of a `resume()` job refused with it reads the storage again. |
| `RATE_LIMITED` | Yes | The bucket answered `429` or `503` to every attempt, or a proxy in front of your server answered `429`. | Try again in a moment, or after `error.retryAfter` seconds when the answer gave a wait: `retry()` keeps the file's ticket and the parts already stored. |
| `STORAGE_ERROR` (from the bucket) | Yes | The bucket answered a `PUT` with `408`, a `5xx` other than `501`, S3's `400 RequestTimeout` (it stopped waiting for the body) or S3's `409 OperationAborted` (a conflicting operation was still running) on every attempt. A `501` ends the file with `UPLOAD_REJECTED` instead. | Retry the upload: `retry()` keeps the file's ticket and the parts already stored. |
| `NO_SUCH_UPLOAD` (from the bucket) | No | The bucket answered a part's `PUT` with `404 NoSuchUpload`: the multipart upload was aborted (in another tab, by the sweep or by the bucket's lifecycle rule). The same code and message as the server's. | Start a new upload: `retry()` gives the ticket up and asks for a new one. |
| `STORAGE_ERROR` (from your server) | Yes / No | Your server's call to the storage service failed or was refused, as in the [endpoint table](#upload-endpoint-errors): such as bad credentials, or Wrangler's local R2 refusing a multipart completion. | When retryable, retry. Otherwise check the server log. Either way `retry()` keeps the file's ticket, or asks `/upload` again when the file had none yet. |
| `SERVER_ERROR` | When HTTP 500+ | Your server sent an answer the client cannot read: a wrong `basePath`, a proxy's error page, or another cloudrop version. | Check that `basePath` points at the cloudrop handler and that server and client run the same cloudrop version. `retry()` keeps the file's ticket, or asks `/upload` again when the file had none yet; after a `/complete` it sends `/complete` alone, since the file may be complete. |
| `NOT_FOUND` | No | `resume()` found no unexpired record of that upload: it finished, was cancelled or expired, or persistence is off. `discard()` found it no longer listed: it finished, or was cancelled or discarded. | After `resume()`, start the upload again with `start()` or `upload()`: `retry()` of the refused job runs its checks again and finds the same. After `discard()`, read the list again: nothing is left to discard. |
| `INVALID_INPUT` | No | Wrong arguments: no route name, no `File`, options that are not an object, a `signal` that is not an `AbortSignal`, metadata that JSON cannot encode, a different file passed to `resume()`, or a wrong argument to `discard()` or `forget()`. | Fix the call: `retry()` of a job refused for its arguments answers the same refusal. For `resume()`, ask the user to pick the same file again and call `resume()` with it. |

A code the client does not know, from a newer server, passes through with its message.

## Storage driver and file API errors

These come from the storage driver, which you meet through `cloudrop.api` and in your server log. The handler turns
them into `RATE_LIMITED` or `STORAGE_ERROR` before a browser sees them (see [How errors travel](#how-errors-travel)).

| Code | Retryable | What it means | What to do |
| --- | --- | --- | --- |
| `INVALID_INPUT` | No | A bad argument: an invalid key, an `expiresIn` out of range, a `deletePrefix` prefix not ending in `/`, non-exact origins for `checkBucket`, or a size over the storage's limit. | Fix the argument; the message names it. |
| `STORAGE_UNREACHABLE` | Yes | The storage service could not be reached, or did not answer in time. | Check the endpoint and the network, then retry. |
| `STORAGE_DENIED` | No | The storage service refused the request: wrong access key, missing permission or wrong bucket name; or this server's clock is more than 15 minutes off; or a signed request expired. | Check the credentials, their permissions and the bucket name. For a clock error, sync the clock (NTP). |
| `STORAGE_ERROR` | Sometimes | The storage failed or timed out (retryable: a `5xx`, a `408`, `OperationAborted`, `RequestTimeout`), the bucket does not exist, the storage does not support the request (such as Wrangler's local R2 and `ListParts`), or another refusal. The message names the ones with a known cause: a byte range at or past the object's end (`416`, also any range of an empty object); an endpoint that redirects, or a bucket in another region (any `3xx`, `AuthorizationHeaderMalformed`); a conditional write that lost to another request (`ConditionalRequestConflict`: write the object again, or start a new multipart upload); an endpoint that is not an S3 API (see [Troubleshooting](troubleshooting.md#storage-calls-fail-with-no-object-listing-or-more-data-than-an-s3-answer-holds)). | When retryable, retry. Otherwise follow the message. |
| `RATE_LIMITED` | Yes | The storage service is throttling (`429` or `503`). | Retry after a short delay. |
| `NOT_FOUND` | No | The object does not exist. | Check the key. `headObject()` answers `null` instead, and `deleteObject()` succeeds. |
| `ALREADY_EXISTS` | No | A create-only write found an object with this key. | Choose a different key. |
| `NO_SUCH_UPLOAD` | No | The multipart upload no longer exists. | Start a new upload. |
| `INVALID_PART` | No | Parts are missing or have the wrong size at completion. | Upload them again, then complete. In `/complete`, the handler answers a retryable `STORAGE_ERROR` instead. |
| `CHECKSUM_MISMATCH` | No | The uploaded bytes do not match their checksum. | Upload them again. |

## Database store file API errors

With a [database store](store.md), `cloudrop.api.file`, `files`, `allFiles`, `usage`, `revokeUploads`, `expireUpload`, `deleteFile`,
`eraseOwner`, `reopenOwner`, `reconcile` and `sweep` answer these. Without a store each answers `INVALID_CONFIG`: "api.<name> needs a
database store. Pass store to createCloudrop." `allFiles` answers `INVALID_CONFIG` too with a store written by hand
that has no `listAll` method.

| Code | Retryable | What it means | What to do |
| --- | --- | --- | --- |
| `NOT_FOUND` | No | `deleteFile` found no completed file with this id: it never completed, the store has no row for it, or its completion was recorded while the call ran. That last file stays completed, with its object. | Check the id; it is the `file.id` the upload returned. For a file that completed during the call, call `deleteFile` again: the second call deletes it. |
| `INVALID_INPUT` | No | A bad argument. An id or owner that is not 1 to 255 characters, or has NUL or a lone surrogate. For `files` and `allFiles`: a `route` the server does not have, a `name`, `type`, `order` or `status` that is not one, a `limit` outside 1 to 1,000, a `cursor` no page returned or one of a listing with other options, and for `allFiles` an `owner` key that is there but `undefined`. For `sweep`: a `limit` outside 1 to 1,000, a `cursor` no sweep returned, or a `signal` without `all: true`. For `sweep` and `eraseOwner`: a `graceMs` outside 15 minutes to 30 days. Options that are not an object. | Fix the argument; the message names it. |
| `SERVER_ERROR` | Yes | The database failed or could not be reached ("The server could not reach its upload records."), or the route's `onDelete` threw in `deleteFile` ("onDelete failed for route …, so the file was kept."). The server log has the error. | Try again. A sweep leaves a failed row for its next run and counts it in `failed`, as `eraseOwner` does. |
| `INVALID_CONFIG` | No | `eraseOwner` and the sweep's erase pass only: [`erase.prefixes`](store.md#folders-no-row-tracks-eraseprefixes) threw, answered no list, or answered a folder that does not end in `/`, does not hold the owner as a whole segment, starts in the folder of a route without its own `prefix`, or that no key can start with (a leading slash, a `.` or `..` segment, a control character, over 1024 bytes). The owner is not marked; an owner whose erasure already finished still answers `done`. The sweep warns about it and counts the owner in `failed`. | Fix `erase.prefixes`. The message names the folder and the rule it broke, or says that it answered no list; a throw is the error's `cause`. |
| The code your `onDelete` returned | As you set it | `deleteFile` only: the route's [`onDelete` refused](store.md#refuse-a-deletion) by returning this `CloudropError`. The file was kept and nothing was logged. | Show the message. `eraseOwner` counts such a file in `refused` instead of answering an error. |

A storage failure is not an answer of these calls. `deleteFile` answers success with `cleaned: false` once the file's
row is deleted, `sweep` and `eraseOwner` count the file in `failed`, and each logs the storage error with the file's
id; the next sweep, or the next call, finishes the work.

## Configuration errors

| Code | Thrown by | What to do |
| --- | --- | --- |
| `INVALID_CONFIG` | `createCloudrop`, `route`, `r2`, `s3`, `createCloudropClient`, `indexedDbBlobStore`, `defineMinimalStore`, `toNextHandler`, `toNodeHandler`, a plugin's `extendRoute`, and the store adapters (`sqlStore`, `drizzleStore`, `prismaStore`); a store also throws it on its first call when a table or column is missing, which the handler logs while answering a retryable `SERVER_ERROR` | Fix the option the message names. A missing setting names its environment variable when there is one; a missing column names its table. |

Settings read from the environment (`CLOUDROP_SECRET`, `CLOUDROP_R2_*`, `CLOUDROP_S3_*`) are reported on the first
request instead of thrown, and `INVALID_CONFIG` then arrives in a result: the handler logs it (again only when the
message changes) and answers every request with a retryable `SERVER_ERROR` 500, every `cloudrop.api` call returns
`{ data: null, error }` with it, and a storage preset's own methods return it until its settings are complete. See
[Every request answers 500](troubleshooting.md#every-request-answers-500-server_error).

Why errors work this way: the error decisions in [docs/decisions](../decisions/README.md) and the design's
[failure classifier](../superpowers/specs/2026-11-15-cloudrop-design.md#62-failure-classifier).
