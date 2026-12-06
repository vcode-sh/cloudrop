import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { complete } from "../testing/complete-fixture.ts";
import { deleting } from "../testing/delete-fixture.ts";
import { gate, NOW } from "../testing/store-fixture.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

/** What deleteFile answers beside the id, inside the hour and a quarter in which the file's URLs could put it back. */
const first = { deleted: true, cleaned: false };
const again = { deleted: false, cleaned: false };

const unreachable = {
  code: "SERVER_ERROR",
  retryable: true,
  message: "The server could not reach its upload records. Try again in a moment.",
};

const kept = {
  code: "SERVER_ERROR",
  retryable: true,
  message:
    'onDelete failed for route "files", so the file was kept. Its error is in the server log; fix it and try again.',
};

describe("onDelete with api.deleteFile", () => {
  it("runs once with the completed row, the owner, reason deleted and the caller's context", async () => {
    const { fixture, memory, seen, uploaded, status } = deleting("transaction");
    const ticket = await uploaded();
    const { api } = fixture.cloudrop;
    const context = { actorId: "admin-1", why: "spam" };
    expect((await api.deleteFile(ticket.id, { context })).data).toEqual({ id: ticket.id, ...first });
    expect((await api.deleteFile(ticket.id)).data).toEqual({ id: ticket.id, ...again });
    expect(seen).toEqual([
      { id: ticket.id, owner: "u1", reason: "deleted", status: "completed", tx: true, context, request: false },
    ]);
    expect(await status(ticket.id)).toBe("deleted");
    expect(memory.appRows()).toEqual([`deleted ${ticket.id}`]);
  });

  it("a throw keeps the file, its bytes and its object, and deleteFile answers why", async () => {
    const { fixture, memory, state, uploaded, status, stored } = deleting("transaction");
    const ticket = await uploaded();
    const { api } = fixture.cloudrop;
    state.failing = true;
    expect(await api.deleteFile(ticket.id)).toEqual({ data: null, error: expect.objectContaining(kept) });
    expect([await status(ticket.id), await stored(ticket.key)]).toEqual(["completed", true]);
    expect(await memory.usage("u1")).toEqual({ reservedBytes: 0, activeBytes: 5, files: 1, erasure: null });
    expect(memory.appRows()).toEqual([]);
    expect(fixture.logger.errors).toEqual([
      {
        message: `cloudrop: onDelete failed for route "files" while deleting file ${ticket.id}.`,
        error: new Error("The audit table is down."),
      },
    ]);
    state.failing = false;
    expect((await api.deleteFile(ticket.id)).error).toBeNull();
    expect([await status(ticket.id), await stored(ticket.key)]).toEqual(["deleted", false]);
  });

  it("transaction: two deletions at once commit onDelete's writes once", async () => {
    const { fixture, memory, seen, state, uploaded } = deleting("transaction");
    const ticket = await uploaded();
    const paused = gate();
    state.pause = paused.pass;
    const { api } = fixture.cloudrop;
    const slow = api.deleteFile(ticket.id);
    await paused.arrived;
    expect((await api.deleteFile(ticket.id)).data).toEqual({ id: ticket.id, ...first });
    paused.open();
    expect((await slow).data).toEqual({ id: ticket.id, ...again });
    // Both ran, but the slow one found the row already deleted and rolled its writes back.
    expect(seen.map((call) => call.id)).toEqual([ticket.id, ticket.id]);
    expect(memory.appRows()).toEqual([`deleted ${ticket.id}`]);
  });

  // A hook can throw only because it lost the race, such as on an audit row keyed by the file: the file is gone all the
  // same, so the loser answers as for a file already deleted.
  it("an onDelete that throws after another deletion won answers the file deleted", async () => {
    const { fixture, memory, state, uploaded, status } = deleting("transaction");
    const ticket = await uploaded();
    state.unique = true;
    const paused = gate();
    state.pause = paused.pass;
    const { api } = fixture.cloudrop;
    const slow = api.deleteFile(ticket.id);
    await paused.arrived;
    expect((await api.deleteFile(ticket.id)).data).toEqual({ id: ticket.id, ...first });
    paused.open();
    expect(await slow).toEqual({ data: { id: ticket.id, ...again }, error: null });
    expect(await status(ticket.id)).toBe("deleted");
    expect(memory.appRows()).toEqual([`deleted ${ticket.id}`]);
  });

  it("a store failure after onDelete answers a retryable SERVER_ERROR and keeps the file", async () => {
    const { fixture, memory, uploaded, status } = deleting("transaction");
    const ticket = await uploaded();
    const { api } = fixture.cloudrop;
    memory.injectFailure("end", 0);
    expect((await api.deleteFile(ticket.id)).error).toEqual(expect.objectContaining(unreachable));
    expect(fixture.logger.errors.map((entry) => entry.message)).toEqual([
      `cloudrop: the store failed to delete file ${ticket.id}.`,
    ]);
    expect([await status(ticket.id), memory.appRows()]).toEqual(["completed", []]);
    expect((await api.deleteFile(ticket.id)).data).toEqual({ id: ticket.id, ...first });
  });
});

describe("onDelete with api.eraseOwner", () => {
  it("runs with reason erased and the context; a throw keeps the file, counted failed", async () => {
    const { fixture, seen, state, uploaded, status } = deleting("transaction");
    const ticket = await uploaded();
    const { api } = fixture.cloudrop;
    state.failing = true;
    const context = "account deleted";
    expect((await api.eraseOwner("u1", { context })).data).toEqual({
      requestedAt: NOW,
      revoked: 0,
      deleted: 0,
      refused: 0,
      cleaned: 0,
      failed: 1,
      // Still completed, so also a live file the run could not prove gone.
      waiting: 1,
      prefixed: 0,
      done: false,
    });
    expect(await status(ticket.id)).toBe("completed");
    state.failing = false;
    expect((await api.eraseOwner("u1", { context })).data).toMatchObject({ deleted: 1, failed: 0 });
    expect(await status(ticket.id)).toBe("deleted");
    const call = {
      id: ticket.id,
      owner: "u1",
      reason: "erased",
      status: "completed",
      tx: true,
      context,
      request: false,
    };
    expect(seen).toEqual([call, call]);
  });
});

describe("onDelete with replace", () => {
  it("runs for the replaced file with reason replaced and the replacing request", async () => {
    const { fixture, memory, seen, uploaded, status } = deleting("transaction", { replace: true });
    const previous = await uploaded();
    const next = await uploaded();
    expect(seen).toEqual([
      {
        id: previous.id,
        owner: "u1",
        reason: "replaced",
        status: "completed",
        tx: true,
        context: undefined,
        request: true,
      },
    ]);
    expect([await status(previous.id), await status(next.id)]).toEqual(["deleted", "completed"]);
    expect(memory.appRows()).toEqual([`replaced ${previous.id}`]);
    expect((await fixture.cloudrop.api.files({ owner: "u1" })).data?.items.map((file) => file.id)).toEqual([next.id]);
  });

  it("a throw keeps the previous file and fails /complete, which a retry finishes", async () => {
    const { fixture, memory, state, uploaded, upload, status } = deleting("transaction", { replace: true });
    const previous = await uploaded();
    const next = await upload();
    state.failing = true;
    const failed = await complete(fixture, next.token);
    expect([failed.status, failed.body.error]).toEqual([
      500,
      {
        code: "SERVER_ERROR",
        message: "The file was uploaded, but the server could not finish processing it. Try again in a moment.",
        retryable: true,
      },
    ]);
    expect([await status(previous.id), await status(next.id)]).toEqual(["completed", "pending"]);
    expect(await memory.usage("u1")).toEqual({ reservedBytes: 5, activeBytes: 5, files: 1, erasure: null });
    expect(memory.appRows()).toEqual([]);
    state.failing = false;
    expect((await complete(fixture, next.token)).status).toBe(200);
    expect([await status(previous.id), await status(next.id)]).toEqual(["deleted", "completed"]);
  });
});
