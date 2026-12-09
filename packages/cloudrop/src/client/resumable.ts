// The unfinished uploads this browser keeps (resume spec §2, §3.6, §3.7): listing them for a page that offers to
// resume, and forgetting them at sign-out. resume.ts continues one.

import { fail, ok, type Result } from "../errors.ts";
import { invalidInput, isPlainObject } from "../input.ts";
import { tryRead } from "./arguments.ts";
import type { UploadContext } from "./context.ts";
import type { ResumableUpload } from "./types.ts";

/**
 * The namespace's unfinished uploads, newest first, for `route` or every route, those `filter.where` picks: each with
 * its metadata, never with its token, key or fingerprint. The metadata is this listing's own copy: IndexedDB hands out
 * a clone on every read.
 */
export async function resumable(
  context: UploadContext,
  route?: string,
  filter?: unknown,
): Promise<Result<ResumableUpload[]>> {
  const where = tryRead(() => (filter as { where?: unknown } | null | undefined)?.where);
  if (filter !== undefined && (!isPlainObject(filter) || (where !== undefined && typeof where !== "function"))) {
    return fail(
      invalidInput("Pass resumable() a filter as { where }, a function that answers true for the uploads to list."),
    );
  }
  const listed = await context.records.list(context.namespace);
  if (listed.error) return listed;
  // An upload this client holds is continued through its own job, and resume() would refuse it (M4-F22).
  const claimed = new Set(Array.from(context.claims, ({ id }) => id));
  const uploads: ResumableUpload[] = listed.data
    .filter((record) => (route === undefined || record.route === route) && !claimed.has(record.id))
    // Exactly these fields (M3-U77, M14-C1).
    .map(({ id, route, name, size, type, lastModified, expiresAt, metadata, fileMetadata }) => ({
      id,
      route,
      name,
      size,
      type,
      lastModified,
      expiresAt,
      metadata,
      ...(fileMetadata === undefined ? {} : { fileMetadata }),
    }));
  if (context.sources.enabled) {
    await Promise.all(
      uploads.map(async (upload) => {
        upload.hasLocalSource = (await context.sources.get(upload.id)) !== null;
      }),
    );
  }
  // On the finished listing, `hasLocalSource` included, as useResumable filters. A `where` that throws for an upload
  // leaves that one out and the others listed (M14-C2).
  const passes = where as ((upload: ResumableUpload) => unknown) | undefined;
  return ok(passes ? uploads.filter((upload) => tryRead(() => passes(upload))) : uploads);
}

/** forget() deletes the client's namespace, forget({ all: true }) every record of this browser (M3-U78). */
export async function forget(context: UploadContext, options: unknown): Promise<Result<{ forgotten: number }>> {
  const all = options !== undefined;
  // Exactly { all: true }: forget(userId) would otherwise look as if it forgot that user.
  if (all && !tryRead(() => isPlainObject(options) && options.all === true && Object.keys(options).length === 1)) {
    return fail(
      invalidInput(
        "Call forget() for this client's unfinished uploads, or forget({ all: true }) for every one in this browser.",
      ),
    );
  }
  const cleared = await context.records.clear(all ? null : context.namespace);
  // The kept files go with the records, also when the records could not be read (M14-C13).
  await context.sources.clear(all);
  return cleared.error ? cleared : ok({ forgotten: cleared.data });
}
