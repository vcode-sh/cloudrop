// Who may upload, and which of the request's files (spec §5, M14-S2): what `authorize` answered, then the plugins'
// beforeUpload, then the route's `admit`. Nothing is reserved or signed before all three have passed a file.

import { type CloudropError, fail, isCloudropError, ok, type Result } from "../errors.ts";
import { isPlainObject } from "../input.ts";
import type { RouteConfig, ServerConfig } from "./config.ts";
import { abortContexts, runBeforeUpload, runOnAbort } from "./plugin-hooks.ts";
import type { AbortContext, Logger, PluginFile } from "./plugins.ts";
import { isRefusal, refusalError, uploadRefusal } from "./refusal.ts";
import { MAX_METADATA_JSON_BYTES } from "./schema.ts";

const encoder = new TextEncoder();

/**
 * What `authorize` answered: a refusal, or the caller with the one JSON snapshot of it the token carries, measured and
 * signed as the same text, because a toJSON may answer differently each time it runs. Anything else is the route's bug,
 * thrown for the handler to report; JSON.stringify throws for a BigInt or a cycle too.
 */
export function readAuth(
  routeName: string,
  auth: unknown,
  logger: Logger,
): Result<{ auth: Record<string, unknown>; ownerJson: string }> {
  if (isRefusal(auth)) return fail(refusalError(auth));
  if (isCloudropError(auth)) return fail(uploadRefusal(auth, "authorize", logger));
  // A CloudropError from a copy of cloudrop older than 1.0 carries no brand and fails the check above, so the message
  // names that cause.
  if (auth instanceof Error && auth.name === "CloudropError") {
    throw new TypeError(
      `Route "${routeName}": authorize returned a CloudropError from a cloudrop older than 1.0, which the server does not recognise. Install cloudrop once, so the route and the server share it.`,
    );
  }
  // Only a plain object whose JSON is an object authorizes: a Response or an Error is an object too, and reading one
  // as the user would sign uploads for a refused request.
  if (!isPlainObject(auth)) {
    throw new TypeError(
      `Route "${routeName}": authorize must return a plain object, unauthorized(), forbidden() or a CloudropError.`,
    );
  }
  const ownerJson: string | undefined = JSON.stringify(auth);
  if (ownerJson?.[0] !== "{") {
    throw new TypeError(
      `Route "${routeName}": authorize returned an object whose toJSON does not give a JSON object. Return plain data or unauthorized().`,
    );
  }
  if (encoder.encode(ownerJson).length > MAX_METADATA_JSON_BYTES) {
    throw new TypeError(`Route "${routeName}": authorize returned more than 2 KiB of JSON. Return ids, not records.`);
  }
  return ok({ auth, ownerJson });
}

/** What `admit` answered for `count` files: the whole request's refusal, or one verdict per file. */
function readVerdicts(route: RouteConfig, given: unknown, count: number): CloudropError | readonly unknown[] {
  if (isCloudropError(given)) return given;
  const fits =
    Array.isArray(given) && given.length === count && given.every((one) => one === "allow" || isCloudropError(one));
  if (fits) return given;
  throw new TypeError(
    `Route "${route.name}": admit must return one verdict per file, in the order given, each "allow" or a CloudropError (it was given ${count} files), or one CloudropError to refuse the whole request.`,
  );
}

export interface Admission {
  route: RouteConfig;
  request: Request;
  metadata: unknown;
  /** The live authorize result, which `admit` sees as `owner`, `prefix` and `key` do. */
  auth: object;
  /** Its JSON snapshot, which the plugins see. */
  pluginAuth: unknown;
  /** The files the route's own checks accepted, each with its key. */
  files: readonly PluginFile[];
}

/**
 * The plugins' beforeUpload, then the route's `admit` for the files the plugins left. Answers the error that refuses
 * the whole request, or the files refused alone, by id, each as `/upload` may send it. A file `admit` refuses is
 * released on every plugin, since each of them accepted it; so is every file when `admit` refuses the request, throws
 * or answers something else, which is the route's bug and is thrown on.
 */
export async function admitFiles(
  config: ServerConfig,
  { route, request, metadata, auth, pluginAuth, files }: Admission,
): Promise<Result<ReadonlyMap<string, CloudropError>>> {
  const { plugins, logger } = config;
  const shared = { route: route.name, metadata, auth: pluginAuth };
  const refused = await runBeforeUpload(plugins, { request, accept: route.accept, files, ...shared }, logger);
  const source = "a plugin's beforeUpload";
  if (isCloudropError(refused)) return fail(uploadRefusal(refused, source, logger));
  const refusals = new Map([...refused].map(([id, error]) => [id, uploadRefusal(error, source, logger)]));
  const left = files.filter((file) => !refusals.has(file.id));
  const { admit } = route.definition;
  if (!admit || left.length === 0) return ok(refusals);
  const release = (released: readonly PluginFile[], reason: AbortContext["reason"]) =>
    runOnAbort(plugins, abortContexts(shared, released, reason), logger);
  let verdicts: CloudropError | readonly unknown[];
  try {
    // Copies: what `admit` writes to a file must not change what is then reserved and signed.
    const asked = left.map(({ id, key, name, size, type, fileMetadata }) => ({
      id,
      key,
      name,
      size,
      type,
      fileMetadata,
    }));
    verdicts = readVerdicts(route, await admit({ ...auth, request, metadata, files: asked }), left.length);
  } catch (error) {
    await release(left, "failed");
    throw error;
  }
  if (isCloudropError(verdicts)) {
    await release(left, "rejected");
    return fail(uploadRefusal(verdicts, "admit", logger));
  }
  const turnedAway = left.filter((file, index) => {
    const verdict = verdicts[index];
    if (isCloudropError(verdict)) refusals.set(file.id, uploadRefusal(verdict, "admit", logger));
    return verdict !== "allow";
  });
  await release(turnedAway, "rejected");
  return ok(refusals);
}
