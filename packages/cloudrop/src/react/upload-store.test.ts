// @vitest-environment happy-dom
// Contract: spec §6.1 (M4-B2, M4-B4, M4-B8, M4-B11) for what useUpload renders, through createUploadHooks on the real
// client and the fake server: `files` lists every file of the route's jobs in start order; `totals` and `isUploading`
// span those jobs; clear() keeps failed and running jobs; unmounting leaves the jobs running, and the next component on
// the route lists them; two components on one route share one list while other routes stay apart.
// Oracle: the server's verdicts for the route below, the requests the fixture saw and the statuses the client reports.

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudropError, createCloudropClient } from "../client.ts";
import { allowAnyone, route } from "../server/route.ts";
import type { Fault } from "../testing/client-fixture.ts";
import { gate } from "../testing/persist-fixture.ts";
import { fast, holdPut, hooksFixture, note, statuses } from "../testing/react-fixture.ts";
import { createUploadStore } from "./upload-store.ts";

const notes = route({ accept: "text/plain", maxSize: 16, authorize: allowAnyone });
const setup = (fault?: Fault) => hooksFixture({ notes, photos: notes }, fault);

beforeEach(() => {
  // Every backoff wait becomes 0 ms.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("what useUpload renders", () => {
  it("lists every file of the hook's uploads in start order, with totals that leave failed files out", async () => {
    const { useUpload } = setup();
    const { result } = renderHook(() => useUpload("notes", { multiple: true }));
    await act(() => result.current.upload(note("alpha", "a.txt")));
    // 20 bytes is over the route's 16: /upload refuses that file only.
    await act(() => result.current.upload([note("bravo!", "b.txt"), note("x".repeat(20), "big.txt")]));

    const { files, totals, isUploading } = result.current;
    expect({ files: statuses(files), code: files[2]?.error?.code, totals, isUploading }).toEqual({
      files: ["a.txt done", "b.txt done", "big.txt failed"],
      code: "FILE_TOO_LARGE",
      totals: {
        bytes: 11,
        size: 11,
        progress: 1,
        speed: 0,
        eta: null,
        done: 2,
        failed: 1,
        aborted: 0,
        skipped: 0,
        count: 3,
      },
      isUploading: false,
    });
  });

  it("clear() drops the jobs whose files all ended done or aborted, and keeps failed and running ones", async () => {
    // Holds c.txt (7 bytes) and d.txt (8 bytes); d.txt is then cancelled.
    const held = gate((call) => call.label === "PUT object" && (call.init.body as Blob).size >= 7);
    const { useUpload } = setup(held.fault);
    const { result } = renderHook(() => useUpload("notes"));
    await act(() => result.current.upload(note("alpha", "a.txt")));
    await act(() => result.current.upload(note("x".repeat(20), "big.txt")));
    let running: Promise<unknown> = Promise.resolve();
    act(() => {
      running = result.current.upload(note("charlie", "c.txt"));
      void result.current.upload(note("delta!!!", "d.txt"));
    });
    await waitFor(
      () => expect(statuses(result.current.files).slice(2)).toEqual(["c.txt uploading", "d.txt uploading"]),
      fast,
    );
    act(() => void result.current.files[3]?.abort());
    await waitFor(() => expect(result.current.files[3]?.status).toBe("aborted"), fast);
    act(() => result.current.clear());
    const cleared = statuses(result.current.files);
    act(() => held.open());
    await act(() => running);

    expect({ cleared, after: statuses(result.current.files) }).toEqual({
      // A failed file is kept: retry() can still send it, and the client still holds what it needs for that.
      cleared: ["big.txt failed", "c.txt uploading"],
      after: ["big.txt failed", "c.txt done"],
    });
  });

  it("leaves the upload running when the component unmounts, and shows it to the next mount", async () => {
    const held = holdPut(5);
    const { fixture, useUpload } = setup(held.fault);
    const first = renderHook(() => useUpload("notes"));
    let done: ReturnType<typeof first.result.current.upload> = Promise.resolve(null);
    act(() => {
      done = first.result.current.upload(note("alpha", "a.txt"));
    });
    await held.reached;
    first.unmount();
    const { result } = renderHook(() => useUpload("notes"));
    const remounted = statuses(result.current.files);
    held.open();
    const answer = await act(() => done);

    expect({
      remounted,
      status: answer?.data?.files[0]?.status,
      after: statuses(result.current.files),
      requests: fixture.requests,
    }).toEqual({
      remounted: ["a.txt uploading"],
      status: "done",
      after: ["a.txt done"],
      requests: ["POST /upload", "PUT object", "POST /complete"],
    });
  });

  it("shares one list between the components on a route, under StrictMode, and keeps other routes apart", async () => {
    const { fixture, useUpload } = setup();
    const options = { wrapper: StrictMode };
    const sender = renderHook(() => useUpload("notes"), options);
    const reader = renderHook(() => useUpload("notes"), options);
    const other = renderHook(() => useUpload("photos"), options);
    await act(() => sender.result.current.upload(note("alpha", "a.txt")));
    await act(() => other.result.current.upload(note("bravo", "b.txt")));

    expect({
      sender: statuses(sender.result.current.files),
      reader: statuses(reader.result.current.files),
      readerTotals: reader.result.current.totals.done,
      other: statuses(other.result.current.files),
      uploads: fixture.requests.filter((request) => request === "POST /upload").length,
    }).toEqual({ sender: ["a.txt done"], reader: ["a.txt done"], readerTotals: 1, other: ["b.txt done"], uploads: 2 });
  });

  it("delivers onEnd when a file settles between onEnd (layout effect) and subscribe (passive effect)", async () => {
    const { fixture } = setup();
    const client = createCloudropClient({ basePath: fixture.basePath, fetch: fixture.fetch, persist: false });
    const store = createUploadStore<unknown>();
    const events: string[] = [];
    const offEnd = store.onEnd((event) => events.push(event.kind));
    const job = client.start("notes", note("alpha", "a.txt"));
    store.add(job);
    await job.done;
    await Promise.resolve();
    const offSub = store.subscribe(() => {});
    offSub();
    offEnd();

    expect(events).toEqual(["done"]);
  });

  it("ignores a pending zero-file refuse() that resolves after clear()", () => {
    const store = createUploadStore<unknown>();
    const seq = store.begin();
    store.clear();
    store.refuse(seq, new CloudropError("CLIENT_CLOSED", "Closed."));
    expect(store.getSnapshot().startError).toBeNull();
  });
});
