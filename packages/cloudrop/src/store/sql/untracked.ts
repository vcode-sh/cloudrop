// What a store built with `usageTracking: "external"` answers where the usage table would be read or written (M14-D6,
// M14-D7). It keeps no counters and no erase mark, so nothing here names that table, which need not exist.

import { type CloudropError, configError } from "../../errors.ts";
import type { StoreErasure } from "../../server/store.ts";
import { binder } from "./bind.ts";
import { runStatement } from "./executor.ts";
import { RECOUNT } from "./outcomes.ts";
import type { SqlContext, StoreMethods } from "./reads.ts";
import { toUsage } from "./records.ts";

/** What `reserve` is refused with when it is given a limit: nothing here counts the bytes a quota would be held to. */
const externalQuota = (): CloudropError =>
  configError(
    "quota needs the store's usage counters, and this store was built with usageTracking: \"external\", which keeps none. Remove quota from createCloudrop and enforce your limits in the route's admit and onComplete, or build the store without usageTracking.",
  );

const noOwners = async (): Promise<{ owners: string[]; cursor: null }> => ({ owners: [], cursor: null });

/** `reserve` is the dialect's own, which names the usage table nowhere for a store that does not keep it. */
export function untrackedMethods(
  { executor, dialect, tables }: SqlContext,
  reserve: StoreMethods["reserve"],
): Pick<StoreMethods, "reserve" | "usage" | "reconcile" | "owners" | keyof StoreErasure> {
  return {
    // A limit silently ignored would be a quota that is configured and not enforced: refused, and nothing written.
    reserve: async (input, now) => {
      if (input.owner !== null && input.limit !== null) throw externalQuota();
      return reserve(input, now);
    },
    // Counted from the owner's rows as they are now, as reconcile counts them: one read of every row of the owner.
    async usage(owner) {
      const b = binder(dialect);
      const sql = `SELECT ${RECOUNT.reserved} AS reserved_bytes, ${RECOUNT.active} AS active_bytes,
        ${RECOUNT.files} AS files FROM ${tables.files} WHERE owner = ${b.text(owner)}`;
      return toUsage((await runStatement(executor, b.statement(sql)))[0]);
    },
    // No stored counter can have drifted, and no owner has one.
    reconcile: async () => false,
    owners: noOwners,
    // The erase mark lives in the usage table: nobody is marked, and marking is refused rather than half done, since
    // no reserve would read the mark.
    erasing: noOwners,
    erased: async () => false,
    reopen: async () => false,
    markErasure: async () => {
      throw configError(
        "api.eraseOwner needs the store's usage table, which keeps an owner's erase mark, and this store was built with usageTracking: \"external\". Refuse the owner's uploads in authorize, then call api.revokeUploads and api.deleteFile for each file api.files lists; or build the store without usageTracking.",
      );
    },
  };
}
