// How the handler runs the plugins' hooks (spec §8): their order, and what a refusal, a throw and a wrong return value
// do.

import { type CloudropError, isCloudropError } from "../errors.ts";
import { isPlainObject } from "../input.ts";
import { emit, type OnEvent } from "./events.ts";
import type {
  AbortContext,
  AfterVerifyContext,
  BeforeUploadContext,
  CloudropPlugin,
  Logger,
  PluginFile,
} from "./plugins.ts";
import type { VerifiedAttributes } from "./route-context.ts";

/**
 * A hook's answer that is none of the values it may return: the plugin's bug. A CloudropError from a copy of cloudrop
 * older than 1.0 carries no brand and lands here too, so the message names that cause.
 */
const wrongAnswer = (plugin: CloudropPlugin, hook: string, allowed: string): TypeError =>
  new TypeError(
    `Plugin "${plugin.id}": ${hook} must return nothing, a CloudropError or ${allowed}. A CloudropError from a cloudrop older than 1.0 is not recognised: install cloudrop once, so the plugin and the server share it.`,
  );

/** The onAbort context of each file, all from one request: one route, one metadata, one auth. */
export function abortContexts(
  shared: { route: string; metadata: unknown; auth: unknown },
  files: readonly PluginFile[],
  reason: AbortContext["reason"],
): AbortContext[] {
  const { route, metadata, auth } = shared;
  return files.map((file) => ({ route, file, metadata, auth, reason }));
}

/** onAbort for each file on each plugin, in plugin order. A failing onAbort is logged and never stops the others. */
export async function runOnAbort(
  plugins: readonly CloudropPlugin[],
  contexts: readonly AbortContext[],
  logger: Logger,
): Promise<void> {
  for (const plugin of plugins) {
    for (const context of contexts) {
      try {
        await plugin.server?.onAbort?.(context);
      } catch (error) {
        logger.error(`cloudrop: plugin "${plugin.id}" failed in onAbort for file ${context.file.id}.`, error);
      }
    }
  }
}

/** Uploads that ended without a file: every plugin's onAbort, then one `upload.aborted` event for each. */
export async function uploadsEnded(
  config: { plugins: readonly CloudropPlugin[]; logger: Logger; onEvent: OnEvent | undefined },
  contexts: readonly AbortContext[],
): Promise<void> {
  await runOnAbort(config.plugins, contexts, config.logger);
  for (const { route, file, reason } of contexts)
    emit(config, { type: "upload.aborted", route, fileId: file.id, reason });
}

/** What one plugin's beforeUpload answered: nothing, the whole request's refusal, or the files it refuses, by id. */
function beforeUploadAnswer(plugin: CloudropPlugin, given: unknown): CloudropError | Map<string, CloudropError> | null {
  // null is nothing too: plain JavaScript returns it as easily as undefined.
  if (given === undefined || given === null) return null;
  if (isCloudropError(given)) return given;
  if (given instanceof Map && [...given.values()].every(isCloudropError)) return given;
  throw wrongAnswer(plugin, "beforeUpload", "a Map from a file's id to the CloudropError that file is refused with");
}

/**
 * beforeUpload on each plugin in order. A plugin refuses the whole request with one error, which stops the rest, or
 * some files with a map: those leave the request, so the plugins after it never see them. Either way, and after a
 * throw, the plugins that had already accepted a file get onAbort for it, so a reservation an earlier plugin made is
 * released. Answers the error that refuses the request, or the files refused alone, by id (M14-S2).
 */
export async function runBeforeUpload(
  plugins: readonly CloudropPlugin[],
  context: BeforeUploadContext,
  logger: Logger,
): Promise<CloudropError | Map<string, CloudropError>> {
  const refusals = new Map<string, CloudropError>();
  let files = context.files;
  for (const [index, plugin] of plugins.entries()) {
    if (files.length === 0) break;
    const release = (released: readonly PluginFile[], reason: AbortContext["reason"]) =>
      runOnAbort(plugins.slice(0, index), abortContexts(context, released, reason), logger);
    let answer: CloudropError | Map<string, CloudropError> | null;
    try {
      answer = beforeUploadAnswer(plugin, await plugin.server?.beforeUpload?.({ ...context, files }));
    } catch (error) {
      await release(files, "failed");
      throw error;
    }
    if (answer === null) continue;
    if (!(answer instanceof Map)) {
      await release(files, "rejected");
      return answer;
    }
    const refused = files.filter((file) => answer.has(file.id));
    for (const file of refused) refusals.set(file.id, answer.get(file.id) as CloudropError);
    await release(refused, "rejected");
    files = files.filter((file) => !answer.has(file.id));
  }
  return refusals;
}

/**
 * afterVerify on each plugin in order; the first refusal stops the rest. Otherwise the attributes the plugins
 * reported, a later plugin's over an earlier one's, or none when no plugin reported any. A throw escapes to the caller.
 */
export async function runAfterVerify(
  plugins: readonly CloudropPlugin[],
  context: AfterVerifyContext,
): Promise<{ refused?: CloudropError; attributes?: VerifiedAttributes }> {
  let attributes: Record<string, unknown> = {};
  for (const plugin of plugins) {
    const answer: unknown = (await plugin.server?.afterVerify?.(context)) ?? undefined;
    if (answer === undefined) continue;
    if (isCloudropError(answer)) return { refused: answer };
    const reported = isPlainObject(answer) ? (answer.attributes ?? {}) : null;
    if (!isPlainObject(reported)) throw wrongAnswer(plugin, "afterVerify", "{ attributes } with a plain object");
    attributes = { ...attributes, ...reported };
  }
  return Object.keys(attributes).length > 0 ? { attributes } : {};
}
