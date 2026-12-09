// How one pass of a file sends its bytes: each PUT holds a slot of the client's pool, and each URL the ticket did not
// bring comes from /sign (spec §4.4, §6.1). upload.ts runs the pass.

import { fail, ok, type Result } from "../errors.ts";
import { sizeOfPart } from "../part-size.ts";
import type { SignedPart, SignedRequest } from "../protocol/types.ts";
import type { BucketOutcome } from "./bucket.ts";
import type { UploadContext } from "./context.ts";
import type { Ticket } from "./endpoints.ts";
import { moveTo } from "./entry.ts";
import { aborted } from "./failures.ts";
import { noteSigned, type PartSender } from "./parts.ts";
import type { Upload } from "./upload.ts";

function bodyOf(ticket: Ticket, file: File, partNumber: number): Blob {
  if (ticket.kind === "single") return file;
  const start = (partNumber - 1) * ticket.partSize;
  return file.slice(start, start + sizeOfPart(file.size, ticket.partSize, partNumber));
}

/** Sends through `signal`, the pass's: a pause or a cancel aborts the PUTs and /sign calls in flight. */
export function senderFor(context: UploadContext, upload: Upload, signal: AbortSignal): PartSender {
  const { ticket, entry, urls } = upload;
  const { file, rank } = entry;
  const { pool } = context;
  const placeOf = (partNumber: number) =>
    context.order === "smallest-first" ? [file.size, rank, partNumber] : [rank, partNumber];
  // A slot is held for the PUT alone: it is free again before a retry's wait (spec §4.4). A part still waiting for one
  // when the file is cancelled or has failed never starts; a PUT already sent finishes (spec §6.2).
  const put = async (target: SignedRequest, partNumber: number, stop: AbortSignal): Promise<BucketOutcome> => {
    const release = await pool.acquire(placeOf(partNumber), stop);
    try {
      // `stop` may also fire between the grant and this line: the slot goes back unused (ruling M3-U21).
      if (release === null || stop.aborted) return { kind: "aborted", error: aborted() };
      // Never from paused or a settled status (ruling M3-U21): those abort the pass, and `stop` with it.
      if (entry.status === "queued") moveTo(entry, "uploading");
      const body = bodyOf(ticket, file, partNumber);
      const outcome = await context.put(target, body, signal, (sent) => {
        // Only bytes above this part's earlier best: a retry sending them again is no throughput.
        const added = entry.progress.sent(partNumber, sent, body.size);
        if (added === 0) return;
        pool.sent(added);
        entry.meter.add(added, Date.now());
        entry.changed(false);
      });
      if (outcome.kind === "stored") entry.landed.add(partNumber);
      // Before the release below, so the slot it frees goes back to a pool already halved (ruling M3-U45).
      if (outcome.kind === "opaque" || (outcome.kind === "retry" && outcome.error.code === "RATE_LIMITED")) {
        pool.slowDown();
      }
      return outcome;
    } finally {
      release?.();
    }
  };
  const sign = async (parts: readonly number[]): Promise<Result<SignedPart[]>> => {
    if (ticket.kind === "multipart") return context.endpoints.signParts(ticket.token, parts, signal);
    const renewed = await context.endpoints.signSingle(ticket.token, signal);
    if (renewed.error) return renewed;
    const part: SignedPart = { partNumber: 1, ...renewed.data };
    noteSigned(part);
    return ok([part]);
  };
  /**
   * The first /sign of a deferred multipart upload creates it in the storage, so it waits for a slot of the pool, in
   * the place of the file's first PUT, and holds it for the call: a job of hundreds of large files opens only as many
   * uploads as the pool sends (M14-C11). Once one /sign answered, the upload exists and the next ones wait for nothing.
   */
  const signInTurn = async (parts: readonly number[]): Promise<Result<SignedPart[]>> => {
    if (!upload.unstarted) return sign(parts);
    const release = await pool.acquire(placeOf(0), signal);
    try {
      if (release === null || signal.aborted) return fail(aborted());
      const signed = await sign(parts);
      if (!signed.error) upload.unstarted = false;
      return signed;
    } finally {
      release?.();
    }
  };
  return { signal, urls, put, sign: signInTurn };
}
