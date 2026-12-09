// One pass of a file: the bytes that have not landed as one PUT or as parts, each PUT holding a slot of the client's
// pool, then /complete with up to two repair rounds (decisions S13, S14). file-run.ts runs the passes and decides how
// the file ends.

import { type CloudropError, fail, type Result } from "../errors.ts";
import { sizeOfPart } from "../part-size.ts";
import type { CompleteResponse, SignedRequest } from "../protocol/types.ts";
import type { UploadContext } from "./context.ts";
import type { Ticket } from "./endpoints.ts";
import { type Entry, moveTo } from "./entry.ts";
import { aborted, uploadExpired, wasSent } from "./failures.ts";
import { sendParts } from "./parts.ts";
import { withRetry } from "./retry.ts";
import { retryStep } from "./retry-step.ts";
import { senderFor } from "./sender.ts";

/** /complete may answer PARTS_MISSING this many times before the file fails (S13). */
const REPAIR_ROUNDS = 2;

/** Default maximum signing margin before token expiry: 15 minutes (M9-H3), capped at half the token's life (M14-S9). */
const SIGNING_MARGIN_MS = 15 * 60_000;

/** Whether the server still signs URLs for `upload`, by this page's clock. */
export function canSign({ ticket, issuedAt }: Pick<Upload, "ticket" | "issuedAt">): boolean {
  const expiresAt = Date.parse(ticket.expiresAt);
  const margin = Math.min(SIGNING_MARGIN_MS, Math.max(0, Math.floor((expiresAt - issuedAt) / 2)));
  return expiresAt - margin > Date.now();
}

/** A file's upload under one ticket, across its passes and same-ticket retries. */
export interface Upload {
  readonly ticket: Ticket;
  readonly entry: Entry;
  /** When the ticket was issued (Date.now() at /upload, or record.savedAt on resume), to bound short-TTL signing margin. */
  readonly issuedAt: number;
  /**
   * Some /complete that left the page got no answer or a SERVER_ERROR, so the server may have completed the file: a
   * cancel keeps it.
   */
  mayBeComplete: boolean;
  /**
   * The ticket's /abort carries `keep`: without a row the server cannot tell an object that landed from one a
   * /complete recorded, so it keeps it; with a row, the row decides. Set when a /complete that may have finished the
   * file was followed by the server's word that the ticket is over (M11-R201), and from the start for an upload
   * resume() rebuilt, whose earlier page may have sent a /complete this one never heard of (M11-R260). Cleared by an
   * answer that proves the upload unfinished.
   */
  keepStored: boolean;
  /** The PARTS_MISSING repair rounds started so far. */
  repairs: number;
  /**
   * The page gave its ticket up: its /abort was sent, or a reload may resume it (giveUp, M4-F1). A retry needs a new
   * ticket, and no /abort follows (M3-U33).
   */
  dropped: boolean;
  /** Shared abort promise when a batch cancel already sent `/abort-batch` for this ticket. */
  aborting?: Promise<void>;
  /** Lets go of the upload's Web Lock, held while the page keeps the ticket (M3-U73); a no-op when none was taken. */
  unlock(): void;
  /** The page keeps a record of the upload, so a reload can resume it: a multipart one, or a single PUT kept (M14-C14). */
  readonly saved: boolean;
  /** A deferred multipart upload no /sign has answered for yet: the storage may not have it (M14-C11). */
  unstarted: boolean;
  /**
   * Rebuilt from a record by resume() and still waiting for its probe's first answer that lists what landed: success
   * or PARTS_MISSING (resume spec §3.4). Until then every part counts as landed and no byte as sent.
   */
  probe: boolean;
  /** Every URL signed for it so far (PartSender.urls). */
  readonly urls: Map<number, SignedRequest>;
}

/**
 * `entry`'s upload under `ticket`, from its first pass; `saved` when the page keeps its record, `probe` when resume()
 * rebuilt it from one.
 */
export function newUpload(
  ticket: Ticket,
  entry: Entry,
  unlock: () => void,
  saved: boolean,
  probe = false,
  issuedAt: number = Date.now(),
): Upload {
  // A single PUT is part 1 of 1, so one routine sends both kinds; keep the original SignedRequest object identity so
  // parts.ts's WeakMap preserves its observed receipt time for short-TTL routes.
  const entries: [number, SignedRequest][] =
    ticket.kind === "multipart"
      ? ticket.parts.map((part) => [part.partNumber, part])
      : ticket.put
        ? [[1, ticket.put]]
        : [];
  return {
    ticket,
    entry,
    issuedAt,
    mayBeComplete: false,
    keepStored: probe,
    repairs: 0,
    dropped: false,
    unlock,
    saved,
    unstarted: ticket.kind === "multipart" && ticket.deferred === true,
    probe,
    urls: new Map(entries),
  };
}

/**
 * Whether a reload can still resume `upload`, so a page that gives it up keeps its record and sends no /abort: the
 * page keeps a record of it, and it is not a single PUT whose object the bucket stored. Parts nobody completes go
 * with the bucket's lifecycle rule; a stored object never does, so that upload takes the /abort of an upload the page
 * keeps no record of (M14-C14). Until a resumed upload's probe has answered, what the bucket holds is not known, and
 * the record stays.
 */
export const resumesLater = ({ saved, ticket, probe, entry }: Upload): boolean =>
  saved && !(ticket.kind === "single" && !probe && entry.landed.has(1));

/**
 * A resumed upload's probe got `done`. Its first answer that lists what landed, success or PARTS_MISSING naming
 * `missing`, ends the probe: the parts it did not name count their whole size from now; no byte flowed, so neither the
 * pool nor the speed hears of them (M3-U75, audit I3). That PARTS_MISSING is the list of what is left, not a repair:
 * it takes no repair round. Any other answer leaves the probe for a retry to send again. Answers UPLOAD_EXPIRED, the
 * probe kept, when parts are missing and the ticket can no longer sign them: runFile then starts the upload over, as
 * for a gone one (M3-U74, M9-H3).
 */
function probed(upload: Upload, done: Result<unknown>, missing: readonly number[] | undefined): CloudropError | null {
  if (!upload.probe || (done.error && !missing)) return null;
  if (missing?.length && !canSign(upload)) return uploadExpired();
  const { entry, ticket } = upload;
  upload.probe = false;
  // Each size comes from the plan, without slicing the file (final review M2); a single PUT is the whole file.
  const { size } = entry.file;
  // A Set: 0.6 ms instead of 20 ms for an array at 10,000 parts with 9,000 missing (M4-F7).
  const lacking = new Set(missing);
  for (const part of entry.landed) {
    const sent = ticket.kind === "multipart" ? sizeOfPart(size, ticket.partSize, part) : size;
    if (!lacking.has(part)) entry.progress.sent(part, sent, sent);
  }
  // The caller counts a repair round for this answer next: given back here.
  if (missing) upload.repairs--;
  return null;
}

/**
 * Asks the server once to complete the file, and notes what the answer says about a completion in doubt. Without a
 * signal: the server may finish a /complete (and run onComplete) after the browser stopped waiting (S14).
 */
async function complete(context: UploadContext, upload: Upload): Promise<Result<CompleteResponse<unknown>>> {
  const done = await context.confirm(upload);
  const { error } = done;
  const code = error?.code;
  // The file was cancelled while it waited for its batch: nothing was sent, so nothing is known or in doubt.
  if (code === "ABORTED") return done;
  // PARTS_MISSING clears the doubt wherever it arrives: the server sends it only while the multipart upload is still
  // open, so no earlier /complete finished the file and /abort deletes nothing recorded (ruling S-9). NO_SUCH_UPLOAD
  // too: the server sends it once it found the upload gone and no object of it stored (server/complete.ts, M3-U83).
  // And NOT_UPLOADED: the bucket holds no object under the key, so /abort has nothing to delete (M11-R80). The same
  // proof ends a resumed upload's `keepStored` (M11-R260).
  if (code === "PARTS_MISSING" || code === "NO_SUCH_UPLOAD" || code === "NOT_UPLOADED") {
    upload.mayBeComplete = false;
    upload.keepStored = false;
  }
  // The server's word that the ticket is over ends the doubt too: no /complete can settle it any more, and the
  // ticket's row or parts still hold the owner's room. What stays of the doubt is `keepStored` (M11-R201).
  else if (error && retryStep(error) === "new") {
    upload.keepStored ||= upload.mayBeComplete;
    upload.mayBeComplete = false;
  }
  // Otherwise sticky: a later answer does not undo an earlier /complete that may have finished (S14, M3-H16). One
  // the client never sent finished nothing (M11-R82).
  else if (error) upload.mayBeComplete ||= code === "SERVER_ERROR" || (code === "NETWORK_ERROR" && wasSent(error));
  return done;
}

/**
 * The parts `done` says the bucket lacks, of `all` the upload has. To a resumed upload's probe NOT_UPLOADED says the
 * bucket holds nothing of it: a single PUT that never landed (M14-C14), or a deferred multipart upload no /sign ever
 * created (M14-C11). Every part is then missing. After the probe, NOT_UPLOADED fails the file for retry().
 */
function missingOf(upload: Upload, { error }: Result<unknown>, all: readonly number[]): readonly number[] | undefined {
  if (error?.code === "PARTS_MISSING") return error.parts;
  return upload.probe && error?.code === "NOT_UPLOADED" ? all : undefined;
}

/** Sends the parts that have not landed and completes the file. ABORTED when `signal` (the pass's) fired first. */
export async function sendAndComplete(
  context: UploadContext,
  upload: Upload,
  signal: AbortSignal,
): Promise<Result<CompleteResponse<unknown>>> {
  const { ticket, entry } = upload;
  const sender = senderFor(context, upload, signal);
  const partNumbers = Array.from({ length: ticket.kind === "single" ? 1 : ticket.partCount }, (_, index) => index + 1);
  for (;;) {
    const unsent = partNumbers.filter((partNumber) => !entry.landed.has(partNumber));
    const sent = await sendParts(sender, unsent);
    if (sent.error) return fail(sent.error);
    // Paused after the last part landed: /complete waits for the next pass, which sends nothing first.
    if (signal.aborted) return fail(aborted());
    moveTo(entry, "completing");
    const done = await withRetry(() => complete(context, upload), entry.cancel.signal);
    const missing = missingOf(upload, done, partNumbers);
    const gone = probed(upload, done, missing);
    if (gone) return fail(gone);
    // A cancel during /complete ends the file with this answer rather than start a repair (M4-F4).
    if (!missing?.length || upload.repairs === REPAIR_ROUNDS || entry.cancel.signal.aborted) return done;
    upload.repairs++;
    for (const partNumber of missing) entry.landed.delete(partNumber);
    // Uploading again at once, so a pause applies to the repair (ruling M3-U4).
    moveTo(entry, "uploading");
  }
}
