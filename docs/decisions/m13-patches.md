# M13: patch releases after 1.0.0

Rulings made for patch releases after 1.0.0, from what applications built on the published package reported.

### M13-P1: the development bucket check tests each allowed request origin, never the server's internal URL

- **Decision:** In `NODE_ENV=development`, the handler runs the full bucket check (`lifecycle`, `publicAccess`, and
  `cors` if the first request carries an allowed `Origin`) once on the first request, then checks `cors` alone
  (`checkBucketCors`) once for each additional allowed `Origin` it sees, up to `MAX_HINTED_ORIGINS` (16). An
  allowed origin is the request URL's own origin (same-origin pages) or an entry in `trustedOrigins`. Requests without
  an `Origin` header (native apps, servers) or with a refused `Origin` do not trigger a CORS check. `api.checkBucket()`
  and `cloudrop doctor` are unchanged and still audit `trustedOrigins` (or the origins passed to them) all at once.
- **Why:** Previously `warnAboutBucket` checked `[new URL(request.url).origin, ...trustedOrigins]` unconditionally on
  the first request. Any app running its upload server on a separate API host (including `examples/hono` on
  `localhost:5181` behind `examples/vite-react` on `localhost:5173`) or behind a TLS-terminating reverse proxy or
  tunnel saw a false CORS warning for its internal `http://` API URL — an origin no browser ever loads a page from.
  Apps that also list a native client's custom `Origin` in `trustedOrigins` (for example, alongside Better Auth) got a
  second false warning during web development for an origin that never sent a browser request. Checking each allowed
  request origin once keeps same-origin monoliths, cross-origin web apps, and webviews (`capacitor://`, `tauri://`,
  extensions) covered while eliminating both false positives without adding any public option.
- **If wrong:** A developer testing only from one origin in development will not be warned about a second unused
  `trustedOrigins` entry until a request arrives from that origin, or until they run `cloudrop doctor` /
  `api.checkBucket()`. A native client that chooses to send a synthetic `Origin` listed in `trustedOrigins` still
  triggers a check when it uploads in development, because the handler cannot distinguish a native client from a
  webview by origin string alone.
- **Status:** in force; amends `M2-D25`.
- **Visible in:** `src/server/handler.ts`, `src/server/bucket-check.ts`, `src/server/bucket-check.test.ts`,
  `docs/guide/server.md`, `docs/guide/bucket-setup.md`, `docs/guide/troubleshooting.md`.
