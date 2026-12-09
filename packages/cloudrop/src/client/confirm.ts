// How a file is completed on the server (M14-C8, M14-C9): by its own /complete, or, when the client batches, through
// a buffer that sends the files of one route that finished around the same time in one /complete-batch. Each file
// still gets its own answer, what /complete would have said for it, so its repairs, retries and doubts are the ones of
// an unbatched file (upload.ts).

import { type CloudropError, fail, type Result } from "../errors.ts";
import { type CompleteResponse, LARGE_BODY_BYTES } from "../protocol/types.ts";
import type { UploadContext } from "./context.ts";
import type { Endpoints } from "./endpoints.ts";
import { type Entry, isSettled } from "./entry.ts";
import { aborted } from "./failures.ts";
import type { Upload } from "./upload.ts";

export interface BatchCompleteOptions {
  /** The most files one /complete-batch call confirms: 1 to 100. Default 32. A route takes at most its `maxFiles`. */
  maxBatchSize?: number;
  /** How long a finished file waits for others, in milliseconds, before its batch is sent anyway. Default 1500. */
  flushDelayMs?: number;
  /**
   * The size of a job's first batch, such as 4, so its first files show as done early while the rest fill whole
   * batches. Default: `maxBatchSize`.
   */
  firstFlushSize?: number;
  /** How long a job's first finished file waits before the first batch is sent, in milliseconds. Default: `flushDelayMs`. */
  firstFlushDelayMs?: number;
}

type Answer = Result<CompleteResponse<unknown>>;

/** One finished file waiting for its batch, or in a batch that left. */
interface Waiting {
  upload: Upload;
  /** When the buffer is sent for this file alone, by the page's clock. */
  dueAt: number;
  /**
   * The file was cancelled. Still in the buffer, it left it then; in a call that has to be made again (a server
   * without the endpoint, a body over its cap), it is not sent a second time.
   */
  cancelled: boolean;
  settle(answer: Answer): void;
}

interface Buffer {
  waiting: Waiting[];
  timer?: ReturnType<typeof setTimeout>;
  /** The most tokens the route's server takes in one call, once it said so. */
  limit: number;
}

/** A batch's JSON body: `{"tokens":[` … `]}`, and each token in quotes with a comma. A token is ASCII. */
const bodyBytes = (batch: readonly Waiting[]) =>
  batch.reduce((bytes, { upload }) => bytes + upload.ticket.token.length + 3, 12);

/** context.confirm for a client with these batch settings, or without any: then each file has its own /complete. */
export function createConfirm(
  endpoints: Endpoints,
  options: Required<BatchCompleteOptions> | null,
): UploadContext["confirm"] {
  const alone = (upload: Upload) => endpoints.complete(upload.ticket.token);
  if (!options) return alone;
  const { maxBatchSize, firstFlushSize, flushDelayMs, firstFlushDelayMs } = options;
  const buffers = new Map<string, Buffer>();
  // The files in a buffer or in a call that left: a job has drained once each of its files is here or has settled.
  const held = new Set<Entry>();
  // The jobs whose first batch left: only the first one is sent early.
  const begun = new WeakSet<readonly Entry[]>();
  // What one call's body may weigh: the server's default cap, or less once it named its own (M14-C9).
  let budget = LARGE_BODY_BYTES;
  // A server older than 1.1 has no /complete-batch: from its first 404 on, this client asks /complete (M14-C8).
  let unbatched = false;

  /**
   * The server takes fewer tokens or a smaller body than the call of `sent` files and `size` bytes had: notes what it
   * said, and answers whether the same files can go again in smaller calls. Only when the limit makes the call
   * smaller, so one that explains nothing cannot loop.
   */
  function shrink(buffer: Buffer, { code, details }: CloudropError, sent: number, size: number): boolean {
    const limit = details?.limit ?? 0;
    if (details?.unit === "files" && limit >= 1 && limit < sent) {
      buffer.limit = limit;
      return true;
    }
    if (code !== "BODY_TOO_LARGE" || sent < 2 || limit >= size) return false;
    // Without a limit the body's budget halves, down to one token per call.
    budget = limit || size / 2;
    return true;
  }

  /** The files of `batch` still to send: one cancelled since it was first sent ends aborted here. */
  function wanted(batch: Waiting[]): Waiting[] {
    return batch.filter((file) => {
      if (file.cancelled) file.settle(fail(aborted()));
      return !file.cancelled;
    });
  }

  /** Each file of `batch` through its own /complete. */
  const singly = (batch: Waiting[]): void => {
    for (const file of batch) void alone(file.upload).then(file.settle);
  };

  /** The call for `batch` failed as a whole with `error`: sent another way when that can help, or every file's. */
  function failed(route: string, batch: Waiting[], error: CloudropError): void {
    const buffer = buffers.get(route) as Buffer;
    if (error.code === "NOT_FOUND") {
      unbatched = true;
      void send(route, wanted(batch));
    } else if (shrink(buffer, error, batch.length, bodyBytes(batch))) {
      buffer.waiting.unshift(...wanted(batch));
      check(route);
    }
    // The server refuses a call as a whole before anything runs (tokens of two owners, some with a row in the store
    // and some without): each file then asks for itself, which no such mix can refuse.
    else if (error.code === "INVALID_INPUT" && batch.length > 1) singly(wanted(batch));
    // Any other failure of the call is every file's: each retries, or fails, as after its own /complete.
    else for (const file of batch) file.settle({ data: null, error });
  }

  /** One call for `batch`, or each file's own /complete once the server showed it has no /complete-batch. */
  async function send(route: string, batch: Waiting[]): Promise<void> {
    if (unbatched) return singly(batch);
    if (batch.length === 0) return;
    const { data, error } = await endpoints.completeBatch(batch.map((file) => file.upload.ticket.token));
    if (error) return failed(route, batch, error);
    for (const [index, file] of batch.entries()) file.settle(data[index] as Answer);
  }

  /** Whether what waits is sent now: a batch is full, a file has waited its time, or a job has drained. */
  function isDue({ waiting, limit }: Buffer, now: number): boolean {
    const most = Math.min(maxBatchSize, limit);
    const early = waiting.some((file) => !begun.has(file.upload.entry.peers));
    return (
      waiting.length >= Math.min(most, early ? firstFlushSize : most) ||
      waiting.some((file) => file.dueAt <= now) ||
      waiting.some((file) => file.upload.entry.peers.every((peer) => isSettled(peer) || held.has(peer)))
    );
  }

  /** Sends what waits for `route` in batches while it is due, then waits for the file that is due first. */
  function check(route: string): void {
    const buffer = buffers.get(route) as Buffer;
    const { waiting } = buffer;
    clearTimeout(buffer.timer);
    while (waiting.length > 0 && isDue(buffer, Date.now())) {
      // As many as fit the count and the body's budget, at least one: a token alone is never over a server's cap.
      const most = Math.min(maxBatchSize, buffer.limit, waiting.length);
      let count = 1;
      while (count < most && bodyBytes(waiting.slice(0, count + 1)) <= budget) count++;
      const batch = waiting.splice(0, count);
      for (const file of batch) begun.add(file.upload.entry.peers);
      void send(route, batch);
    }
    if (waiting.length === 0) return;
    const due = Math.min(...waiting.map((file) => file.dueAt));
    buffer.timer = setTimeout(() => check(route), due - Date.now());
  }

  return (upload) => {
    if (unbatched) return alone(upload);
    const { entry } = upload;
    const { route } = entry.args;
    const buffer = buffers.get(route) ?? { waiting: [], limit: Infinity };
    buffers.set(route, buffer);
    return new Promise((resolve) => {
      const { signal } = entry.cancel;
      const file: Waiting = {
        upload,
        dueAt: Date.now() + (begun.has(entry.peers) ? flushDelayMs : firstFlushDelayMs),
        cancelled: false,
        settle(answer) {
          signal.removeEventListener("abort", cancel);
          held.delete(entry);
          resolve(answer);
        },
      };
      // A cancelled file leaves the buffer at once and ends aborted, with its /abort. One whose call already left is
      // not cut off: the server may complete it, and the answer decides (spec §6.2).
      function cancel() {
        file.cancelled = true;
        const at = buffer.waiting.indexOf(file);
        if (at === -1) return;
        buffer.waiting.splice(at, 1);
        file.settle(fail(aborted()));
      }
      signal.addEventListener("abort", cancel, { once: true });
      held.add(entry);
      buffer.waiting.push(file);
      check(route);
    });
  };
}
