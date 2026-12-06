import { describe, expect, it } from "vitest";
import { stripQuotes, xmlBlocks, xmlText, xmlValue } from "./xml.ts";

describe("xml reader", () => {
  const listParts = `<?xml version="1.0"?><ListPartsResult><PartNumberMarker>0</PartNumberMarker>
    <Part><PartNumber>1</PartNumber><ETag>&quot;abc&quot;</ETag><Size>5242880</Size></Part>
    <Part><PartNumber>2</PartNumber><ETag>"def"</ETag><Size>10</Size></Part></ListPartsResult>`;

  it("returns the inner XML of each Part element, not of PartNumberMarker", () => {
    expect(xmlBlocks(listParts, "Part")).toEqual([
      "<PartNumber>1</PartNumber><ETag>&quot;abc&quot;</ETag><Size>5242880</Size>",
      '<PartNumber>2</PartNumber><ETag>"def"</ETag><Size>10</Size>',
    ]);
  });

  it("decodes entities once and strips ETag quotes", () => {
    expect(stripQuotes(xmlText(xmlBlocks(listParts, "Part")[0] ?? "", "ETag") ?? "")).toBe("abc");
    expect(xmlText("<Key>a&amp;b&#x2F;c</Key>", "Key")).toBe("a&b/c");
    expect(xmlText("<Key>a&amp;lt;b</Key>", "Key")).toBe("a&lt;b");
  });

  it("leaves out-of-range numeric entities unchanged instead of throwing", () => {
    expect(xmlText("<Code>&#x110000;</Code>", "Code")).toBe("&#x110000;");
    expect(xmlText("<Code>&#99999999999;</Code>", "Code")).toBe("&#99999999999;");
  });

  it("does not let a self-closing element swallow the next block", () => {
    expect(xmlBlocks("<Part /><Part>2</Part>", "Part")).toEqual(["2"]);
    expect(xmlBlocks("<Part/><Part>2</Part>", "Part")).toEqual(["2"]);
  });

  it("keeps edge whitespace in text and trims it from values", () => {
    expect(xmlText("<Key> a\u00a0</Key>", "Key")).toBe(" a\u00a0");
    expect(xmlText("<Key>a&#32;</Key>", "Key")).toBe("a ");
    expect(xmlValue("<IsTruncated>\n  true\n</IsTruncated>", "IsTruncated")).toBe("true");
  });

  // Unclosed tags made the pattern scan to the end once per tag: 480 KB took 7 s. This input is over 1 MB and would
  // never finish within the timeout that way.
  it("reads opening tags that never end in linear time", () => {
    expect(xmlValue("<Code ".repeat(200_000), "Code")).toBeUndefined();
  }, 1000);
});
