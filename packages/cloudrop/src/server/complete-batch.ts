// POST /complete-batch (M14-S6): `/complete` for the files of one route at once, each answered as `/complete` would
// answer its token. The tokens are read and judged as a request here; stored tokens then complete on their rows
// (store-complete-batch.ts), and tokens without a row from what the bucket holds.

import { CloudropError, fail, ok, type Result } from "../errors.ts";
import { invalidInput, isPlainObject } from "../input.ts";
import { type CompleteBatchItemResult, type CompleteBatchResponse, MAX_BATCH_TOKENS } from "../protocol/types.ts";
import { retryAfterOf, waitAtLeast } from "../retry-after.ts";
import { answerOf, stateless } from "./complete.ts";
import { type CheckedFile, type Ran, runOnComplete, runOnCompleteBatch } from "./complete-callbacks.ts";
import { cleanUpRefusedMany } from "./complete-cleanup.ts";
import { type CompletingFile, uploadedFile, type Verified, verifyFiles } from "./complete-steps.ts";
import type { EndpointConfig, EndpointInput, RouteConfig, ServerConfig } from "./config.ts";
import { errorBody } from "./error-body.ts";
import { type Completed, emit, failedAt, noted, reportCompletion } from "./events.ts";
import { hasKnownCode, serverError } from "./http.ts";
import { readCompletion } from "./token-request.ts";

type Batch = { route: RouteConfig; request: Request };

/** `onCompleteBatch` once for the verified files, or `onComplete` for each in order on a route without it. */
async function runCallbacks(config: ServerConfig, { route, request }: Batch, verified: readonly CheckedFile[]) {
  if (verified.length === 0) return [];
  const { logger } = config;
  if (route.definition.onCompleteBatch) return (await runOnCompleteBatch(logger, route, request, verified)).ran;
  const ran: Ran[] = [];
  for (const file of verified) ran.push(await runOnComplete(logger, file));
  return ran;
}

/**
 * The files of a batch without rows: verified several at a time, then completed by the route's callback. The objects
 * of the files a check or the callback refused go in one `deleteMany` each time.
 */
async function completeStateless(
  config: ServerConfig,
  batch: Batch,
  files: readonly CompletingFile[],
): Promise<Completed[]> {
  const completed = new Map<CompletingFile, Completed>();
  const refuse = async (refused: Verified<CompletingFile>["refused"]) => {
    const ended = refused.map(({ target, error, cleanup }) => ({ token: target.token, error, cleanup }));
    const answers = await cleanUpRefusedMany(config, ended);
    for (const [index, { target }] of refused.entries())
      completed.set(target, stateless(answers[index] as Result<never>));
  };
  const { verified, failed, refused } = await verifyFiles(config, files);
  for (const { target, error } of failed) completed.set(target, stateless(fail(error)));
  await refuse(refused);
  const ran = await runCallbacks(config, batch, verified);
  const turnedAway: Verified<CompletingFile>["refused"] = [];
  for (const [index, { target }] of verified.entries()) {
    const one = ran[index] as Ran;
    if (one.kind !== "done") noted(one.error, { stage: "on_complete" });
    if (one.kind === "refused") turnedAway.push({ target, error: one.error, cleanup: "delete" });
    else completed.set(target, stateless(answerOf(one, target.file)));
  }
  await refuse(turnedAway);
  return files.map((file) => completed.get(file) as Completed);
}

/** The limit travels as data, so a client can send the same tokens again in requests the route takes. */
const tooMany = (limit: number, actual: number): CloudropError =>
  new CloudropError(
    "INVALID_INPUT",
    `This upload route completes at most ${limit} ${limit === 1 ? "file" : "files"} per request. Send fewer tokens.`,
    { details: { limit, actual, unit: "files" } },
  );

type Read = Awaited<ReturnType<typeof readCompletion>>;

interface BatchRequest {
  /** One per token sent, in request order. */
  reads: Read[];
  /** The route every token names: undefined when none verified, or the server no longer has it. */
  route: RouteConfig | undefined;
  /** The route's name as the tokens carry it; "" when no token verified. */
  name: string;
  /** The files the tokens are for, each once, in request order. */
  files: CompletingFile[];
  /** Whether the files have rows in the store: all of them, or none. */
  stored: boolean;
}

/**
 * The request as a whole (M14-S6): 1 to 100 tokens, at most the route's `maxFiles`, all for one route, and all with a
 * row in the store or all without. Each token is then judged alone: one that does not verify fails alone.
 */
async function readBatch(body: unknown, request: Request, config: EndpointConfig): Promise<Result<BatchRequest>> {
  const tokens = isPlainObject(body) ? body.tokens : undefined;
  if (!Array.isArray(tokens) || tokens.length < 1 || tokens.length > MAX_BATCH_TOKENS) {
    return fail(invalidInput(`Send the upload tokens as { "tokens": [...] }, 1 to ${MAX_BATCH_TOKENS} of them.`));
  }
  // A store may answer an expired token's retry with the stored result, so its row decides about expiry.
  const reads = await Promise.all(tokens.map((token) => readCompletion(token, config)));
  const names = new Set(reads.flatMap((read) => read.token?.route ?? []));
  if (names.size > 1) return fail(invalidInput("These tokens are for different upload routes. Send one route's."));
  const [name = ""] = names;
  const route = config.routes.get(name);
  // A replacing route keeps one file per owner, so its `maxFiles` is 1: it completes one file per request.
  if (route && tokens.length > route.maxFiles) return fail(tooMany(route.maxFiles, tokens.length));
  const byId = new Map<string, CompletingFile>();
  for (const { token, route: own } of reads) {
    if (own && !byId.has(token.id))
      byId.set(token.id, { request, token, route: own, file: uploadedFile(config, token, own) });
  }
  const files = [...byId.values()];
  const rows = files.filter(({ token }) => config.store && token.stored).length;
  if (rows > 0 && rows < files.length) {
    return fail(invalidInput("Some of these tokens have a row in the store and some have none. Send them apart."));
  }
  return ok({ reads, route, name, files, stored: rows > 0 });
}

/** One file's outcome as the batch sends it: what `/complete` would have answered, an error as its body. */
function toResult({ answer }: Completed): CompleteBatchItemResult {
  if (!answer.error) return { kind: "completed", ...answer.data };
  // A code the server cannot send is the generic failure, as the handler answers it for /complete.
  return { kind: "failed", error: errorBody(hasKnownCode(answer.error) ? answer.error : serverError()) };
}

/** Maps each requested token to its outcome, deduplicating repeated tokens and reporting each file once. */
function reportBatchOutcomes(
  config: ServerConfig,
  startedAt: number,
  name: string,
  reads: readonly Read[],
  byId: Map<string, Completed>,
): Completed[] {
  const reported = new Set<Completed>();
  let completedCount = 0;
  let replayedCount = 0;
  let failedCount = 0;
  const outcomes = reads.map(({ token, error }) => {
    const existing = token ? byId.get(token.id) : undefined;
    const outcome = existing ?? failedAt("token", error ?? serverError());
    if (token && !existing) byId.set(token.id, outcome);
    if (reported.has(outcome)) return outcome;
    reportCompletion(config, startedAt, token, outcome);
    reported.add(outcome);
    if (outcome.answer.error) failedCount++;
    else if (outcome.replayed) replayedCount++;
    else completedCount++;
    return outcome;
  });
  emit(config, {
    type: "batch_complete.finished",
    route: name,
    completedCount,
    replayedCount,
    failedCount,
    durationMs: Date.now() - startedAt,
  });
  return outcomes;
}

export async function handleCompleteBatch(input: EndpointInput): Promise<Result<CompleteBatchResponse>> {
  const startedAt = Date.now();
  const { request, body, config } = input;
  const read = await readBatch(body, request, config);
  if (read.error) return read;
  const { reads, route, name, files } = read.data;
  const { store, paths } = config;
  let completed: readonly Completed[] = [];
  if (route && store && paths && read.data.stored) {
    const stored = await paths.complete.completeBatchStored({ request, config, route, files }, store);
    if (stored.error) return stored;
    completed = stored.data;
  } else if (route) {
    completed = await completeStateless(config, { route, request }, files);
  }
  const byId = new Map<string, Completed>(files.map(({ token }, index) => [token.id, completed[index] as Completed]));
  const outcomes = reportBatchOutcomes(config, startedAt, name, reads, byId);
  // The longest wait of its files, as /upload answers its 200: the client waits it out before it retries any of them.
  const wait = Math.max(0, ...outcomes.map(({ answer }) => (answer.error ? retryAfterOf(answer.error) : 0)));
  return ok(waitAtLeast({ results: outcomes.map(toResult) }, wait));
}
