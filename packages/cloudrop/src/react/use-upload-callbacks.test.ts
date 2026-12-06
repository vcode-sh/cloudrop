// @vitest-environment happy-dom
// Contract: spec 1.0 §1 (M12-H1 to M12-H3) through createUploadHooks on the real client and the fake server:
// `startError` holds the route's last start refused without a file row, set only by the latest start and cleared by
// the next one; `onError` hears every such refusal and every file that ends failed, with `error.file` set; `onUploaded`
// hears every file that ends done, on its first try or after retry(); a cancel is neither.
// Oracle: the requests the fixture saw, the server's verdicts for the route below and the outcomes the client resolves.

import { File as NodeFile } from "node:buffer";
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudropError } from "../client.ts";
import type { UseUploadOptions } from "../react.ts";
import { allowAnyone, route } from "../server/route.ts";
import { failPut, fast, holdPut, hooksFixture, note, statuses } from "../testing/react-fixture.ts";

const routes = {
  notes: route({ accept: "text/plain", maxSize: 16, authorize: allowAnyone }),
};
type Fault = Parameters<typeof hooksFixture>[1];
type Options = UseUploadOptions<undefined>;

/** Hooks on the route above, and what their callbacks heard, as "done a.txt" and "failed CLIENT_CLOSED -". */
function setup(fault?: Fault) {
  const hooks = hooksFixture(routes, fault);
  const heard: string[] = [];
  const options: Options = {
    onUploaded: (file) => heard.push(`done ${file.name}`),
    onError: (error) => heard.push(`failed ${error.code} ${error.file?.name ?? "-"}`),
  };
  return { ...hooks, heard, options };
}

/** A foreign File: the client refuses it with INVALID_INPUT before any file row exists (readFiles). */
const foreign = () => new NodeFile(["alpha"], "a.txt", { type: "text/plain" }) as unknown as File;

/** A file input on the notes route, and an output with the code of its startError. */
function Picker({ useUpload, options }: { useUpload: ReturnType<typeof setup>["useUpload"]; options: Options }) {
  const { getInputProps, startError } = useUpload("notes", options);
  return createElement(
    "div",
    null,
    createElement("input", { ...getInputProps(), "aria-label": "Files" }),
    createElement("output", null, startError?.code ?? "none"),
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

describe("useUpload's startError, onUploaded and onError", () => {
  it("shows a pick refused by a closed client in startError, sends nothing and calls onError once", async () => {
    const { fixture, close, useUpload, heard, options } = setup();
    const view = render(createElement(Picker, { useUpload, options }));
    await act(() => close());
    const input = view.getByLabelText("Files") as HTMLInputElement;
    const picked = new DataTransfer();
    picked.items.add(note("alpha", "a.txt"));
    input.files = picked.files;
    fireEvent.change(input);
    await waitFor(() => expect(view.container.querySelector("output")?.textContent).toBe("CLIENT_CLOSED"), fast);

    expect({ requests: fixture.requests, heard }).toEqual({ requests: [], heard: ["failed CLIENT_CLOSED -"] });
  });

  it("clears startError at the next start, and a refusal answered after a newer start does not set it", async () => {
    const { useUpload, heard, options } = setup();
    const { result } = renderHook(() => useUpload("notes", options));
    await act(() => result.current.upload(foreign()));
    const refused = result.current.startError?.code;
    await act(async () => {
      // Both start before the first one's refusal is read: only the latest start may set startError.
      const late = result.current.upload(foreign());
      await result.current.upload(note("bravo", "b.txt"));
      await late;
    });

    expect({ refused, after: result.current.startError, heard }).toEqual({
      refused: "INVALID_INPUT",
      after: null,
      // Every refusal is an event, even one that no longer sets startError.
      heard: ["failed INVALID_INPUT -", "failed INVALID_INPUT -", "done b.txt"],
    });
  });

  it("calls onError for a failed PUT, then onUploaded with retry()'s outcome once the retry is done", async () => {
    const broken = failPut(5);
    const hooks = hooksFixture(routes, broken.fault);
    const errors: CloudropError[] = [];
    const uploaded: unknown[] = [];
    const { result } = renderHook(() =>
      hooks.useUpload("notes", { onError: (error) => errors.push(error), onUploaded: (file) => uploaded.push(file) }),
    );
    await act(() => result.current.upload(note("alpha", "a.txt")));
    const id = result.current.files[0]?.id;
    broken.failing.on = false;
    const retried = await act(() => result.current.files[0]?.retry());
    await waitFor(() => expect(uploaded).toHaveLength(1), fast);

    expect({ errors: errors.map((error) => [error.code, error.file]), uploaded }).toEqual({
      errors: [["STORAGE_ERROR", { id, name: "a.txt" }]],
      uploaded: [retried],
    });
  });

  it("calls neither callback for a cancelled file", async () => {
    const held = holdPut(5);
    const { useUpload, heard, options } = setup(held.fault);
    const { result } = renderHook(() => useUpload("notes", options));
    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = result.current.upload(note("alpha", "a.txt"));
    });
    await act(() => held.reached);
    act(() => result.current.abort());
    held.open();
    await act(() => done);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    expect({ files: statuses(result.current.files), heard }).toEqual({ files: ["a.txt aborted"], heard: [] });
  });
});
