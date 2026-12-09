// Ending an upload as expired before its token does (M14-S10, M14-S11): a file whose retry window has passed, or one
// the app ends with `api.expireUpload`. The row is taken first: only the call whose `end` changed it removes anything.

import type { Result } from "../errors.ts";
import type { ServerConfig } from "./config.ts";
import { emit } from "./events.ts";
import { removeLeftovers } from "./leftovers.ts";
import { abortContexts, uploadsEnded } from "./plugin-hooks.ts";
import type { AbortContext } from "./plugins.ts";
import type { CloudropStore, FileRecord, Transition } from "./store.ts";
import { storeCall } from "./store-calls.ts";

const parsed = (json: string | null | undefined): unknown => (json == null ? undefined : JSON.parse(json));

/**
 * The onAbort context of a row's file. `auth` is the authorize snapshot of the file's token when the caller has the
 * token, otherwise null: a row does not keep it.
 */
function recordAbortContexts(record: FileRecord, auth: unknown, reason: AbortContext["reason"]): AbortContext[] {
  const { id, key, name, size, type, route } = record;
  const fileMetadata = parsed(record.fileMetadata);
  const file = { id, key, name, size, type, ...(fileMetadata !== undefined && { fileMetadata }) };
  return abortContexts({ route, metadata: parsed(record.metadata), auth }, [file], reason);
}

/**
 * A `pending` row becomes `expired`, releasing its reserved bytes; then its open multipart upload is aborted, its own
 * object deleted, and the plugins and onEvent told "expired". Answers as `end` does: `changed` says whether this call
 * expired it. What cannot be removed now is logged and left to the sweep's cleanup pass, which also marks the row
 * cleaned once none of its URLs can put an object back.
 */
export async function expirePending(
  config: ServerConfig,
  store: CloudropStore<unknown>,
  id: string,
  auth: unknown,
): Promise<Result<Transition>> {
  const ended = await storeCall(config.logger, `expire file ${id}`, () =>
    store.end(id, "pending", "expired", new Date()),
  );
  if (ended.error || !ended.data.changed) return ended;
  const { record } = ended.data;
  const removed = await removeLeftovers(config, record);
  if (removed.error) {
    config.logger.error(
      `cloudrop: could not remove what the expired upload ${id} left in the bucket. The sweep removes it later.`,
      removed.error,
    );
  }
  await uploadsEnded(config, recordAbortContexts(record, auth, "expired"));
  return ended;
}

/**
 * A row the sweep ended as expired. One that ended before its token did was past its retry window: the plugins are
 * told, as when a `/complete` finds it so, without a token. At a token's own expiry no plugin runs, as before 1.1.
 * onEvent hears of both.
 */
export async function sweptExpired(config: ServerConfig, record: FileRecord): Promise<void> {
  if (record.expiresAt.getTime() > Date.now())
    return uploadsEnded(config, recordAbortContexts(record, null, "expired"));
  emit(config, { type: "upload.aborted", route: record.route, fileId: record.id, reason: "expired" });
}
