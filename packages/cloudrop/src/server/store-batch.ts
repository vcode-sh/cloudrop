// The store's optional methods since 1.1 (M14-F8): reads and writes for many files of one `/complete-batch`, and the
// deadline of a file whose completion failed. Optional, so a store written for 1.0 keeps compiling and working: the
// server falls back to `get`, `claim` and `complete` per file, and refuses only the options that need a method.

import type { FileRecord } from "./file-record.ts";
import type { ClaimOutcome, Transition } from "./store.ts";

/**
 * Like every store method, each of these is one atomic unit that throws only on a database failure. The ids of one call
 * are distinct and at most 100.
 */
export interface StoreBatch {
  /**
   * `get` for several ids in one read: the rows that exist, in any order; an id without a row is left out. Without it
   * the server calls `get` once per id.
   */
  getMany?(ids: readonly string[]): Promise<FileRecord[]>;
  /**
   * `claim` for several rows, all with the same `claim`, in one unit: each row is judged exactly as `claim` judges it,
   * so the outcomes may differ per row, and every row it takes becomes `completing` with this claim and
   * `claimed_at = now`. The rows are locked in byte order of id whatever the order of `ids`, so two calls that overlap
   * never deadlock. A store may answer `busy` at once for a row another transaction holds, where `claim` would wait
   * for it: one file must not hold up the rest of its batch. Answers one outcome per id, in the order given. Without it
   * the server calls `claim` once per id, in byte order of id.
   */
  claimBatch?(ids: readonly string[], claim: string, now: Date, leaseMs: number): Promise<ClaimOutcome[]>;
  /**
   * `complete` without `replace` for several rows in one unit: each `completing` row holding `claim` becomes `completed`
   * with its `result` and `completed_at = now`, and each owner's counters move once, by the sum of the rows that
   * changed (reserved bytes down, active bytes and files up). A row in any other state is left as it is, as `complete`
   * leaves it. Answers one transition per item, in the order given. Without it the server calls `complete` once per
   * item.
   */
  completeBatch?(
    items: readonly { id: string; result: string | null }[],
    claim: string,
    now: Date,
  ): Promise<Transition[]>;
  /**
   * Records when a file whose completion failed may last be tried again: sets `confirm_retry_until = until` and
   * `updated_at = now` on a `pending` or `completing` row that has none. True when this call set it; false, and nothing
   * written, for a row that has one already (the first failure decides), for any other status, and for no row. A store
   * with it also answers overdue rows from `stale({ kind: "expire" })`. A route's `confirmationRetryWindowMs` needs it:
   * without it `createCloudrop` answers INVALID_CONFIG.
   */
  retryUntil?(id: string, until: Date, now: Date): Promise<boolean>;
}
