// How the client sends a request to the upload server and reads its answer: one POST with the app's headers, the
// account of an /upload, a deadline for the whole answer, and cloudrop's error body turned into its error (spec §5,
// decision S16). endpoints.ts says what each endpoint sends and reads.

import { CloudropError, fail, ok, type Result } from "../errors.ts";
import { ACCOUNT_HEADER, type Endpoint, type ErrorBody } from "../protocol/types.ts";
import { parseRetryAfter, waitAtLeast } from "../retry-after.ts";
import { type Account, encodeAccount } from "./account.ts";
import { readErrorBody } from "./answers.ts";
import type { ClientFetch, ServerHeaders } from "./endpoints.ts";
import { aborted, accountFailed, headersFailed, serverBusy, serverUnreachable, unreadableAnswer } from "./failures.ts";
import { createKeepaliveBudget } from "./keepalive.ts";

// How long each call may wait for its whole answer, so a server that never answers cannot hold a file queued,
// completing or cancelling for good (M4-F3). /complete may list 10,000 parts, which the server verifies first.
const ASK_TIMEOUT_MS = 30_000;
export const COMPLETE_TIMEOUT_MS = 120_000;
export const ABORT_TIMEOUT_MS = 10_000;

/** The parsed body, or undefined (which JSON never is) when it is not JSON: every reader refuses it. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Older React Native's AbortSignal polyfill has only `aborted` and the abort event: no throwIfAborted, no reason.
const cancelled = () => new Error("The request was cancelled or timed out before it was sent.");

/** Rejects when `signal` fires, so a headers function that never settles cannot hold a request past its timeout. */
const rejectOnAbort = (signal: AbortSignal): Promise<never> =>
  new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(cancelled()), { once: true });
    if (signal.aborted) reject(cancelled());
  });

/** Calls `stop` when `signal` fires, or at once when it has; the returned function stops listening. */
export function onAbort(signal: AbortSignal | undefined, stop: () => void): () => void {
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  return () => signal?.removeEventListener("abort", stop);
}

/** `given` with names in lower case, as Headers keeps them, and the client's content-type last: it cannot be replaced. */
const jsonHeaders = (given?: HeadersInit): Record<string, string> => ({
  ...Object.fromEntries(new Headers(given)),
  "content-type": "application/json",
});

/** A non-2xx answer without cloudrop's error body. A 429 page says the cause is load, not a wrong basePath (S-7). */
const refusal = (status: number): CloudropError => (status === 429 ? serverBusy() : unreadableAnswer(status));

export interface PostOptions {
  signal?: AbortSignal;
  /** `signal` no longer stops the request once it is sent; the timeout still does. */
  answerOnceSent?: boolean;
  keepalive?: boolean;
  timeoutMs?: number;
}

// The body's retryable, parts and content are the error's options.
export const toError = (body: ErrorBody): CloudropError => new CloudropError(body.code, body.message, body);

/** What every request to the upload server shares. */
export interface Connection {
  headers?: ServerHeaders;
  account?: Account;
  /** Whether the browser sends its cookies for the server: "include" unless the app chose otherwise (M14-C12). */
  credentials?: RequestCredentials;
}

/** As send(), then reads a 2xx answer with `read`, which hears the answer's Retry-After in milliseconds. Never rejects. */
export type Post = <T>(
  endpoint: Endpoint,
  body: unknown,
  options: PostOptions,
  read: (json: unknown, retryAfterMs: number) => T | null,
) => Promise<Result<T>>;

export function createPost(
  basePath: string,
  fetch: ClientFetch,
  { headers: serverHeaders, account, credentials = "include" }: Connection = {},
): Post {
  // Built once, so without a function no request waits before fetch: pagehide's keepalive /abort is sent within the
  // event (M3-U33).
  const fixedHeaders = jsonHeaders(typeof serverHeaders === "function" ? undefined : serverHeaders);
  const budget = createKeepaliveBudget();
  /** The account header of an /upload, after the app's headers so that it wins; none for null or undefined. */
  async function accountHeader(signal: AbortSignal): Promise<Record<string, string>> {
    const value = typeof account === "function" ? await Promise.race([account(), rejectOnAbort(signal)]) : account;
    if (value === null || value === undefined) return {};
    const encoded = encodeAccount(value);
    if (encoded === null) throw new TypeError("The account function returned neither a user's id nor null.");
    return { [ACCOUNT_HEADER]: encoded };
  }
  /**
   * POSTs `body` as JSON and reads the whole answer within `timeoutMs`. Never rejects: no whole answer in time is
   * NETWORK_ERROR, as no answer is; ABORTED only when `signal` fired.
   */
  async function send(
    endpoint: Endpoint,
    body: unknown,
    { signal, answerOnceSent, keepalive, timeoutMs = ASK_TIMEOUT_MS }: PostOptions,
  ): Promise<Result<{ response: Response; text: string }>> {
    // Without AbortSignal.any (ruling M3-U16): one controller that the timeout and the caller's signal both abort.
    const controller = new AbortController();
    const stop = () => controller.abort();
    const timeout = setTimeout(stop, timeoutMs);
    const unhear = onAbort(signal, stop);
    // What a failure means depends on how far the request got: no headers, no account, or no answer.
    let failure: (cause: unknown) => CloudropError = headersFailed;
    let reserved = 0;
    try {
      // A request cancelled before it starts calls no headers function, which may refresh a token over the network.
      if (controller.signal.aborted) throw cancelled();
      // Inside the timeout and the caller's signal (M8-L6).
      const given =
        typeof serverHeaders === "function"
          ? jsonHeaders(await Promise.race([serverHeaders(), rejectOnAbort(controller.signal)]))
          : fixedHeaders;
      failure = accountFailed;
      const headers = endpoint === "upload" ? { ...given, ...(await accountHeader(controller.signal)) } : given;
      failure = serverUnreachable;
      const text = JSON.stringify(body);
      // Beyond the budget the request goes without keepalive: sent while the page lives, which one the browser refuses
      // is not (M11-R87). A token is ASCII, so the text's length is its bytes.
      reserved = budget.take(keepalive, text.length);
      if (answerOnceSent) unhear();
      // "include": a page on a trusted origin sends its session cookie, which authorize may read (S8).
      const response = await fetch(`${basePath}/${endpoint}`, {
        method: "POST",
        headers,
        body: text,
        credentials,
        signal: controller.signal,
        keepalive: reserved > 0,
      });
      // A body cut off on the way counts as no answer: for /complete, the server may have finished.
      return ok({ response, text: await response.text() });
    } catch (cause) {
      return fail(signal?.aborted ? aborted() : failure(cause));
    } finally {
      budget.give(reserved);
      clearTimeout(timeout);
      unhear();
    }
  }

  return async (endpoint, body, options, read) => {
    const sent = await send(endpoint, body, options);
    if (sent.error) return sent;
    const { response, text } = sent.data;
    const json = parseJson(text);
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), response.headers.get("date"));
    if (!response.ok) {
      const body = readErrorBody(json);
      return fail(waitAtLeast(body ? toError(body) : refusal(response.status), retryAfterMs));
    }
    const data = read(json, retryAfterMs);
    return data === null ? fail(unreadableAnswer(response.status)) : ok(data);
  };
}

/**
 * Whether the upload server at `basePath` is on another origin than the page. Only there does the browser ask a
 * preflight, which a 1.0 server refuses for an endpoint it does not know. False without a page (Node, a test), where
 * no CORS applies and a 404 is read as one.
 */
export function isCrossOrigin(basePath: string): boolean {
  const page = (globalThis as { location?: { href: string; origin: string } }).location;
  try {
    return page !== undefined && new URL(basePath, page.href).origin !== page.origin;
  } catch {
    // A base path no URL can be made of fails every request with its own error.
    return false;
  }
}
