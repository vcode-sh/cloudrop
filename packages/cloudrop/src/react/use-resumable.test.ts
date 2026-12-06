// @vitest-environment happy-dom
// Contract: spec §6.1 and §6.2 (M4-B2, M4-B3, M4-B12): useResumable lists the client's resumable(), `[]` before the
// first read; useUpload's resumeUpload(upload, file) continues a record into that hook's `files`; discard() aborts one
// listed upload and updates every hook; forget() clears the namespace's records.
// Oracle: the page before the reload (persist-fixture's reloaded(): a four-part upload interrupted after two parts)
// leaves exactly one record; the fake IndexedDB holds what the browser keeps.

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResumableUpload } from "../client.ts";
import { createUploadHooks } from "../react.ts";
import { fourParts, gate, partThree, reloaded } from "../testing/persist-fixture.ts";
import { fast } from "../testing/react-fixture.ts";

const ids = (uploads: readonly { id: string }[] | null | undefined) => uploads?.map(({ id }) => id);
/** The ids of the records the fake IndexedDB holds. */
const stored = (setup: { db: { stored(): Record<string, unknown> } }) => Object.keys(setup.db.stored());

beforeEach(() => {
  // Every backoff wait becomes 0 ms.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("useResumable", () => {
  // About 100 ms: the four-part file is 24 MiB, sent and checksummed in process.
  it("lists the upload left before the reload, resumes it into files, and lists nothing once it is done", async () => {
    const setup = await reloaded(gate(partThree));
    const { useUpload, useResumable } = createUploadHooks({ client: setup.client });
    const { result } = renderHook(() => ({ hook: useUpload("files"), resumable: useResumable("files") }));
    const beforeRead = result.current.resumable.uploads;
    await waitFor(() => expect(result.current.resumable.uploads.map(({ id }) => id)).toEqual([setup.upload.id]), fast);
    const [record] = result.current.resumable.uploads;
    if (!record) throw new Error("useResumable listed no upload.");

    const answer = await act(() => result.current.hook.resumeUpload(record, fourParts()));
    await setup.drained();
    await waitFor(() => expect(result.current.resumable.uploads).toEqual([]), fast);

    expect({
      beforeRead,
      error: answer.error,
      files: result.current.hook.files.map((file) => `${file.name} ${file.status}`),
    }).toEqual({ beforeRead: [], error: null, files: ["b.bin done"] });
  });
});

describe("useResumable's discard() and forget()", () => {
  it("discard() aborts one listed upload without its file, and every hook's list reads again without it", async () => {
    const setup = await reloaded(gate(partThree));
    const { useResumable } = createUploadHooks({ client: setup.client });
    // A route's panel and a header badge over every route: the badge did not call discard() and still drops the upload.
    const { result } = renderHook(() => ({ panel: useResumable("files"), badge: useResumable() }));
    await waitFor(() => expect(ids(result.current.badge.uploads)).toEqual([setup.upload.id]), fast);
    // The waitFor above proved the list holds exactly this upload.
    const record = result.current.panel.uploads[0] as ResumableUpload<"files">;

    const answer = await act(() => result.current.panel.discard(record));
    await waitFor(() => expect(result.current.badge.uploads).toEqual([]), fast);

    expect({
      answer,
      listed: result.current.panel.uploads,
      requests: setup.sent(),
      pending: setup.fixture.server.fake.pendingUploads(),
    }).toEqual({ answer: { data: { aborted: true }, error: null }, listed: [], requests: ["POST /abort"], pending: 0 });
  });

  it("forget() deletes the namespace's records, and the list reads again empty", async () => {
    const setup = await reloaded(gate(partThree));
    const { useResumable } = createUploadHooks({ client: setup.client });
    const { result } = renderHook(() => useResumable("files"));
    await waitFor(() => expect(ids(result.current.uploads)).toEqual([setup.upload.id]), fast);

    const answer = await act(() => result.current.forget());

    expect({ answer, listed: result.current.uploads, stored: stored(setup) }).toEqual({
      answer: { data: { forgotten: 1 }, error: null },
      listed: [],
      stored: [],
    });
  });
});
