// Contract: ruling M3-U92 through the real client and server: which files ask /upload again and how often. A file
// /upload refuses with a retryable error (a storage call that failed while the server started it, M2-D13) asks /upload
// again for itself alone, within the six attempts and the backoff every request has (spec §6.2), counted from the
// job's own /upload; the other files start at once. retry() after the attempts ran out asks for a new ticket (M3-U31).
// Oracle: the requests the fixture saw, the files each /upload asked for, and the outcomes the job reports.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCloudropClient } from "../client.ts";
import { allowAnyone, route } from "../server/route.ts";
import { clientFixture, type Fault, statuses } from "../testing/client-fixture.ts";
import { offsetBytes } from "../testing/storage-contract.ts";

const files = route({ accept: "application/octet-stream", maxSize: "100MB", authorize: allowAnyone });

/** The server's per-file answers when starting the file in storage failed (storageFailure in server/http.ts). */
const storageDownRefusal = {
  code: "STORAGE_ERROR",
  message: "The storage service failed. Try again in a moment.",
  retryable: true,
};
const busyRefusal = {
  code: "RATE_LIMITED",
  message: "The storage service is busy. Try again in a moment.",
  retryable: true,
};

/** A 200 /upload answer whose only file is refused with `error`. */
const refusedAnswer = (error: object) => Response.json({ files: [{ kind: "rejected", error }] });

/** A client on the fake bucket; `fault` answers /upload in place of the server, and `asked` lists each one's files. */
function setup(fault: Fault) {
  const asked: string[][] = [];
  const fixture = clientFixture(
    { files },
    {
      fault: (call) => {
        if (call.label !== "POST /upload") return undefined;
        asked.push(JSON.parse(String(call.init.body)).files.map(({ name }: { name: string }) => name));
        return fault(call);
      },
    },
  );
  const client = createCloudropClient({ basePath: fixture.basePath, fetch: fixture.fetch });
  return { fixture, asked, client };
}

const fileOf = (name: string) => new File([offsetBytes(1000)], name, { type: "application/octet-stream" });

const outcomeOf = ({ status, error }: { status: string; error?: { code: string; retryable: boolean } }) =>
  error ? { status, code: error.code, retryable: error.retryable } : { status };

beforeEach(() => {
  // Every backoff wait becomes 0 ms.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a file /upload refuses with a retryable error", () => {
  it("asks /upload again and uploads the file when the second answer gives it a ticket", async () => {
    const { fixture, client } = setup(({ nth }) => (nth === 1 ? refusedAnswer(storageDownRefusal) : undefined));
    const { data } = await client.start("files", [fileOf("a.bin")]).done;
    expect({ outcomes: data?.files.map(outcomeOf), requests: fixture.requests }).toEqual({
      outcomes: [{ status: "done" }],
      requests: ["POST /upload", "POST /upload", "PUT object", "POST /complete"],
    });
  });

  it("ends the file failed with the refusal once six /upload attempts have refused it", async () => {
    const { fixture, client } = setup(() => refusedAnswer(busyRefusal));
    const result = await client.upload("files", [fileOf("a.bin")]);
    expect({
      error: { code: result.error?.code, message: result.error?.message, file: result.error?.file },
      requests: fixture.requests,
    }).toEqual({
      error: { code: "RATE_LIMITED", message: busyRefusal.message, file: { id: "1", name: "a.bin" } },
      requests: Array(6).fill("POST /upload"),
    });
  });

  it("asks again for the refused file alone, and the others upload without waiting for it", async () => {
    let firstDone = () => {};
    const firstStored = new Promise<void>((resolve) => {
      firstDone = resolve;
    });
    const { fixture, asked, client } = setup(async ({ nth, init, forward }) => {
      const answer = await forward(init);
      if (nth > 1) {
        // Answered only once a.bin has been completed: a client that held a.bin back for b.bin would never finish.
        await firstStored;
        return answer;
      }
      const { files: tickets } = await answer.json();
      return Response.json({ files: [tickets[0], { kind: "rejected", error: storageDownRefusal }] });
    });
    const job = client.start("files", [fileOf("a.bin"), fileOf("b.bin")]);
    job.subscribe(() => {
      if (statuses(job)[0] === "done") firstDone();
    });
    const { data } = await job.done;
    expect({
      asked,
      outcomes: data?.files.map(outcomeOf),
      puts: fixture.requests.filter((r) => r === "PUT object"),
    }).toEqual({
      asked: [["a.bin", "b.bin"], ["b.bin"]],
      outcomes: [{ status: "done" }, { status: "done" }],
      puts: ["PUT object", "PUT object"],
    });
  });

  it("asks a new ticket on retry() after the six attempts ran out", async () => {
    const { fixture, client } = setup(({ nth }) => (nth <= 6 ? refusedAnswer(storageDownRefusal) : undefined));
    const job = client.start("files", [fileOf("a.bin")]);
    const first = await job.done;
    const retried = await job.files[0]?.retry();
    expect({
      first: first.data?.files.map(outcomeOf),
      retried: retried && outcomeOf(retried),
      afterRetry: fixture.requests.slice(6),
    }).toEqual({
      first: [{ status: "failed", code: "STORAGE_ERROR", retryable: true }],
      retried: { status: "done" },
      afterRetry: ["POST /upload", "PUT object", "POST /complete"],
    });
  });
});
