// The client's calls to the server's endpoints (spec §5): what each one sends and how its answer is read. Each answer
// is checked before it is used (decision S16). post.ts sends the requests.

import { type CloudropError, fail, ok, type Result } from "../errors.ts";
import type {
  CompleteResponse,
  MultipartTicket,
  SignedPart,
  SignedRequest,
  SingleTicket,
  UploadRequest,
} from "../protocol/types.ts";
import { waitAtLeast } from "../retry-after.ts";
import { readBatch, readCompleted, readSignedParts, readSignedRequest, readTickets } from "./answers.ts";
import { ABORT_TIMEOUT_MS, COMPLETE_TIMEOUT_MS, type Connection, createPost, toError } from "./post.ts";
import type { FileInput } from "./upload-options.ts";

/** How the client sends every request: the endpoints' POSTs and the bucket's PUTs. */
export type ClientFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * A ticket as the client holds it. A deferred multipart ticket is read as a multipart one without URLs, marked
 * `deferred` (answers.ts), and a single PUT rebuilt from its record has no URL either: /sign gives each when needed.
 */
export type Ticket = (Omit<SingleTicket, "put"> & { put?: SignedRequest }) | (MultipartTicket & { deferred?: true });

/** Headers for the upload server only, or a function, possibly async, that gives them before each request. */
export type ServerHeaders = HeadersInit | (() => HeadersInit | Promise<HeadersInit>);

export interface Endpoints {
  /**
   * POST /upload for every file at once: one entry per file, in order; a rejected file is its error, which carries the
   * answer's Retry-After (M3-U92). `idempotencyKey` names the ask: every retry of one ask sends the same. `signal`
   * stops the request only until it is sent: the server may reserve for one that left the page, and only the tickets
   * it answers can free that, so the caller waits for them (launch.ts, M11-R261). A body the server finds too large
   * is asked again in smaller pieces (M14-C7).
   */
  start(
    route: string,
    files: readonly FileInput[],
    metadata: unknown,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<Result<(Ticket | CloudropError)[]>>;
  /** POST /sign { token }: a new URL for a single PUT. */
  signSingle(token: string, signal: AbortSignal): Promise<Result<SignedRequest>>;
  /** POST /sign { token, parts }: one URL per asked part, nothing else. */
  signParts(token: string, parts: readonly number[], signal: AbortSignal): Promise<Result<SignedPart[]>>;
  /** POST /complete { token }, without the caller's signal: a cancel must not cut off a /complete the server may finish. */
  complete(token: string): Promise<Result<CompleteResponse<unknown>>>;
  /**
   * POST /complete-batch { tokens }, as complete() without a signal: one answer per token, in order, each what
   * /complete would have answered for it, a retryable one with the answer's Retry-After. An error of the call itself
   * is every token's (M14-C8).
   */
  completeBatch(tokens: readonly string[]): Promise<Result<Result<CompleteResponse<unknown>>[]>>;
  /**
   * POST /abort { token }, once, with keepalive so a closing tab still delivers it, while the keepalive budget lasts
   * (M11-R87); never rejects. `keep` asks the server to keep an object that landed: discard() sends it (M3-U94), and
   * so does a ticket whose doubt the server ended (M11-R201). `awaited` sends without keepalive: discard() alone, which
   * a live page waits for and whose result it reads (M3-U93, M3-U95). The answer's id is ignored.
   */
  abort(token: string, options?: { keep?: boolean; awaited?: boolean }): Promise<Result<true>>;
}

export function createEndpoints(basePath: string, fetch: ClientFetch, connection?: Connection): Endpoints {
  const post = createPost(basePath, fetch, connection);
  const start: Endpoints["start"] = async (route, files, metadata, idempotencyKey, signal) => {
    // JSON.stringify leaves out a metadata of undefined, as UploadRequest's optional fields allow.
    const request: UploadRequest = {
      route,
      files: files.map(({ file, metadata }) => ({ name: file.name, size: file.size, type: file.type, metadata })),
      metadata,
      idempotencyKey,
    };
    const answer = await post(
      "upload",
      request,
      { signal, answerOnceSent: true },
      // The 200's wait is the longest of its retryable refusals: a final one, such as FILE_TOO_LARGE, gets none.
      (json, retryAfterMs) =>
        readTickets(
          json,
          files.map(({ file }) => file),
        )?.map((ticket) =>
          "kind" in ticket ? ticket : waitAtLeast(toError(ticket), ticket.retryable ? retryAfterMs : 0),
        ) ?? null,
    );
    if (answer.error?.code !== "BODY_TOO_LARGE" || files.length < 2) return answer;
    // The server read nothing of a body over its cap, so nothing is reserved: the files are asked for again in pieces
    // that fit the limit it named, or in two halves when it named none, each under a key of its own, since a key ends
    // the pending rows of another ask with the same one (M14-C7). A piece still too large is cut again.
    const limit = answer.error.details?.limit;
    const pieces = limit ? Math.ceil(JSON.stringify(request).length / limit) + 1 : 2;
    const size = Math.ceil(files.length / pieces);
    const asks: ReturnType<Endpoints["start"]>[] = [];
    for (let at = 0; at < files.length; at += size) {
      asks.push(start(route, files.slice(at, at + size), metadata, `${idempotencyKey}-${asks.length}`, signal));
    }
    // A piece that failed as a whole fails each of its files with that error, the other pieces' files go on.
    const answers = await Promise.all(asks);
    return ok(
      answers.flatMap((answer, index) =>
        answer.error ? files.slice(index * size, (index + 1) * size).map(() => answer.error) : answer.data,
      ),
    );
  };
  return {
    start,
    signSingle: (token, signal) => post("sign", { token }, { signal }, readSignedRequest),
    signParts: (token, parts, signal) =>
      post("sign", { token, parts }, { signal }, (json) => readSignedParts(json, parts)),
    complete: (token) => post("complete", { token }, { timeoutMs: COMPLETE_TIMEOUT_MS }, readCompleted),
    completeBatch: (tokens) =>
      post(
        "complete-batch",
        { tokens },
        { timeoutMs: COMPLETE_TIMEOUT_MS },
        (json, retryAfterMs) =>
          readBatch(json, tokens.length)?.map((result) =>
            "code" in result ? fail(waitAtLeast(toError(result), result.retryable ? retryAfterMs : 0)) : ok(result),
          ) ?? null,
      ),
    // A failed /abort changes nothing for a cancelled upload; the lifecycle rule cleans up. discard(), which a live page
    // awaits and may run for many uploads at once, sends without keepalive (M3-U95) and so leaves the budget to cancels.
    abort: (token, { keep, awaited } = {}) =>
      // A `keep` that is not set stays out of the body, as JSON leaves out undefined.
      post(
        "abort",
        { token, keep: keep || undefined },
        { keepalive: !awaited, timeoutMs: ABORT_TIMEOUT_MS },
        () => true,
      ),
  };
}
