// Setup shared by the /complete unit tests: a route that takes any file and the calls that complete an upload, or a
// batch of them. It builds inputs only; every expected value stays in the tests.

import type { CompleteBatchItemResult, CompleteResponse, ErrorBody } from "../protocol/types.ts";
import { allowAnyone, type Route, route } from "../server/route.ts";
import type { ServerFixture } from "./server-fixture.ts";

export const files: Route<undefined, null> = route({ accept: "*/*", maxSize: "1GB", authorize: allowAnyone });

export async function complete(
  fixture: ServerFixture,
  token: string,
): Promise<{ status: number; body: CompleteResponse & { error?: Record<string, unknown> } }> {
  const response = await fixture.post("complete", { token });
  return {
    status: response.status,
    body: (await response.json()) as CompleteResponse & { error?: Record<string, unknown> },
  };
}

/** POSTs /complete-batch: the status, the `Retry-After` header and the answer, an error's body when it is one. */
export async function completeBatch(
  fixture: ServerFixture,
  tokens: readonly unknown[],
): Promise<{ status: number; retryAfter: string | null; results?: CompleteBatchItemResult[]; error?: ErrorBody }> {
  const response = await fixture.post("complete-batch", { tokens });
  const body = (await response.json()) as { results?: CompleteBatchItemResult[]; error?: ErrorBody };
  return { status: response.status, retryAfter: response.headers.get("retry-after"), ...body };
}
