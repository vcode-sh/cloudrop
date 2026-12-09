// POST /complete for a stored token (M5 spec §5.5): the file's row decides. A completed row is answered from the
// store with no storage call and no hook; only a pending row is verified, and a guarded claim lets exactly one
// request run onComplete (store-complete-attempt.ts). `/complete-batch` does the same for many files
// (store-complete-batch.ts); the server reaches both through this module, which the store carries (M12-S1).

import { uploadedFile, verifyFile } from "./complete-steps.ts";
import type { EndpointInput, RouteConfig } from "./config.ts";
import { type Completed, failedAt } from "./events.ts";
import type { CloudropStore } from "./store.ts";
import { fileCalls } from "./store-calls.ts";
import { completeVerified, keptOpen, openRow, refuse, runAfterComplete } from "./store-complete-row.ts";
import type { UploadTokenPayload } from "./token.ts";

export { completeBatchStored } from "./store-complete-batch.ts";

export async function completeStored(
  { request, config }: EndpointInput,
  store: CloudropStore<unknown>,
  { token, route }: { token: UploadTokenPayload; route: RouteConfig },
): Promise<Completed> {
  const row = await fileCalls(store, config.logger, token).get();
  if (row.error) return failedAt("store", row.error);
  const file = uploadedFile(config, token, route);
  const opened = await openRow(config, store, { request, token, route, file }, row.data);
  if ("answer" in opened) return opened;
  // Storage and plugins run outside any transaction: no network call while a row lock is held.
  const verdict = await verifyFile(config, opened);
  if (verdict.kind === "refused") return refuse(opened, verdict);
  if (verdict.kind === "failed") return keptOpen(opened, verdict.error);
  const done = await completeVerified({ ...opened, attributes: verdict.attributes }, store);
  if (done.recorded) await runAfterComplete(config, route, [done.recorded], false);
  return done;
}
