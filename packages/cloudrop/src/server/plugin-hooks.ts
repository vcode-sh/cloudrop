// How the handler runs the plugins' hooks (spec §8): their order, and what a refusal, a throw and a wrong return value
// do.

import { type CloudropError, isCloudropError } from "../errors.ts";
import type {
  AbortContext,
  AfterVerifyContext,
  BeforeUploadContext,
  CloudropPlugin,
  Logger,
  PluginFile,
} from "./plugins.ts";

function refusal(plugin: CloudropPlugin, hook: string, given: unknown): CloudropError | undefined {
  // null is nothing too: plain JavaScript returns it as easily as undefined.
  const value = given ?? undefined;
  if (value === undefined || isCloudropError(value)) return value;
  // A CloudropError from a copy of cloudrop older than 1.0 carries no brand and fails this check too, so the message
  // names that cause.
  throw new TypeError(
    `Plugin "${plugin.id}": ${hook} must return nothing or a CloudropError. A CloudropError from a cloudrop older than 1.0 is not recognised: install cloudrop once, so the plugin and the server share it.`,
  );
}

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

/**
 * beforeUpload on each plugin in order. The first refusal, or the first throw, stops the rest; the plugins that had
 * already accepted get onAbort, so a reservation made by an earlier plugin is released.
 */
export async function runBeforeUpload(
  plugins: readonly CloudropPlugin[],
  context: BeforeUploadContext,
  logger: Logger,
): Promise<CloudropError | undefined> {
  for (const [index, plugin] of plugins.entries()) {
    const release = (reason: AbortContext["reason"]) =>
      runOnAbort(plugins.slice(0, index), abortContexts(context, context.files, reason), logger);
    let refused: CloudropError | undefined;
    try {
      refused = refusal(plugin, "beforeUpload", await plugin.server?.beforeUpload?.(context));
    } catch (error) {
      await release("failed");
      throw error;
    }
    if (refused) {
      await release("rejected");
      return refused;
    }
  }
  return undefined;
}

/** afterVerify on each plugin in order; the first refusal stops the rest. A throw escapes to the handler. */
export async function runAfterVerify(
  plugins: readonly CloudropPlugin[],
  context: AfterVerifyContext,
): Promise<CloudropError | undefined> {
  for (const plugin of plugins) {
    const refused = refusal(plugin, "afterVerify", await plugin.server?.afterVerify?.(context));
    if (refused) return refused;
  }
  return undefined;
}
