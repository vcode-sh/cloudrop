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

/**
 * The chunk each file was last put in. A retry puts a failed file in a new chunk while the one it failed in may still
 * prepare its other files: that one then leaves the file to the retry, which alone asks for it (M14-C4).
 */
const owners = new WeakMap<Entry, readonly Entry[]>();

/** The refusal that ends the chunks one startFiles() has not asked for yet, once a chunk's /upload got one (M14-C5). */
interface Halt {
  refusal: CloudropError | null;
}

/**
 * Whether an /upload's refusal as a whole holds for every later chunk of the job: it is final, and not about the size
 * of that one request, which another chunk may not share (M14-C5).
 */
const holdsForJob = ({ retryable, code }: CloudropError): boolean =>
  !retryable && code !== "TOO_MANY_FILES" && code !== "BODY_TOO_LARGE";

/**
 * What `step` answers, or undefined as soon as `signal` fires: a step that ignores its signal holds up neither its
 * files nor the ones waiting behind it, and what it answers later is dropped (M14-C4).
 */
async function unlessFired<T>(signal: AbortSignal, step: () => T | Promise<T>): Promise<T | undefined> {
  let stop = () => {};
  const fired = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
  try {
    return await Promise.race([step(), fired]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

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

/** prepareFile for one file, once: its throw, rejection or wrong answer fails that file only. */
async function prepare({ prepareFile }: Pipeline, entry: Entry): Promise<void> {
  if (entry.prepared || !prepareFile || isSettled(entry)) return;
  const { peers, cancel } = entry;
  const { signal } = cancel;
  try {
    const context = { index: peers.indexOf(entry), total: peers.length, signal };
    const answer = await unlessFired(signal, () => prepareFile(entry.file, context));
    // Cancelled meanwhile, the file ended then.
    if (signal.aborted) return;
    apply(entry, answer);
    entry.prepared = true;
  } catch (cause) {
    fail(entry, "prepareFile", cause);
  }
}

/** beforeStart for the files of one chunk that are still to be asked for: its throw fails each of them. */
async function review({ beforeStart }: Pipeline, entries: readonly Entry[], signal: AbortSignal): Promise<void> {
  if (!beforeStart || entries.length === 0) return;
  try {
    const files = entries.map(({ file, metadata }) => ({ file, metadata }));
    // A job aborted meanwhile ended its files then.
    const answers = await unlessFired(signal, () => beforeStart({ files, signal }));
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
 * an /upload for the whole job and with a promise that settles when the chunk's files have. After a refusal that holds
 * for the job (`halt`), a chunk not yet asked fails its files with it, preparing and asking nothing more (M14-C5).
 */
async function startChunk(
  job: Job,
  chunk: readonly Entry[],
  options: Parameters<typeof launch>[2],
  halt: Halt,
): Promise<{ refused: CloudropError | null; settled: Promise<unknown> }> {
  const pipeline = job.args.pipeline as Pipeline;
  // Still this chunk's to ask for: not ended, and not retried since, which put it in another chunk.
  const mine = (entry: Entry) => owners.get(entry) === chunk && !isSettled(entry);
  // A retry brings files that passed these steps before: they go straight to /upload (M14-C4).
  const fresh = chunk.filter((entry) => !entry.ready);
  const prepared = fresh.map((entry) =>
    pipeline.prepareGate(async () => {
      if (!halt.refusal) await prepare(pipeline, entry);
    }),
  );
  await Promise.all(prepared);
  if (!halt.refusal) await review(pipeline, fresh.filter(mine), job.signal);
  const ready = chunk.filter(mine);
  if (halt.refusal) {
    for (const entry of ready) settle(entry, "failed", withFile(halt.refusal, entry));
    return { refused: null, settled: Promise.resolve(null) };
  }
  for (const entry of ready) {
    entry.ready = true;
    // A file paused meanwhile stays paused: its ticket waits for resume().
    if (entry.status === "preparing") entry.status = "queued";
  }
  ready[0]?.changed(true);
  if (ready.length === 0) return { refused: null, settled: Promise.resolve(null) };
  const asked = launch(job, ready, options);
  const settled = Promise.all(ready.map((entry) => entry.run));
  const { refusal, whole } = await asked;
  if (refusal && holdsForJob(refusal)) halt.refusal ??= refusal;
  return { refused: whole ? refusal : null, settled };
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
  if (!pipeline) return launch(job, entries, options).then(({ refusal, whole }) => (whole ? refusal : null));
  const size = pipeline.chunkSize ?? entries.length;
  const halt: Halt = { refusal: null };
  const chunks: Promise<{ refused: CloudropError | null }>[] = [];
  for (let at = 0; at < entries.length; at += size) {
    const chunk = entries.slice(at, at + size);
    // Before the chunk waits for its turn: the chunk a retried file failed in may go on first.
    for (const entry of chunk) owners.set(entry, chunk);
    // At most `chunkConcurrency` chunks are between their first prepareFile and their /upload's answer; the PUTs that
    // follow are the pool's to pace.
    const started = pipeline.chunkGate(() => startChunk(job, chunk, options, halt));
    const run = started.then(({ settled }) => settled).then(job.idle);
    // Until the chunk's /upload gives each file its own run.
    for (const entry of chunk) entry.run = run;
    chunks.push(started);
  }
  return Promise.all(chunks).then((answers) => answers.find(({ refused }) => refused)?.refused ?? null);
}
