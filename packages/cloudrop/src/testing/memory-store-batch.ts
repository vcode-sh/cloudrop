// The memory store's writes for many files of one `/complete-batch`, and the retry deadline of a failed completion
// (M14-F8). Each runs inside `atomic` like every other write, so an injected failure leaves nothing of the call written.

import type { ClaimOutcome, StoreBatch, Transition } from "../server/store.ts";
import type { Adjust, Atomic, MemoryTables, Write } from "./memory-store-methods.ts";
import { toRecord } from "./memory-store-reads.ts";
import type { RawFileRow } from "./store-rows.ts";

type Writes = Required<Omit<StoreBatch, "getMany">>;

/** How `claim` judges one row, and takes it when it may: `claim` and `claimBatch` share it, so they cannot differ. */
export function claimRow(
  row: RawFileRow | undefined,
  write: Write,
  { claim, now, leaseMs }: { claim: string; now: Date; leaseMs: number },
): ClaimOutcome {
  if (!row) return { kind: "missing" };
  if (row.status === "completed") return { kind: "completed", record: toRecord(row) };
  const leaseOver = (row.claimedAt?.getTime() ?? 0) < now.getTime() - leaseMs;
  if (row.status === "pending" || (row.status === "completing" && leaseOver)) {
    write.file({ ...row, status: "completing", claim, claimedAt: now, updatedAt: now });
    return { kind: "claimed" };
  }
  return row.status === "completing" ? { kind: "busy" } : { kind: "ended", record: toRecord(row) };
}

export function batchMethods({ files }: MemoryTables, atomic: Atomic, adjust: Adjust): Writes {
  return {
    claimBatch: (ids, claim, now, leaseMs) =>
      atomic("claimBatch", (write) => ids.map((id) => claimRow(files.get(id), write, { claim, now, leaseMs }))),

    completeBatch: (items, claim, now) =>
      atomic("completeBatch", (write): Transition[] => {
        const moved = new Map<string, { bytes: number; files: number }>();
        const transitions = items.map(({ id, result }): Transition => {
          const row = files.get(id);
          if (row?.status !== "completing" || row.claim !== claim) {
            return { changed: false, record: row ? toRecord(row) : null };
          }
          const done: RawFileRow = { ...row, status: "completed", result, completedAt: now, updatedAt: now };
          write.file(done);
          if (row.owner !== null) {
            const sum = moved.get(row.owner) ?? { bytes: 0, files: 0 };
            moved.set(row.owner, { bytes: sum.bytes + row.size, files: sum.files + 1 });
          }
          return { changed: true, record: toRecord(done) };
        });
        // One usage write per owner, by the sum of that owner's rows that changed.
        for (const [owner, sum] of moved) {
          adjust(write, owner, { reservedBytes: -sum.bytes, activeBytes: sum.bytes, files: sum.files }, now);
        }
        return transitions;
      }),

    retryUntil: (id, until, now) =>
      atomic("retryUntil", (write) => {
        const row = files.get(id);
        const open = row?.status === "pending" || row?.status === "completing";
        if (!row || !open || row.confirmRetryUntil !== null) return false;
        write.file({ ...row, confirmRetryUntil: until, updatedAt: now });
        return true;
      }),
  };
}
