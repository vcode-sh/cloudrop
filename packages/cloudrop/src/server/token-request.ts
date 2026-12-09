import { CloudropError, fail, ok, type Result } from "../errors.ts";
import { invalidInput, isPlainObject } from "../input.ts";
import type { EndpointConfig, RouteConfig } from "./config.ts";
import { abortContexts } from "./plugin-hooks.ts";
import type { AbortContext } from "./plugins.ts";
import { nowSeconds } from "./presign.ts";
import { invalidToken, type UploadTokenPayload, uploadExpired, verifyToken } from "./token.ts";

/** The verified token of a `/sign`, `/complete` or `/abort` body. */
export async function readToken(
  body: unknown,
  config: EndpointConfig,
  options: { allowExpired?: boolean } = {},
): Promise<Result<UploadTokenPayload>> {
  if (!isPlainObject(body)) return fail(invalidInput('Send a JSON object with the upload token: { "token": "..." }.'));
  return verifyToken(body.token, config.tokenKeys.all, nowSeconds(), options);
}

/**
 * The verified token of a `/sign` or `/complete` body and the route it was issued for. The route is looked up again: a
 * route removed by a deploy stops accepting its old tokens. `storedAfterExpiry`: a token whose row a store keeps passes
 * its expiry, for the row to decide (a replay); every other token is refused at expiry, before the route lookup.
 */
export async function readTokenRequest(
  body: unknown,
  config: EndpointConfig,
  options: { storedAfterExpiry?: boolean } = {},
): Promise<Result<{ token: UploadTokenPayload; route: RouteConfig }>> {
  const verified = await readToken(body, config, {
    allowExpired: options.storedAfterExpiry && config.store !== undefined,
  });
  if (verified.error) return verified;
  const read = checked(verified.data, config);
  return read.error ? fail(read.error) : ok({ token: read.token, route: read.route });
}

const unknownRoute = (): CloudropError =>
  new CloudropError("UNKNOWN_ROUTE", "The upload route of this token no longer exists. Start a new upload.");

/** A token whose signature verified, with its route, or why this server does not take it. */
type ReadToken =
  | { token: UploadTokenPayload; route: RouteConfig; error: null }
  | { token: UploadTokenPayload; route: null; error: CloudropError };

function checked(token: UploadTokenPayload, config: EndpointConfig): ReadToken {
  const refused = (error: CloudropError): ReadToken => ({ token, route: null, error });
  const hasRow = config.store !== undefined && token.stored === true;
  if (nowSeconds() >= token.exp && !hasRow) return refused(uploadExpired());
  // A deferred upload's id is on its row: without one, nothing says which upload the token means (M14-F5).
  if (token.deferred && !hasRow) return refused(invalidToken());
  const route = config.routes.get(token.route);
  return route ? { token, route, error: null } : refused(unknownRoute());
}

/**
 * One token of a `/complete` or a `/complete-batch`, read as `readTokenRequest` reads it with `storedAfterExpiry`. A
 * refusal still answers the token's payload once its signature verified, so the event of the failure names the file.
 */
export async function readCompletion(
  given: unknown,
  config: EndpointConfig,
): Promise<ReadToken | { token: null; route: null; error: CloudropError }> {
  const verified = await verifyToken(given, config.tokenKeys.all, nowSeconds(), { allowExpired: !!config.store });
  return verified.error ? { token: null, route: null, error: verified.error } : checked(verified.data, config);
}

/** The onAbort context for a token's file, as the one-element list runOnAbort takes. */
export function tokenAbortContexts(token: UploadTokenPayload, reason: AbortContext["reason"]): AbortContext[] {
  const { id, key, name, size, type, fileMetadata } = token;
  return abortContexts(
    { route: token.route, metadata: token.metadata, auth: token.owner },
    [{ id, key, name, size, type, ...(fileMetadata !== undefined && { fileMetadata }) }],
    reason,
  );
}
