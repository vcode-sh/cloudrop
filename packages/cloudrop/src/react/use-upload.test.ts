// @vitest-environment happy-dom
// Contract: spec §6.1 (M4-B1, M4-B2, M4-B4) through createUploadHooks on the real client and the fake server: each
// file's controls act on that file and the hook's on every job; a wrong client option resolves INVALID_CONFIG; the
// input clears after a pick. What the hook renders: upload-store.test.ts.
// Oracle: the requests the fixture saw, the server's verdicts for the route below and the statuses the client reports.

import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InferableCloudrop } from "../client.ts";
import { createUploadHooks, type UploadHooks } from "../react.ts";
import { allowAnyone, route } from "../server/route.ts";
import type { Fault } from "../testing/client-fixture.ts";
import { firstOf, gate } from "../testing/persist-fixture.ts";
import { failPut, fast, holdPut, hooksFixture, note, statuses } from "../testing/react-fixture.ts";
import type { UploadItem } from "./types.ts";

const routes = {
  notes: route({ accept: "text/plain", maxSize: 16, authorize: allowAnyone }),
};

const setup = (fault?: Fault) => hooksFixture(routes, fault);
const count = (requests: string[], label: string) => requests.filter((request) => request === label).length;

/** A file input that takes several text files, and an output listing the hook's files. */
function Picker({ useUpload }: { useUpload: UploadHooks<InferableCloudrop>["useUpload"] }) {
  const { files, getInputProps } = useUpload("notes", { multiple: true, accept: "text/plain" });
  return createElement(
    "div",
    null,
    createElement("input", { ...getInputProps(), "aria-label": "Files" }),
    createElement("output", null, statuses(files).join(", ")),
  );
}

beforeEach(() => {
  // Every backoff wait becomes 0 ms.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useUpload", () => {
  it("resolves INVALID_CONFIG from upload(), resume() and refresh() when the client's options are wrong", async () => {
    // No leading slash: createCloudropClient refuses this basePath (readOptions in client.ts).
    const { useUpload, useResumable } = createUploadHooks({ basePath: "api/cloudrop" });
    const { result } = renderHook(() => ({ hook: useUpload("notes"), resumable: useResumable() }));
    const record = {
      id: "01M7M9TNBPHGF4ET6BM935W02V",
      route: "notes" as const,
      name: "a.txt",
      size: 5,
      type: "text/plain",
      lastModified: 0,
      expiresAt: "2026-11-18T00:00:00.000Z",
    };
    const answers = await act(() =>
      Promise.all([
        result.current.hook.upload(note("alpha", "a.txt")),
        result.current.hook.resumeUpload(record, note("alpha", "a.txt")),
        result.current.resumable.refresh(),
      ]),
    );

    expect({
      answers: answers.map((answer) => [answer?.data, answer?.error?.code]),
      files: result.current.hook.files,
      uploads: result.current.resumable.uploads,
    }).toEqual({
      answers: [
        [null, "INVALID_CONFIG"],
        [null, "INVALID_CONFIG"],
        [null, "INVALID_CONFIG"],
      ],
      files: [],
      uploads: [],
    });
  });

  it("binds each file's pause, resume, abort and retry to that file", async () => {
    const held = holdPut(5);
    const broken = failPut(6);
    const { useUpload } = setup(firstOf(held.fault, broken.fault));
    const { result } = renderHook(() => useUpload("notes", { multiple: true }));
    act(() => {
      void result.current.upload([note("alpha", "a.txt"), note("bravo!", "b.txt")]);
    });
    await waitFor(() => expect(statuses(result.current.files)).toEqual(["a.txt uploading", "b.txt failed"]), fast);
    const steps: string[][] = [];
    /** Runs `action` on the files of the latest render, then waits for `expected` and records it. */
    const step = async (action: (files: readonly UploadItem<unknown>[]) => unknown, expected: string[]) => {
      act(() => void action(result.current.files));
      await waitFor(() => expect(statuses(result.current.files)).toEqual(expected), fast);
      steps.push(statuses(result.current.files));
    };

    broken.failing.on = false;
    await step(([, b]) => b?.retry(), ["a.txt uploading", "b.txt done"]);
    await step(([a]) => a?.pause(), ["a.txt paused", "b.txt done"]);
    // The gate holds the resumed PUT too.
    await step(([a]) => a?.resume(), ["a.txt uploading", "b.txt done"]);
    await step(([a]) => a?.abort(), ["a.txt aborted", "b.txt done"]);

    expect(steps).toEqual([
      ["a.txt uploading", "b.txt done"],
      ["a.txt paused", "b.txt done"],
      ["a.txt uploading", "b.txt done"],
      ["a.txt aborted", "b.txt done"],
    ]);
  });

  it("pauses, resumes and aborts every job of the hook", async () => {
    const held = gate((call) => call.label === "PUT object" && (call.init.body as Blob).size < 7);
    const broken = failPut(7);
    const { useUpload } = setup(firstOf(held.fault, broken.fault));
    const { result } = renderHook(() => useUpload("notes"));
    act(() => {
      void result.current.upload(note("alpha", "a.txt"));
      void result.current.upload(note("bravo!", "b.txt"));
      void result.current.upload(note("charlie", "c.txt"));
    });
    const seen: string[][] = [];
    const settle = async (expected: string[]) => {
      await waitFor(() => expect(statuses(result.current.files)).toEqual(expected), fast);
      seen.push(statuses(result.current.files));
    };
    await settle(["a.txt uploading", "b.txt uploading", "c.txt failed"]);
    act(() => result.current.pause());
    await settle(["a.txt paused", "b.txt paused", "c.txt failed"]);
    act(() => result.current.resume());
    await settle(["a.txt uploading", "b.txt uploading", "c.txt failed"]);
    act(() => result.current.abort());
    await settle(["a.txt aborted", "b.txt aborted", "c.txt aborted"]);

    expect(seen).toEqual([
      ["a.txt uploading", "b.txt uploading", "c.txt failed"],
      ["a.txt paused", "b.txt paused", "c.txt failed"],
      ["a.txt uploading", "b.txt uploading", "c.txt failed"],
      // A failed file ends aborted too (FileHandle.abort).
      ["a.txt aborted", "b.txt aborted", "c.txt aborted"],
    ]);
  });

  it("uploads what the input picked and clears it, so that picking the same file again uploads it again", async () => {
    const { fixture, useUpload } = setup();
    const view = render(createElement(Picker, { useUpload }));
    const input = view.getByLabelText("Files") as HTMLInputElement;
    const file = note("alpha", "a.txt");
    const pick = () => {
      const picked = new DataTransfer();
      picked.items.add(file);
      input.files = picked.files;
      fireEvent.change(input);
      return input.value;
    };

    const values = [pick()];
    await waitFor(() => expect(view.container.querySelector("output")?.textContent).toBe("a.txt done"), fast);
    values.push(pick());
    await waitFor(
      () => expect(view.container.querySelector("output")?.textContent).toBe("a.txt done, a.txt done"),
      fast,
    );

    expect({
      attributes: [input.type, input.multiple, input.accept],
      values,
      uploads: count(fixture.requests, "POST /upload"),
    }).toEqual({ attributes: ["file", true, "text/plain"], values: ["", ""], uploads: 2 });
  });

  it("runs the hook's prepareFile on every upload: a skipped file is shown skipped, is no error, and clears", async () => {
    const { fixture, useUpload } = setup();
    const errors: string[] = [];
    const { result } = renderHook(() =>
      useUpload("notes", {
        prepareFile: (file) => (file.name === "b.txt" ? { skip: { reason: "duplicate" } } : undefined),
        onError: (error) => errors.push(error.code),
      }),
    );
    const answer = await act(() => result.current.upload([note("alpha", "a.txt"), note("bravo!", "b.txt")]));
    const shown = { files: statuses(result.current.files), isUploading: result.current.isUploading };
    act(() => result.current.clear());

    expect({
      shown,
      error: answer?.error,
      errors,
      puts: count(fixture.requests, "PUT object"),
      afterClear: result.current.files,
    }).toEqual({
      shown: { files: ["a.txt done", "b.txt skipped"], isUploading: false },
      error: null,
      errors: [],
      puts: 1,
      afterClear: [],
    });
  });

  it("isolates state and abort() per scope, passes per-call overrides and signal, and exposes fileMetadata", async () => {
    const anyMeta = { "~standard": { version: 1 as const, vendor: "test", validate: (value: unknown) => ({ value }) } };
    const tagged = route({ accept: "text/plain", maxSize: 100, fileMetadata: anyMeta, authorize: allowAnyone });
    const { useUpload } = hooksFixture({ tagged });
    const uploadedA: string[] = [];
    const uploadedB: string[] = [];
    const hookA = renderHook(() =>
      useUpload("tagged", {
        scope: "album-a",
        beforeStart: ({ files }) => files.map(() => ({ skip: { reason: "duplicate" } })),
        onUploaded: (file) => uploadedA.push(file.name),
      }),
    );
    const hookB = renderHook(() =>
      useUpload("tagged", {
        scope: "album-b",
        onUploaded: (file) => uploadedB.push(file.name),
      }),
    );
    // Default upload on scope A uses hook's beforeStart (skipped); per-call override bypasses it.
    await act(() => hookA.result.current.upload([note("alpha", "a.txt")]));
    await act(() =>
      hookA.result.current.upload([{ file: note("bravo", "b.txt"), metadata: { tag: "cover" } }], {
        beforeStart: undefined,
      }),
    );
    const cancelled = new AbortController();
    cancelled.abort();
    const abortedCall = await act(() =>
      hookB.result.current.upload([note("charlie", "c.txt")], { signal: cancelled.signal }),
    );
    expect({
      filesA: statuses(hookA.result.current.files),
      metaA: hookA.result.current.files.map((file) => file.fileMetadata),
      filesB: statuses(hookB.result.current.files),
      uploadedA,
      uploadedB,
      abortedCode: abortedCall?.error?.code,
    }).toEqual({
      filesA: ["a.txt skipped", "b.txt done"],
      metaA: [undefined, { tag: "cover" }],
      filesB: ["c.txt aborted"],
      uploadedA: ["b.txt"],
      uploadedB: [],
      abortedCode: "ABORTED",
    });
  });
});
