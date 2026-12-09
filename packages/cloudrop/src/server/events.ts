// The server's lifecycle events (M14-F11): what `onEvent` is told, for metrics, traces and a record of failed
// completions. An event names files, routes, owners and codes; never a token, a signed URL or a credential.

import type { CloudropErrorCode } from "../errors.ts";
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
