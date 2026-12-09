// Contract: M14-C3 to M14-C6 through the real client on the real handler: a file's own metadata travels with it to the
// route's callbacks; prepareFile changes a file and its metadata before /upload, a few files at a time, and its throw
// or its file's cancel ends that file only, also when the function ignores its signal; beforeStart skips files, which
// end `skipped` and are no error of the job; with chunkSize the first chunk uploads while a later one is still
// prepared, and a chunk refused for a reason that holds for the job ends the chunks not yet asked; a retry prepares a
// file that failed there again, never one that passed, and asks for it once; and an /upload body the server finds too
// large fails as it did in 1.0.
// Oracle: what the route's onComplete answered for each file, the bodies of the /upload requests the fixture read, and
// the statuses and counts the rules give, worked by hand.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudropError, createCloudropClient, type FileOutcome, type UploadJob } from "../client.ts";
import { allowAnyone, route } from "../server/route.ts";
import type { StandardSchema } from "../server/schema.ts";
import { clientFixture, type Fault, serverError, statuses } from "../testing/client-fixture.ts";
import { bodiesOf } from "../testing/persist-fixture.ts";

/** Takes `{ width, height }` with two numbers, and nothing else. */
const dimensions: StandardSchema = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => {
      const { width, height } = (value ?? {}) as Record<string, unknown>;
      return typeof width === "number" && typeof height === "number"
        ? { value: { width, height } }
        : { issues: [{ message: "width and height must be numbers" }] };
    },
  },
};
const photos = route(
  {
    accept: ["image/heic", "image/jpeg"],
    maxSize: 64,
    maxFiles: 100,
    fileMetadata: dimensions,
    authorize: allowAnyone,
  },
  { onComplete: ({ file, fileMetadata }) => ({ type: file.type, fileMetadata }) },
);

function setup(server: object = {}) {
  const asked = bodiesOf("POST /upload");
  const fixture = clientFixture({ photos }, { fault: asked.fault, ...server });
  const client = createCloudropClient({ basePath: fixture.basePath, fetch: fixture.fetch, persist: false });
  const uploads = () => fixture.requests.filter((request) => request === "POST /upload").length;
  return {
    fixture,
    client,
    uploads,
    bodies: asked.bodies as { files: Record<string, unknown>[]; idempotencyKey: string }[],
  };
}

/** A photo of `size` bytes; sizes tell the files apart. */
const photo = (size: number, name = `${size}.jpg`, type = "image/jpeg") => new File(["p".repeat(size)], name, { type });
const photosOf = (count: number) => Array.from({ length: count }, (_, index) => photo(index + 1));
const SIZE = { width: 4, height: 3 };
/** An outcome as the contract fixes it: what onComplete answered, the error's code, or the skip. */
const view = (outcome: FileOutcome<unknown>) =>
  outcome.status === "done"
    ? outcome.result.data
    : outcome.status === "skipped"
      ? [outcome.status, outcome.skip, outcome.error.code, outcome.error.details?.reason]
      : [outcome.status, outcome.error.code, outcome.error.file?.name];

/** Resolves once the job's statuses pass `test`. */
function until(job: UploadJob<unknown>, test: (statuses: string[]) => boolean): Promise<void> {
  return new Promise((resolve) => {
    const check = () => test(statuses(job)) && resolve();
    job.subscribe(check);
    check();
  });
}

beforeEach(() => {
  // Every backoff wait becomes 0 ms.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a file's own metadata", () => {
  it("reaches the route with its file, and a file whose metadata the route refuses fails alone", async () => {
    const { client, bodies } = setup();
    const files = [{ file: photo(1), metadata: SIZE }, { file: photo(2), metadata: { width: "wide" } }, photo(3)];
    const { data } = await client.upload("photos", files as never);

    expect({ sent: bodies[0]?.files.map((file) => file.metadata), outcomes: data?.files.map(view) }).toEqual({
      sent: [SIZE, { width: "wide" }, undefined],
      outcomes: [
        { type: "image/jpeg", fileMetadata: SIZE },
        ["failed", "INVALID_METADATA", "2.jpg"],
        ["failed", "INVALID_METADATA", "3.jpg"],
      ],
    });
  });
});

describe("prepareFile and beforeStart", () => {
  it("re-types an untyped file, attaches its metadata, and skips a duplicate before /upload", async () => {
    const { client, bodies, uploads } = setup();
    const job = client.start("photos", [photo(1, "a.heic", ""), photo(2, "b.jpg")], {
      // The browser named no type for the .heic file, which the route would refuse as application/octet-stream.
      prepareFile: (file) => ({
        file: file.type === "" ? new File([file], file.name, { type: "image/heic" }) : undefined,
        metadata: SIZE,
      }),
      beforeStart: ({ files }) =>
        files.map(({ file }) =>
          file.name === "b.jpg" ? { skip: { reason: "duplicate", data: { of: "f1" } } } : undefined,
        ),
    });
    const { data, error } = await job.done;
    const { files, totals } = job.getSnapshot();

    expect({
      error,
      outcomes: data?.files.map(view),
      asked: bodies.map((body) => body.files),
      uploads: uploads(),
      snapshot: files.map((file) => [file.status, file.skip?.reason]),
      totals: [totals.done, totals.skipped, totals.count, totals.progress],
    }).toEqual({
      error: null,
      outcomes: [
        { type: "image/heic", fileMetadata: SIZE },
        ["skipped", { reason: "duplicate", data: { of: "f1" } }, "ABORTED", "skipped"],
      ],
      asked: [[{ name: "a.heic", size: 1, type: "image/heic", metadata: SIZE }]],
      uploads: 1,
      snapshot: [
        ["done", undefined],
        ["skipped", "duplicate"],
      ],
      totals: [1, 1, 2, 1],
    });
  });

  it("answers a skipped file of upload(route, file) as its ABORTED error, with the reason as data", async () => {
    const { client, uploads } = setup();
    const { data, error } = await client.upload("photos", photo(1), {
      prepareFile: () => ({ skip: { reason: "duplicate" } }),
    });
    expect({ data, error: [error?.code, error?.details?.reason, error?.file?.name], uploads: uploads() }).toEqual({
      data: null,
      error: ["ABORTED", "skipped", "1.jpg"],
      uploads: 0,
    });
  });

  it("fails only the file whose prepareFile throws, keeps a CloudropError as thrown, and prepares it again on retry", async () => {
    const { client } = setup();
    const tooLarge = new CloudropError("FILE_TOO_LARGE", "This photo is over 4000 pixels wide. Pick a smaller one.");
    let broken = true;
    const job = client.start("photos", photosOf(3), {
      prepareFile: (file) => {
        if (file.size === 2 && broken) throw new Error("the EXIF reader failed");
        if (file.size === 3) throw tooLarge;
        return { metadata: SIZE };
      },
    });
    const { data, error } = await job.done;
    broken = false;
    const [second] = (await job.retry()).data?.files.slice(1) ?? [];

    expect({
      outcomes: data?.files.map(view),
      error: [error?.code, (error?.cause as CloudropError | undefined)?.cause],
      retried: second && view(second),
    }).toEqual({
      outcomes: [
        { type: "image/jpeg", fileMetadata: SIZE },
        ["failed", "INVALID_INPUT", "2.jpg"],
        ["failed", "FILE_TOO_LARGE", "3.jpg"],
      ],
      error: ["INVALID_INPUT", new Error("the EXIF reader failed")],
      retried: { type: "image/jpeg", fileMetadata: SIZE },
    });
  });

  it("ends a file cancelled while it is prepared, fires its signal, and never asks for it", async () => {
    const { client, bodies } = setup();
    let fired = false;
    const job = client.start("photos", photosOf(2), {
      prepareFile: (file, { signal }) =>
        file.size === 2
          ? { metadata: SIZE }
          : new Promise((resolve) => {
              signal.addEventListener("abort", () => {
                fired = true;
                resolve(undefined);
              });
            }),
    });
    const preparing = statuses(job);
    job.files[0]?.abort();
    const { data } = await job.done;

    expect({
      preparing,
      fired,
      outcomes: data?.files.map(view),
      asked: bodies.map((body) => body.files.length),
    }).toEqual({
      preparing: ["preparing", "preparing"],
      fired: true,
      outcomes: [["aborted", "ABORTED", "1.jpg"], { type: "image/jpeg", fileMetadata: SIZE }],
      asked: [1],
    });
  });

  it("runs at most prepareConcurrency prepareFile calls at once", async () => {
    const { client } = setup();
    let running = 0;
    let most = 0;
    const { error } = await client.upload("photos", photosOf(5), {
      prepareConcurrency: 2,
      prepareFile: async () => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 0));
        running--;
        return { metadata: SIZE };
      },
    });

    expect({ error, most }).toEqual({ error: null, most: 2 });
  });

  it("ends a file whose prepareFile ignores its signal at once, and gives its turn to the next file", async () => {
    const { client, uploads } = setup();
    const job = client.start("photos", photosOf(2), {
      prepareConcurrency: 1,
      prepareFile: (file) => (file.size === 1 ? new Promise<undefined>(() => {}) : { metadata: SIZE }),
    });
    job.files[0]?.abort();
    const { data } = await job.done;

    expect({ outcomes: data?.files.map(view), uploads: uploads() }).toEqual({
      outcomes: [["aborted", "ABORTED", "1.jpg"], { type: "image/jpeg", fileMetadata: SIZE }],
      uploads: 1,
    });
  });

  it("ends a job closed while its beforeStart never answers: close() returns and done resolves", async () => {
    const { client, uploads } = setup();
    const called = Promise.withResolvers<void>();
    const job = client.start("photos", photosOf(2), {
      beforeStart: () => {
        called.resolve();
        return new Promise<undefined>(() => {});
      },
    });
    await called.promise;
    await client.close();
    const { data } = await job.done;

    expect({
      outcomes: data?.files.map((file) => file.status),
      uploads: uploads(),
    }).toEqual({ outcomes: ["aborted", "aborted"], uploads: 0 });
  });
});

describe("retry() of a file the steps before /upload failed", () => {
  it.each([
    { name: "at once", chunkConcurrency: 2 },
    { name: "while its own chunk waits its turn", chunkConcurrency: 1 },
  ])("asks for it once when the chunk it failed in still prepares another file, retried $name", async (options) => {
    const { client, bodies, fixture } = setup();
    const second = Promise.withResolvers<{ metadata: typeof SIZE }>();
    let broken = true;
    const job = client.start("photos", photosOf(2), {
      ...options,
      prepareFile: (file) => {
        if (file.size === 2) return second.promise;
        if (!broken) return { metadata: SIZE };
        broken = false;
        throw new Error("the EXIF reader failed");
      },
    });
    await until(job, ([first]) => first === "failed");
    const retried = job.files[0]?.retry();
    // The first chunk goes on while the retried file is not settled: it must leave that file to the retry.
    second.resolve({ metadata: SIZE });
    const outcomes = [await retried, ...((await job.retry()).data?.files.slice(1) ?? [])];

    expect({
      outcomes: outcomes.map((outcome) => outcome?.status),
      asked: bodies.flatMap((body) => body.files.map((file) => file.name)).sort(),
      completed: fixture.requests.filter((request) => request === "POST /complete").length,
    }).toEqual({ outcomes: ["done", "done"], asked: ["1.jpg", "2.jpg"], completed: 2 });
  });

  it("does not prepare a file again or partially mutate files when beforeStart rejects an invalid entry", async () => {
    const { client, bodies } = setup();
    let refusing = true;
    const job = client.start("photos", photosOf(2), {
      // Run on its own output, this would name the file p-p-1.jpg.
      prepareFile: (file) => ({ file: new File([file], `p-${file.name}`, { type: file.type }), metadata: SIZE }),
      beforeStart: ({ files }) =>
        refusing
          ? [
              { file: new File([files[0]?.file as File], "mutated.jpg", { type: "image/jpeg" }) },
              { skip: { reason: "" } },
            ]
          : undefined,
    });
    const first = await job.done;
    refusing = false;
    const { error } = await job.retry();

    expect({
      first: first.data?.files.map(view),
      error,
      asked: bodies.map((body) => body.files.map((file) => file.name)),
    }).toEqual({
      first: [
        ["failed", "INVALID_INPUT", "p-1.jpg"],
        ["failed", "INVALID_INPUT", "p-2.jpg"],
      ],
      error: null,
      asked: [["p-1.jpg", "p-2.jpg"]],
    });
  });
});

describe("chunkSize", () => {
  it("uploads the first chunk's files while a later chunk is still prepared", async () => {
    const { client, bodies, uploads } = setup();
    const later = Promise.withResolvers<{ metadata: typeof SIZE }>();
    const job = client.start("photos", photosOf(4), {
      chunkSize: 2,
      chunkConcurrency: 1,
      prepareFile: (file) => (file.size === 3 ? later.promise : { metadata: SIZE }),
    });
    await until(job, ([first, second]) => first === "done" && second === "done");
    const meanwhile = { statuses: statuses(job), uploads: uploads() };
    later.resolve({ metadata: SIZE });
    const { error } = await job.done;

    expect({ meanwhile, error, asked: bodies.map((body) => body.files.map((file) => file.name)) }).toEqual({
      meanwhile: { statuses: ["done", "done", "preparing", "preparing"], uploads: 1 },
      error: null,
      asked: [
        ["1.jpg", "2.jpg"],
        ["3.jpg", "4.jpg"],
      ],
    });
  });

  it("fails the files of the chunks not yet asked with the refusal of a chunk that holds for the whole job", async () => {
    const denied: Fault = (call) =>
      call.label === "POST /upload" ? serverError(401, "UNAUTHORIZED", "Sign in, then upload again.") : undefined;
    const { client, uploads } = setup({ fault: denied });
    const prepared: string[] = [];
    const { data, error } = await client.upload("photos", photosOf(6), {
      chunkSize: 2,
      chunkConcurrency: 1,
      prepareFile: (file) => {
        prepared.push(file.name);
        return { metadata: SIZE };
      },
    });

    expect({ job: error?.code, outcomes: data?.files.map(view), uploads: uploads(), prepared }).toEqual({
      job: "UNAUTHORIZED",
      outcomes: [1, 2, 3, 4, 5, 6].map((size) => ["failed", "UNAUTHORIZED", `${size}.jpg`]),
      uploads: 1,
      prepared: ["1.jpg", "2.jpg"],
    });
  });
});

describe("an /upload body the server finds too large", () => {
  // 20 files with 3.9 KiB of metadata each: 78 KiB, over the 64 KiB this server reads.
  it("fails the job with BODY_TOO_LARGE and the server's limit, after one request, as in 1.0", async () => {
    const any: StandardSchema = { "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) } };
    const heavy = route({
      accept: "*/*",
      maxSize: 64,
      maxFiles: 100,
      fileMetadata: any,
      maxFileMetadataBytes: 4096,
      authorize: allowAnyone,
    });
    const fixture = clientFixture({ heavy }, { maxBodyBytes: 65_536 });
    const client = createCloudropClient({ basePath: fixture.basePath, fetch: fixture.fetch, persist: false });
    const files = photosOf(20).map((file) => ({ file, metadata: { note: "n".repeat(3900) } }));
    const { data, error } = await client.upload("heavy", files);
    expect({ data, error: [error?.code, error?.details?.limit], requests: fixture.requests }).toEqual({
      data: null,
      error: ["BODY_TOO_LARGE", 65_536],
      requests: ["POST /upload"],
    });
  });
});
