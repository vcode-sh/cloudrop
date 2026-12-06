// Every text an /upload request carries, with the characters that break things downstream (M11-R196): a file's name and
// type either reach the store and the signed Content-Disposition safely, or are refused for that file alone.

import { describe, expect, it } from "vitest";
import type { FileTicket } from "../protocol/types.ts";
import { owned, storeFixture } from "../testing/store-fixture.ts";
import { upload } from "../testing/upload-fixture.ts";

const file = (name: string, type = "text/plain") => ({ name, size: 1, type });
const outcomes = (tickets: FileTicket[]) =>
  tickets.map((ticket) => (ticket.kind === "rejected" ? ticket.error.message : ticket.kind));

describe("POST /upload: the texts of a request", () => {
  it("refuses a name with NUL for that file alone, before the store sees it", async () => {
    const fixture = storeFixture({ owned });
    const { status, body } = await upload(fixture, {
      route: "owned",
      files: [file("first.txt"), file("a\u0000b.txt")],
    });
    expect(status).toBe(200);
    expect(body.files.map((ticket) => (ticket.kind === "rejected" ? ticket.error : ticket.kind))).toEqual([
      "single",
      {
        code: "INVALID_INPUT",
        message:
          "This file's name has a NUL character (U+0000), which cannot be stored. Rename the file, then add it again.",
        retryable: false,
      },
    ]);
    expect((await fixture.store.raw.files()).map((row) => row.name)).toEqual(["first.txt"]);
  });

  // The header is signed and sent as it is: a raw CR, LF or quote in it would end the value or start another header.
  it("keeps a name with CR, LF and a quote, percent-encoded in Content-Disposition", async () => {
    const fixture = storeFixture({ owned });
    const sent = 'a\r\nX-Injected: 1".txt';
    const ticket = await fixture.single("owned", file(sent));
    expect(ticket.put.headers["content-disposition"]).toBe(
      `attachment; filename="a__X-Injected: 1_.txt"; filename*=UTF-8''a%0D%0AX-Injected%3A%201%22.txt`,
    );
    expect((await fixture.store.raw.files()).map((row) => row.name)).toEqual([sent]);
  });

  it("refuses a type with NUL for that file alone", async () => {
    const fixture = storeFixture({ owned });
    const { body } = await upload(fixture, {
      route: "owned",
      files: [file("a.txt", "text/\u0000plain"), file("b.txt")],
    });
    expect(outcomes(body.files)).toEqual(["The file's type is not a valid MIME type. Pick another file.", "single"]);
    expect((await fixture.store.raw.files()).map((row) => row.name)).toEqual(["b.txt"]);
  });
});
