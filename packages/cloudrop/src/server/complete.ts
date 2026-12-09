// POST /complete (spec §5.4, §7.6): verify what the bucket holds against the token, finish a multipart upload with
// the server's own part list, run afterVerify and onComplete. With a store and a stored token, the file's row decides
// instead (store-complete.ts).

import type { Result } from "../errors.ts";
import { fail, ok } from "../errors.ts";
import { invalidInput, isPlainObject } from "../input.ts";
import type { CompleteResponse, UploadedFile } from "../protocol/types.ts";
import { type Ran, runOnComplete } from "./complete-callbacks.ts";
import { cleanUpRefused } from "./complete-cleanup.ts";
import { type CompletingFile, uploadedFile, verifyFile } from "./complete-steps.ts";
import type { EndpointInput, ServerConfig } from "./config.ts";
import { type Completed, failedAt, noted, reportCompletion } from "./events.ts";
import { readCompletion } from "./token-request.ts";

/** What a completion callback answered, as the client is sent it; a refusal is the caller's to clean up after. */
export function answerOf(ran: Exclude<Ran, { kind: "refused" }>, file: UploadedFile): Result<CompleteResponse> {
  if (ran.kind === "failed") return fail(ran.error);
  // The JSON taken when the callback returned is what the client gets, as on the store path: encoding the live result
  // again would run a toJSON a second time, which may throw or answer differently (M11-R47). A result JSON leaves out
  // (undefined, a function) is sent as null: without it the answer would have no data at all.
  return ok({ file, data: ran.json === undefined ? null : JSON.parse(ran.json) });
}

/** A completion without a row, as its endpoint answers it. */
export const stateless = (answer: Result<CompleteResponse>): Completed => ({ answer, owner: null, replayed: false });

/** A file's completion without a row: what the bucket holds decides, and every retry runs the hooks again. */
async function completeStateless(config: ServerConfig, target: CompletingFile): Promise<Completed> {
  const { token, file } = target;
  const verdict = await verifyFile(config, target);
  if (verdict.kind === "failed") return stateless(fail(verdict.error));
  if (verdict.kind === "refused") return stateless(await cleanUpRefused(config, { token, ...verdict }));
  const ran = await runOnComplete(config.logger, { target, attributes: verdict.attributes });
  if (ran.kind !== "done") noted(ran.error, { stage: "on_complete" });
  if (ran.kind === "refused") return stateless(await cleanUpRefused(config, { token, ...ran, cleanup: "delete" }));
  return stateless(answerOf(ran, file));
}

export async function handleComplete(input: EndpointInput): Promise<Result<CompleteResponse>> {
  const startedAt = Date.now();
  const { request, body, config } = input;
  if (!isPlainObject(body)) return fail(invalidInput('Send a JSON object with the upload token: { "token": "..." }.'));
  // A store may answer an expired token's retry with the stored result, so its row decides about expiry.
  const read = await readCompletion(body.token, config);
  const { store, paths } = config;
  let completed: Completed;
  if (read.error) completed = failedAt("token", read.error);
  else if (store && paths && read.token.stored) completed = await paths.complete.completeStored(input, store, read);
  else
    completed = await completeStateless(config, {
      request,
      ...read,
      file: uploadedFile(config, read.token, read.route),
    });
  reportCompletion(config, startedAt, read.token, completed);
  return completed.answer;
}
