// The steps a job runs on its files before /upload (M14-C4 to M14-C6): prepareFile per file, a few at a time, then
// beforeStart per chunk, then the chunk's /upload (launch.ts). With `chunkSize` the files go chunk by chunk, so the
// first ones upload while later chunks are still prepared. A job without these options asks one /upload, as before.

import { CloudropError } from "../errors.ts";
import { isPlainObject } from "../input.ts";
import { encodesAsJson, type Pipeline } from "./arguments.ts";
import { type Entry, isSettled, settle } from "./entry.ts";
import { withFile } from "./failures.ts";
import { createGate, createWindow, type Gate } from "./gates.ts";
import type { Job } from "./job-run.ts";
import { launch, scopeSignal } from "./launch.ts";
import { onAbort } from "./post.ts";

/** Per-job gates created lazily only for jobs that actually use a pre-upload pipeline. */
const jobGates = new WeakMap<Job, { prepare: Gate; chunk: Gate }>();

function gatesOf(job: Job, pipeline: Pipeline) {
  let gates = jobGates.get(job);
  if (!gates) {
    gates = { prepare: createGate(pipeline.prepareConcurrency), chunk: createGate(pipeline.chunkConcurrency) };
    jobGates.set(job, gates);
  }
  return gates;
}

/**
 * The chunk each file was last put in. A retry puts a failed file in a new chunk while the one it failed in may still
 * prepare its other files: that one then leaves the file to the retry, which alone asks for it (M14-C4).
 */
const owners = new WeakMap<Entry, readonly Entry[]>();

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
  let unhear = () => {};
  const fired = new Promise<undefined>((resolve) => {
    unhear = onAbort(signal, () => resolve(undefined));
  });
  try {
    return await Promise.race([step(), fired]);
  } finally {
    unhear();
  }
}

/** A step threw, or answered what is no answer: the file fails, and a CloudropError the app threw is kept as it is. */
const stepFailed = (step: string, cause: unknown): CloudropError =>
  cause instanceof CloudropError
    ? cause
    : new CloudropError("INVALID_INPUT", `${step} failed for this file. Fix ${step} and retry.`, { cause });

/** A skipped file's error, for code that reads every file that did not end done (M14-C6). */
const skipped = (): CloudropError =>
  new CloudropError("ABORTED", "This file was skipped before upload.", { details: { reason: "skipped" } });

interface ParsedStep {
  file: File;
  metadata: unknown;
  skip?: { reason: string; data?: unknown };
}

/** Validates what `step` answered for `entry` without mutating `entry`, so a bad sibling never leaves partial state. */
function parseStep(entry: Entry, prepared: unknown): ParsedStep | null {
  if (isSettled(entry) || prepared == null) return null;
  if (!isPlainObject(prepared)) throw new TypeError("Answer { file, metadata, skip } or nothing.");
  const { file = entry.file, metadata = entry.metadata, skip } = prepared;
  const badSkip = skip !== undefined && (!isPlainObject(skip) || typeof skip.reason !== "string" || skip.reason === "");
  if (!(file instanceof File) || !encodesAsJson(metadata) || badSkip) {
    throw new TypeError("Answer { file, metadata, skip } with a File, JSON metadata, and { reason: string }.");
  }
  return {
    file,
    metadata,
    ...(skip ? { skip: { reason: (skip as { reason: string }).reason, data: skip.data } } : {}),
  };
}

function applyStep(entry: Entry, parsed: ParsedStep | null): void {
  if (!parsed || isSettled(entry)) return;
  const replaced = entry.file !== parsed.file;
  entry.file = parsed.file;
  entry.metadata = parsed.metadata;
  if (parsed.skip) {
    entry.skip = parsed.skip;
    settle(entry, "skipped", withFile(skipped(), entry));
  } else if (replaced) {
    entry.changed(true);
  }
}

const failEntry = (entry: Entry, step: string, cause: unknown): void => {
  if (!isSettled(entry)) settle(entry, "failed", withFile(stepFailed(step, cause), entry));
};

/** prepareFile for one file, once: its throw, rejection or wrong answer fails that file only. */
async function prepare({ prepareFile }: Pipeline, entry: Entry): Promise<void> {
  if (entry.prepared || !prepareFile || isSettled(entry)) return;
  const { peers, cancel } = entry;
  const { signal } = cancel;
  try {
    const context = { id: entry.id, index: peers.indexOf(entry), total: peers.length, signal };
    const answer = await unlessFired(signal, () => prepareFile(entry.file, context));
    if (signal.aborted) return;
    applyStep(entry, parseStep(entry, answer));
    entry.prepared = true;
  } catch (cause) {
    failEntry(entry, "prepareFile", cause);
  }
}

/** beforeStart for the files of one chunk still to be asked for: validates every answer before mutating any file. */
async function review({ beforeStart }: Pipeline, entries: readonly Entry[], parent: AbortSignal): Promise<void> {
  if (!beforeStart || entries.length === 0) return;
  const scoped = scopeSignal(parent, entries);
  try {
    const files = entries.map(({ id, file, metadata }) => ({ id, file, metadata }));
    const answers = await unlessFired(scoped.signal, () => beforeStart({ files, signal: scoped.signal }));
    if (answers == null) return;
    if (!Array.isArray(answers) || answers.length !== files.length) {
      throw new TypeError("Answer one entry per file, in order, or nothing.");
    }
    const parsed = entries.map((entry, index) => parseStep(entry, answers[index]));
    for (const [index, entry] of entries.entries()) applyStep(entry, parsed[index] ?? null);
  } catch (cause) {
    for (const entry of entries) failEntry(entry, "beforeStart", cause);
  } finally {
    scoped.release();
  }
}

/** Marks entries ready to ask `/upload` (keeping paused entries paused) and notifies listeners once. */
function markReady(entries: readonly Entry[]): void {
  for (const entry of entries) {
    entry.ready = true;
    if (entry.status === "preparing") entry.status = "queued";
  }
  entries[0]?.changed(true);
}

/**
 * Starts `entries` as launch() does, through the job's steps before /upload when it has any: each `entry.run` settles
 * with its file, and the promise resolves once every chunk's /upload has answered.
 */
export function startFiles(
  job: Job,
  entries: readonly Entry[],
  options?: Parameters<typeof launch>[2],
): Promise<CloudropError | null> {
  const { pipeline } = job.args;
  if (!pipeline) return launch(job, entries, options).then(({ refusal, whole }) => (whole ? refusal : null));
  const gates = gatesOf(job, pipeline);
  const size = pipeline.chunkSize ?? entries.length;
  // Multi-chunk jobs pace chunk starts so at most `chunkSize * chunkConcurrency` files are open at once.
  const window = entries.length > size ? createWindow(size * pipeline.chunkConcurrency, job.signal) : null;
  let halted: CloudropError | null = null;

  async function startChunk(chunk: readonly Entry[]) {
    const mine = (entry: Entry) => owners.get(entry) === chunk && !isSettled(entry);
    const release = window ? await window.take(chunk.length, () => halted !== null) : () => {};
    const abortChunk = () => {
      release?.(chunk.length);
      if (halted) for (const entry of chunk.filter(mine)) settle(entry, "failed", withFile(halted, entry));
      return { refused: null, settled: Promise.resolve(null) };
    };
    if (!release || halted) return abortChunk();
    const fresh = chunk.filter((entry) => !entry.ready);
    await Promise.all(
      fresh.map((entry) => gates.prepare(() => (halted ? Promise.resolve() : prepare(pipeline as Pipeline, entry)))),
    );
    if (!halted) await review(pipeline as Pipeline, fresh.filter(mine), job.signal);
    const ready = chunk.filter(mine);
    if (halted || ready.length === 0) return abortChunk();
    markReady(ready);
    release(chunk.length - ready.length);
    const asked = launch(job, ready, options);
    const runs = ready.map((entry) => entry.run.finally(() => release(1)));
    const { refusal, whole } = await asked;
    if (refusal && holdsForJob(refusal)) {
      halted ??= refusal;
      window?.wake();
    }
    return { refused: whole ? refusal : null, settled: Promise.all(runs) };
  }

  const chunks: Promise<{ refused: CloudropError | null }>[] = [];
  for (let at = 0; at < entries.length; at += size) {
    const chunk = entries.slice(at, at + size);
    for (const entry of chunk) owners.set(entry, chunk);
    const started = gates.chunk(() => startChunk(chunk));
    const run = started.then(({ settled }) => settled).then(job.idle);
    for (const entry of chunk) entry.run = run;
    chunks.push(started);
  }
  return Promise.all(chunks)
    .finally(() => window?.close())
    .then((answers) => answers.find(({ refused }) => refused)?.refused ?? null);
}
