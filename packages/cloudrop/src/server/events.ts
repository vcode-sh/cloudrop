// The server's lifecycle events (M14-F11): what `onEvent` is told, for metrics, traces and a record of failed
// completions. An event names files, routes, owners and codes; never a token, a signed URL or a credential.

import type { CloudropError, CloudropErrorCode, Result } from "../errors.ts";
import type { CompleteResponse, Endpoint } from "../protocol/types.ts";
import type { Logger } from "./plugins.ts";
import type { Awaitable } from "./route.ts";

/** Where in a completion a file failed. */
export type CompleteStage = "token" | "row" | "verify" | "after_verify" | "claim" | "on_complete" | "store";

/**
 * One thing the server did. A minor release may add a `type`, and a field to an existing one: keep a `default` branch
 * when you switch over `type`. `owner` is the store's owner of the file (the route's `owner` callback), null without
 * one; `durationMs` is the time the server spent on it.
 */
export type CloudropServerEvent =
  /** One `/upload` answered: how many files got a ticket and how many were refused. */
  | {
      type: "upload.started";
      route: string;
      owner: string | null;
      acceptedCount: number;
      rejectedCount: number;
      durationMs: number;
    }
  /** One file completed, by `/complete` or `/complete-batch`; `replayed` when a retry was answered from its row. */
  | {
      type: "upload.completed";
      route: string;
      fileId: string;
      key: string;
      size: number;
      owner: string | null;
      replayed: boolean;
      durationMs: number;
    }
  /**
   * One file's completion failed. `busy`: another request is completing it, so this is no failure of the file.
   * `cause` is what a callback or the store threw, when something did. `fileId` is null when the token did not verify.
   */
  | {
      type: "upload.complete_failed";
      route: string;
      fileId: string | null;
      owner: string | null;
      stage: CompleteStage;
      code: CloudropErrorCode;
      retryable: boolean;
      busy: boolean;
      cause?: unknown;
      durationMs: number;
    }
  /** One upload ended without a file: cancelled, refused by a check, never started, or expired. */
  | { type: "upload.aborted"; route: string; fileId: string; reason: "aborted" | "rejected" | "failed" | "expired" }
  /** One `/complete-batch` answered; each of its files also had its own event. */
  | {
      type: "batch_complete.finished";
      route: string;
      completedCount: number;
      replayedCount: number;
      failedCount: number;
      durationMs: number;
    }
  /** One `/sign` succeeded: a single-PUT renewal or signed multipart parts (with `deferredCreated` on first lazy open). */
  | {
      type: "sign.completed";
      route: string;
      fileId: string;
      kind: "single" | "parts";
      partCount: number;
      deferredCreated: boolean;
      durationMs: number;
    }
  /**
   * One request answered with a non-2xx error not already reported by `upload.complete_failed`: origin refusal,
   * body cap, auth/rate-limit/admission refusal on `/upload`, or a whole-request refusal on `/sign`, `/complete-batch`,
   * `/abort` or `/abort-batch`. Never carries tokens, headers or raw bodies.
   */
  | {
      type: "request.refused";
      endpoint: Endpoint | null;
      route: string | null;
      code: CloudropErrorCode;
      status: number;
      retryable: boolean;
      durationMs: number;
    };

export type OnEvent = (event: CloudropServerEvent) => Awaitable<void>;

/**
 * Calls `run` so that it cannot break an answer: a throw, or a rejected promise it returns, goes to `report` when there
 * is one and nowhere else. The application's logger and `onEvent` are both called this way.
 */
export function contain(run: () => unknown, report?: (error: unknown) => void): void {
  try {
    const result = run();
    // Promise.resolve adopts any thenable, so a rejection it forwards is handled too.
    if (typeof (result as PromiseLike<unknown> | undefined)?.then === "function") {
      Promise.resolve(result).catch((error: unknown) => report?.(error));
    }
  } catch (error) {
    report?.(error);
  }
}

/** Tells `onEvent`, when the server has one. A failing `onEvent` is logged and never changes an answer. */
export function emit(config: { onEvent: OnEvent | undefined; logger: Logger }, event: CloudropServerEvent): void {
  const { onEvent, logger } = config;
  if (!onEvent) return;
  contain(
    () => onEvent(event),
    // The logger may be the application's own, not yet contained: a failing logger must not escape either.
    (error) => contain(() => logger.error(`cloudrop: onEvent failed for a ${event.type} event.`, error)),
  );
}

/** What `onEvent` is told of a failed completion beside the error's code. */
interface FailureFacts {
  stage?: CompleteStage;
  /** Another request is completing the file: no failure of the file. */
  busy?: boolean;
  /** What a callback or the store threw. */
  cause?: unknown;
}

// A registered symbol, as the wait of retry-after.ts is: the store's code may come from a second copy of cloudrop.
const FACTS: unique symbol = Symbol.for("cloudrop.failure");

/** The facts noted on `error`; none for an error nothing was noted on. */
export const factsOf = (error: object): FailureFacts => (error as { [FACTS]?: FailureFacts })[FACTS] ?? {};

/**
 * Notes on a completion's error where it failed and what was thrown, for the event its endpoint emits. The error
 * carries them as it carries its wait, hidden from JSON, logs and the client. What was noted first stays: the step
 * that failed knows more than the steps around it.
 */
export function noted<T extends CloudropError>(error: T, facts: FailureFacts): T {
  Object.defineProperty(error, FACTS, { value: { ...facts, ...factsOf(error) }, configurable: true });
  return error;
}

/** One file's completion as its endpoint answers it, with what `onEvent` is told beside the answer. */
export interface Completed {
  answer: Result<CompleteResponse>;
  /** The owner on the file's row; null without a store, without a row, and for a route without `owner`. */
  owner: string | null;
  /** The answer comes from a completion recorded before this request. */
  replayed: boolean;
}

/** A completion that failed at `stage`, for a file whose row was not read. */
export const failedAt = (stage: CompleteStage, error: CloudropError): Completed => ({
  answer: { data: null, error: noted(error, { stage }) },
  owner: null,
  replayed: false,
});

/**
 * Tells `onEvent` how one file's completion ended. `route` is "" and `fileId` null for a token that did not verify:
 * nothing of it can be trusted, its route included.
 */
export function reportCompletion(
  config: { onEvent: OnEvent | undefined; logger: Logger },
  startedAt: number,
  file: { route: string; id: string } | null,
  { answer, owner, replayed }: Completed,
): void {
  const route = file?.route ?? "";
  const durationMs = Date.now() - startedAt;
  if (!answer.error) {
    const { id: fileId, key, size } = answer.data.file;
    emit(config, { type: "upload.completed", route, fileId, key, size, owner, replayed, durationMs });
    return;
  }
  const { code, retryable } = answer.error;
  const { stage = "store", busy = false, cause } = factsOf(answer.error);
  emit(config, {
    type: "upload.complete_failed",
    route,
    fileId: file?.id ?? null,
    owner,
    stage,
    code,
    retryable,
    busy,
    // Only when something was thrown: an event without a cause has no such key.
    ...(cause !== undefined && { cause }),
    durationMs,
  });
}
