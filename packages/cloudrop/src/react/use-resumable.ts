// useResumable (spec §6.1, M4-B3, M4-B12): the client's resumable() list, which leaves out the uploads this page holds
// (M4-F22), read after mount and whenever a job of the hooks may have changed it (job-tracker.ts). Only reads happen in
// the effect; StrictMode's second effect reads once more and changes nothing. A list is shown only by a render of the
// factory and the route it was read for (M11-R5).

import { useCallback, useEffect, useRef, useState } from "react";
import type { CloudropClient, Result, ResumableFilter, ResumableUpload } from "../client.ts";
import type { UseResumableResult } from "./types.ts";
import type { HookSource } from "./use-upload.ts";

/** Constants, so the server render and the first browser render agree. */
const NO_UPLOADS: readonly ResumableUpload[] = [];
const NO_IDS: ReadonlySet<string> = new Set();

/** A list as read, with what it was read for. */
interface Listed {
  source: HookSource | null;
  route: string | undefined;
  uploads: readonly ResumableUpload[];
}
const NOT_READ: Listed = { source: null, route: undefined, uploads: NO_UPLOADS };

/** The listed uploads `where` answers true for; one for which it throws is left out, as the client's filter does. */
function pick(uploads: readonly ResumableUpload[], where: ResumableFilter["where"]): readonly ResumableUpload[] {
  if (typeof where !== "function") return uploads;
  return uploads.filter((upload) => {
    try {
      return where(upload);
    } catch {
      return false;
    }
  });
}

export function useResumableWith(
  source: HookSource,
  route?: string,
  options?: ResumableFilter,
): UseResumableResult<string> {
  const [listed, setListed] = useState(NOT_READ);
  // The list this hook last returned: an inline `where` is a new function on every render, and must not make a new
  // array of the same uploads each time.
  const returned = useRef(NO_UPLOADS);
  const [discardingIds, setDiscardingIds] = useState(NO_IDS);
  // Calls in flight per id: a second press, refused UPLOAD_IN_USE at once, must not end the first one's hold.
  const inFlight = useRef(new Map<string, number>());
  // What the committed render lists, how many reads it has started, and this hook's own change listener.
  const shown = useRef({ source, route, reads: 0 });
  const listenerRef = useRef<(() => void) | undefined>(undefined);
  const refresh = useCallback(async (): Promise<Result<ResumableUpload[]>> => {
    const now = shown.current;
    // A refresh() kept from a render of another route or factory answers its caller and changes nothing here.
    const isShown = now.source === source && now.route === route;
    const read = isShown ? ++now.reads : 0;
    const client = source.client();
    const answer = client.error ? client : await client.data.resumable(route);
    // A read that answers after a newer one started, or after the route changed, must not replace the newer list.
    if (isShown && shown.current === now && read === now.reads) {
      setListed({ source, route, uploads: answer.data ?? NO_UPLOADS });
    }
    return answer;
  }, [source, route]);
  useEffect(() => {
    shown.current = { source, route, reads: 0 };
    void refresh();
    const onChange = () => void refresh();
    listenerRef.current = onChange;
    return source.onChange(onChange);
  }, [source, route, refresh]);
  // Until the read for this render's route answers, nothing: never the records of the route shown before. Filtered
  // here, on the list already read, so a `where` that changed (another album) needs no new read (M14-C2).
  const picked = pick(listed.source === source && listed.route === route ? listed.uploads : NO_UPLOADS, options?.where);
  const before = returned.current;
  const isSame = picked.length === before.length && picked.every((upload, index) => upload === before[index]);
  const uploads = isSame ? before : picked;
  returned.current = uploads;
  /**
   * Runs `change` on the client, then reads the list again, whatever it answered: a failed discard keeps its record.
   * Every other useResumable of the factory reads again too, since one route's discard shows in a list of every route.
   */
  const changeThenRead = useCallback(
    async <T>(change: (client: CloudropClient) => Promise<Result<T>>): Promise<Result<T>> => {
      const client = source.client();
      const answer = client.error ? client : await change(client.data);
      // Skip this hook's own listener: we await our single refresh() right below so discardingIds and uploads commit together.
      source.changed(listenerRef.current);
      await refresh();
      return answer;
    },
    [source, refresh],
  );
  const discard = useCallback(
    async (upload: ResumableUpload) => {
      // The client refuses a wrong argument at once, so its id is held only until then.
      const id = String(upload?.id);
      const count = (step: number) => {
        const calls = (inFlight.current.get(id) ?? 0) + step;
        if (calls > 0) inFlight.current.set(id, calls);
        else inFlight.current.delete(id);
        setDiscardingIds(new Set(inFlight.current.keys()));
      };
      count(1);
      try {
        return await changeThenRead((client) => client.discard(upload));
      } finally {
        count(-1);
      }
    },
    [changeThenRead],
  );
  const forget = useCallback(() => changeThenRead((client) => client.forget()), [changeThenRead]);
  return { uploads, discardingIds, refresh, discard, forget };
}
