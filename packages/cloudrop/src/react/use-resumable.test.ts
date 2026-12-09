// @vitest-environment happy-dom
// Contract: spec §6.1 and §6.2 (M4-B2, M4-B3, M4-B12): useResumable lists the client's resumable(), `[]` before the
// first read; useUpload's resumeUpload(upload, file) continues a record into that hook's `files`; discard() aborts one
// listed upload and updates every hook; forget() clears the namespace's records.
// Oracle: the page before the reload (persist-fixture's reloaded(): a four-part upload interrupted after two parts)
// leaves exactly one record; the fake IndexedDB holds what the browser keeps.

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRecords } from "../client/records.ts";
import type { ResumableUpload } from "../client.ts";
import { createUploadHooks } from "../react.ts";
import { fourParts, gate, partThree, persistFixture, reloaded } from "../testing/persist-fixture.ts";
import { fast } from "../testing/react-fixture.ts";

const ids = (uploads: readonly { id: string }[] | null | undefined) => uploads?.map(({ id }) => id);
/** The ids of the records the fake IndexedDB holds. */
const stored = (setup: { db: { stored(): Record<string, unknown> } }) => Object.keys(setup.db.stored());

/** A record of 50 MiB in five parts, saved in the order its test lists them: the same `savedAt` lists by id. */
const RECORD = {
  namespace: "",
  route: "photos",
  name: "a.bin",
  size: 52_428_800,
  type: "application/octet-stream",
  lastModified: 1_763_200_000_000,
  fingerprint: "ab".repeat(32),
  token: "token",
  key: "uploads/a.bin",
  partSize: 10_485_760,
  partCount: 5,
  savedAt: 1,
};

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

describe("useResumable(route, { where })", () => {
  it("lists the uploads the latest render's filter answers true for, also when the filter changes", async () => {
    const setup = persistFixture();
    const seed = createRecords(true);
    for (const { id, postId } of [
      { id: "a", postId: "p1" },
      { id: "b", postId: "p2" },
      { id: "c", postId: "p1" },
    ]) {
      seed.save({ ...RECORD, id, metadata: { postId }, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    }
    await setup.db.settled();
    const { useResumable } = createUploadHooks({ client: setup.client });
    const { result, rerender } = renderHook(
      ({ postId }) =>
        useResumable("photos", { where: (upload) => (upload.metadata as { postId: string }).postId === postId }),
      { initialProps: { postId: "p1" } },
    );
    await waitFor(() => expect(result.current.uploads).toHaveLength(2), fast);
    const first = ids(result.current.uploads);
    rerender({ postId: "p2" });

    expect({ first, second: result.current.uploads.map((upload) => [upload.id, upload.metadata]) }).toEqual({
      first: ["a", "c"],
      second: [["b", { postId: "p2" }]],
    });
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

  it("reads resumable() once on discard() without a self-triggered duplicate read race", async () => {
    const setup = await reloaded(gate(partThree));
    const spy = vi.spyOn(setup.client, "resumable");
    const { useResumable } = createUploadHooks({ client: setup.client });
    const { result } = renderHook(() => useResumable("files"));
    await waitFor(() => expect(ids(result.current.uploads)).toEqual([setup.upload.id]), fast);
    const readsBefore = spy.mock.calls.length;

    const [listed] = result.current.uploads;
    if (!listed) throw new Error("expected resumable upload");
    await act(() => result.current.discard(listed));

    expect({
      readsOnDiscard: spy.mock.calls.length - readsBefore,
      uploads: result.current.uploads,
      discarding: [...result.current.discardingIds],
    }).toEqual({ readsOnDiscard: 1, uploads: [], discarding: [] });
  });
});
