import { describe, expect, it } from "vitest";
import { CloudropError } from "../errors.ts";
import { complete } from "../testing/complete-fixture.ts";
import { memoryStore } from "../testing/memory-store.ts";
import { hello, owned, storeFixture, TEXT } from "../testing/store-fixture.ts";
import type { CloudropPlugin } from "./plugins.ts";

// M12-R30: a retryable error from afterVerify is "not now", not a verdict on the file: the row stays open and the
// object stays, so the retry the answer asks for completes the file instead of being told it was never uploaded.
describe("POST /complete with a store: a retryable afterVerify error", () => {
  it("keeps the row pending and the object, and the retry completes it", async () => {
    const aborted: string[] = [];
    let busyScanner = true;
    const scanner: CloudropPlugin = {
      id: "scanner",
      server: {
        afterVerify: () =>
          busyScanner ? new CloudropError("SERVER_ERROR", "The scanner is busy.", { retryable: true }) : undefined,
        onAbort: ({ reason }) => void aborted.push(reason),
      },
    };
    const fixture = storeFixture({ files: owned }, { store: memoryStore(), plugins: [scanner] });
    const ticket = await fixture.single("files", TEXT);
    await fixture.send(ticket.put, hello);
    const first = await complete(fixture, ticket.token);
    expect({
      status: first.status,
      error: first.body.error,
      row: (await fixture.store.raw.files())[0]?.status,
      stored: (await fixture.storage.head(ticket.key)).data?.size,
      aborted,
    }).toEqual({
      status: 500,
      error: { code: "SERVER_ERROR", message: "The scanner is busy.", retryable: true },
      row: "pending",
      stored: 5,
      aborted: [],
    });
    busyScanner = false;
    expect((await complete(fixture, ticket.token)).status).toBe(200);
    expect((await fixture.store.raw.files())[0]?.status).toBe("completed");
  });
});
