// The steps a job runs on its files before /upload (M14-C4 to M14-C6): prepareFile per file, a few at a time, then
// beforeStart per chunk, then the chunk's /upload (launch.ts). With `chunkSize` the files go chunk by chunk, so the
// first ones upload while later chunks are still prepared. A job without these options asks one /upload, as before.

import { CloudropError } from "../errors.ts";
import { isPlainObject } from "../input.ts";
import { encodesAsJson, type Pipeline } from "./arguments.ts";
import { type Entry, isSettled, settle } from "./entry.ts";
import { withFile } from "./failures.ts";
import type { Job } from "./job-run.ts";
import { launch } from "./launch.ts";

/** A step threw, or answered what is no answer: the file fails, and a CloudropError the app threw is kept as it is. */
const stepFailed = (step: string, cause: unknown): CloudropError =>
  cause instanceof CloudropError
    ? cause
    : new CloudropError(
        "INVALID_INPUT",
        `${step} failed for this file, so it was not uploaded. Check the function passed as ${step}, then retry the file.`,
        { cause },
      );

/** A skipped file's error, for code that reads every file that did not end done (M14-C6). */
const skipped = (): CloudropError =>
  new CloudropError("ABORTED", "This file was skipped before it was uploaded. Pass it to a new upload to send it.", {
    details: { reason: "skipped" },
  });

/** Takes what `step` answered for `entry`: another file, its metadata, or a skip. Throws for any other shape. */
function apply(entry: Entry, prepared: unknown): void {
  // Cancelled meanwhile, the file ended then; nothing leaves it as it is.
  if (isSettled(entry) || prepared == null) return;
  const answer: Record<string, unknown> = isPlainObject(prepared) ? prepared : { file: null };
  const { file = entry.file, metadata = entry.metadata, skip } = answer;
  if (!(file instanceof File) || !encodesAsJson(metadata) || (skip !== undefined && !isPlainObject(skip))) {
    throw new TypeError("Answer { file, metadata, skip } or nothing: a File, JSON data and { reason, data }.");
  }
  entry.file = file;
  entry.metadata = metadata;
  if (!skip) return;
  entry.skip = { reason: String(skip.reason), data: skip.data };
  settle(entry, "skipped", withFile(skipped(), entry));
}

const fail = (entry: Entry, step: string, cause: unknown): void => {
  if (!isSettled(entry)) settle(entry, "failed", withFile(stepFailed(step, cause), entry));
};

/** prepareFile for one file: its throw, rejection or wrong answer fails that file only. */
async function prepare({ prepareFile }: Pipeline, entry: Entry): Promise<void> {
  if (entry.ready || !prepareFile || isSettled(entry)) return;
  const { peers, cancel } = entry;
  try {
    const context = { index: peers.indexOf(entry), total: peers.length, signal: cancel.signal };
    apply(entry, await prepareFile(entry.file, context));
  } catch (cause) {
    fail(entry, "prepareFile", cause);
  }
}

/** beforeStart for the files of one chunk that are still to be asked for: its throw fails each of them. */
async function review({ beforeStart }: Pipeline, entries: readonly Entry[], signal: AbortSignal): Promise<void> {
  if (!beforeStart || entries.length === 0) return;
  try {
    const files = entries.map(({ file, metadata }) => ({ file, metadata }));
    const answers = await beforeStart({ files, signal });
    if (answers == null) return;
    if (!Array.isArray(answers) || answers.length !== files.length) {
      throw new TypeError("Answer one entry per file, in the order given, or nothing.");
    }
    for (const [index, entry] of entries.entries()) apply(entry, answers[index]);
  } catch (cause) {
    for (const entry of entries) fail(entry, "beforeStart", cause);
  }
}

/**
 * One chunk: its files prepared, reviewed and asked for. Resolves once its /upload has answered, with the refusal of
 * an /upload for the whole job and with a promise that settles when the chunk's files have.
 */
async function startChunk(
  job: Job,
  pipeline: Pipeline,
  chunk: readonly Entry[],
  options: Parameters<typeof launch>[2],
) {
  // A retry brings files that passed these steps before: they go straight to /upload (M14-C4).
  const fresh = chunk.filter((entry) => !entry.ready);
  await Promise.all(fresh.map((entry) => pipeline.prepareGate(() => prepare(pipeline, entry))));
  await review(
    pipeline,
    fresh.filter((entry) => !isSettled(entry)),
    job.signal,
  );
  const ready = chunk.filter((entry) => !isSettled(entry));
  for (const entry of ready) {
    entry.ready = true;
    // A file paused meanwhile stays paused: its ticket waits for resume().
    if (entry.status === "preparing") entry.status = "queued";
  }
  ready[0]?.changed(true);
  if (ready.length === 0) return { refused: null, settled: Promise.resolve<unknown>(null) };
  const asked = launch(job, ready, options);
  const settled = Promise.all(ready.map((entry) => entry.run));
  return { refused: await asked, settled };
}

/**
 * Starts `entries` as launch() does, through the job's steps before /upload when it has any: each `entry.run` settles
 * with its file, and the promise resolves, once every chunk's /upload has answered, with the refusal of an /upload
 * that asked for every file of the job.
 */
export function startFiles(
  job: Job,
  entries: readonly Entry[],
  options?: Parameters<typeof launch>[2],
): Promise<CloudropError | null> {
  const { pipeline } = job.args;
  if (!pipeline) return launch(job, entries, options);
  const size = pipeline.chunkSize ?? entries.length;
  const chunks: Promise<{ refused: CloudropError | null }>[] = [];
  for (let at = 0; at < entries.length; at += size) {
    const chunk = entries.slice(at, at + size);
    // At most `chunkConcurrency` chunks are between their first prepareFile and their /upload's answer; the PUTs that
    // follow are the pool's to pace.
    const started = pipeline.chunkGate(() => startChunk(job, pipeline, chunk, options));
    const run = started.then(({ settled }) => settled).then(job.idle);
    // Until the chunk's /upload gives each file its own run.
    for (const entry of chunk) entry.run = run;
    chunks.push(started);
  }
  return Promise.all(chunks).then((answers) => answers.find(({ refused }) => refused)?.refused ?? null);
}
