// An onDelete that refuses (M11-D3 to M11-D8): it returns a CloudropError, the file is kept, and each caller answers
// that error. A throw stays a failure.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudropError } from "../errors.ts";
import { complete } from "../testing/complete-fixture.ts";
import { deleting } from "../testing/delete-fixture.ts";
import { NOW } from "../testing/store-fixture.ts";

const HOUR = 3_600_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const denied = () => new CloudropError("FORBIDDEN", "An administrator's file may not be deleted.");

const failed = {
  code: "SERVER_ERROR",
  retryable: true,
  message:
    'onDelete failed for route "files", so the file was kept. Its error is in the server log; fix it and try again.',
};

describe("an onDelete that refuses, with api.deleteFile", () => {
  it("answers the hook's error as it is, keeps the file and logs nothing", async () => {
    const refusal = denied();
    let refusing = true;
    const { fixture, memory, uploaded, status, stored } = deleting("transaction", {
      answer: () => (refusing ? refusal : undefined),
    });
    const ticket = await uploaded();
    const { api } = fixture.cloudrop;
    const refused = await api.deleteFile(ticket.id);
    expect(refused).toEqual({ data: null, error: refusal });
    expect(refused.error).toBe(refusal);
    expect([await status(ticket.id), await stored(ticket.key)]).toEqual(["completed", true]);
    expect(await memory.usage("u1")).toEqual({ reservedBytes: 0, activeBytes: 5, files: 1, erasure: null });
    // The hook wrote through tx before it refused: rolled back with the deletion.
    expect([memory.appRows(), fixture.logger.errors]).toEqual([[], []]);
    refusing = false;
    expect((await api.deleteFile(ticket.id)).data).toEqual({ id: ticket.id, deleted: true, cleaned: false });
  });

  // An error rethrown from a cloudrop call inside the hook must never pass for the app's refusal.
  it("a thrown CloudropError is a failure, not a refusal", async () => {
    const thrown = denied();
    const { fixture, uploaded, status } = deleting("transaction", {
      answer: () => {
        throw thrown;
      },
    });
    const ticket = await uploaded();
    expect(await fixture.cloudrop.api.deleteFile(ticket.id)).toEqual({
      data: null,
      error: expect.objectContaining(failed),
    });
    expect(fixture.logger.errors.map((entry) => entry.message)).toEqual([
      `cloudrop: onDelete failed for route "files" while deleting file ${ticket.id}.`,
    ]);
    expect(fixture.logger.errors[0]?.error).toBe(thrown);
    expect(await status(ticket.id)).toBe("completed");
  });
});

describe("an onDelete that refuses, with api.eraseOwner", () => {
  it("counts the file refused and waiting, goes on with the next and is not done", async () => {
    const refusal = denied();
    let keep = "";
    const { fixture, memory, seen, uploaded, status } = deleting("transaction", {
      answer: ({ file }) => (file.id === keep ? refusal : undefined),
    });
    const older = await uploaded();
    vi.setSystemTime(NOW.getTime() + 60_000);
    const newer = await uploaded();
    keep = newer.id;
    // Past both files' URLs and the grace, so the run that deletes the older one also proves it clean.
    vi.setSystemTime(NOW.getTime() + 2 * HOUR);
    expect(await fixture.cloudrop.api.eraseOwner("u1")).toEqual({
      data: {
        requestedAt: new Date(NOW.getTime() + 2 * HOUR),
        revoked: 0,
        deleted: 1,
        refused: 1,
        cleaned: 1,
        failed: 0,
        waiting: 1,
        prefixed: 0,
        done: false,
      },
      error: null,
    });
    // Newest first: the refused file came before the one deleted.
    expect(seen.map((call) => call.id)).toEqual([newer.id, older.id]);
    expect([await status(newer.id), await status(older.id)]).toEqual(["completed", "deleted"]);
    expect(memory.appRows()).toEqual([`erased ${older.id}`]);
    expect(fixture.logger.errors).toEqual([]);
  });
});

describe("an onDelete that refuses, with replace", () => {
  it("/complete answers the refusal and records nothing; a later one runs the hooks again", async () => {
    const refusal = denied();
    let refusing = true;
    const { fixture, memory, seen, completions, uploaded, upload, status } = deleting("transaction", {
      replace: true,
      completing: true,
      answer: () => (refusing ? refusal : undefined),
    });
    const previous = await uploaded();
    const next = await upload();
    const refused = await complete(fixture, next.token);
    expect([refused.status, refused.body.error]).toEqual([
      403,
      { code: "FORBIDDEN", message: "An administrator's file may not be deleted.", retryable: false },
    ]);
    expect([await status(previous.id), await status(next.id)]).toEqual(["completed", "pending"]);
    expect(await memory.usage("u1")).toEqual({ reservedBytes: 5, activeBytes: 5, files: 1, erasure: null });
    expect([completions, memory.appRows()]).toEqual([[previous.id, next.id], [`completed ${previous.id}`]]);
    expect(fixture.logger.errors).toEqual([]);
    refusing = false;
    expect((await complete(fixture, next.token)).status).toBe(200);
    expect([await status(previous.id), await status(next.id)]).toEqual(["deleted", "completed"]);
    expect([seen.map((call) => call.id), completions]).toEqual([
      [previous.id, previous.id],
      [previous.id, next.id, next.id],
    ]);
    expect(memory.appRows()).toEqual([`completed ${previous.id}`, `completed ${next.id}`, `replaced ${previous.id}`]);
  });
});
