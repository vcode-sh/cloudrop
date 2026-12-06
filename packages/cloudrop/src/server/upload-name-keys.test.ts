// A file's name in the key (M11-R222): a route whose `key` or `prefix` function builds the key from `file.name` gets
// names a person's files really have. A name the key cannot hold refuses that file alone; a key that is bad for
// another reason is still the route's bug.

import { describe, expect, it } from "vitest";
import type { FileTicket } from "../protocol/types.ts";
import { serverFixture } from "../testing/server-fixture.ts";
import { storeFixture } from "../testing/store-fixture.ts";
import { upload } from "../testing/upload-fixture.ts";
import { route } from "./route.ts";

const user = { accept: "*/*", maxSize: "1GB", maxFiles: 20, authorize: () => ({ userId: "u1" }) } as const;
/** The key most apps write first: the user's folder and the file's own name. */
const named = route(user, { key: ({ userId, file }) => `users/${userId}/${file.name}` });

/** A file the browser could not type, as it sends "Icon\r": no extension rule applies to its name. */
const file = (name: string) => ({ name, size: 1, type: "" });
/** What each file of the request was answered: its key, or the error of its own ticket. */
const answers = (tickets: FileTicket[]) =>
  tickets.map((ticket) => (ticket.kind === "rejected" ? ticket.error : ticket.key));
const refusal = (problem: string) => ({
  code: "INVALID_INPUT",
  message: `This file's name ${problem}, which this upload cannot store. Rename the file, then add it again.`,
  retryable: false,
});
const control = (codePoint: string) => refusal(`has a control character (${codePoint})`);
const PARTS = refusal('has a "." or ".." part, or an empty part beside a "/"');

describe("POST /upload on a route that puts file.name in the key", () => {
  it.for([
    // macOS names a folder's icon file "Icon\r".
    { name: "a trailing CR", sent: "Icon\r", answer: control("U+000D") },
    { name: "the name ..", sent: "..", answer: PARTS },
    { name: "a leading dot", sent: ".profile", answer: "users/u1/.profile" },
  ])("answers a name with $name in its own ticket, and the file beside it goes on", async ({ sent, answer }) => {
    const fixture = serverFixture({ named });
    const { status, body } = await upload(fixture, { route: "named", files: [file("first.txt"), file(sent)] });
    expect({ status, answers: answers(body.files) }).toEqual({ status: 200, answers: ["users/u1/first.txt", answer] });
    expect(fixture.logger.errors).toEqual([]);
  });
});

it("with a store, answers such a name in its own ticket and reserves no row for it", async () => {
  const owned = route(user, { owner: ({ userId }) => userId, key: ({ file: { name } }) => `mine/${name}` });
  const fixture = storeFixture({ named: owned });
  const { body } = await upload(fixture, { route: "named", files: [file("first.txt"), file("Icon\r"), file("..")] });
  expect(answers(body.files)).toEqual(["mine/first.txt", control("U+000D"), PARTS]);
  expect((await fixture.store.raw.files()).map((row) => row.name)).toEqual(["first.txt"]);
});
