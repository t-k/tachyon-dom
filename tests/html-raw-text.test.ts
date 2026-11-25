import { describe, expect, it } from "vitest";
import { scanRawText } from "../src/html-raw-text";

describe("html raw-text scanner", () => {
  it("recognizes every HTML tag boundary character and rejects non-boundary suffixes", () => {
    for (const boundary of [">", "/", " ", "\t", "\n", "\f", "\r"]) {
      const input = `body</style${boundary}tail`;
      const result = scanRawText(input, 0, { tagName: "style", scriptState: "data" });
      expect(result, JSON.stringify(boundary)).toEqual({
        closingTagStart: 4,
        state: { tagName: "style", scriptState: "data" },
      });
    }

    // Non-boundary suffix like </stylex> must not close the raw-text element.
    expect(scanRawText("body</stylex>still-style</STYLE>", 0, { tagName: "style", scriptState: "data" })).toEqual({
      closingTagStart: 24,
      state: { tagName: "style", scriptState: "data" },
    });
  });

  it("does not enter script escaped state inside style elements", () => {
    const input = "/* <!-- <script> */</style>";
    expect(scanRawText(input, 0, { tagName: "style", scriptState: "data" })).toEqual({
      closingTagStart: 19,
      state: { tagName: "style", scriptState: "data" },
    });
  });

  it("tracks script data, escaped, and double-escaped states across boundaries", () => {
    // Enter escaped state via <!--, close inside escaped state and preserve scriptState="escaped".
    const escapedClose = scanRawText("<!-- comment </script>", 0, { tagName: "script", scriptState: "data" });
    expect(escapedClose).toEqual({
      closingTagStart: 13,
      state: { tagName: "script", scriptState: "escaped" },
    });

    // Double-escaped: <!-- <script> </script> stays inside script until real </script> after exiting double-escaped.
    const doubleEscaped = scanRawText("<!-- <script> inner </script> still --> </script>", 0, {
      tagName: "script",
      scriptState: "data",
    });
    expect(doubleEscaped).toEqual({
      closingTagStart: 40,
      state: { tagName: "script", scriptState: "data" },
    });

    // Exiting double-escaped via --> directly returns to data state.
    const exitDouble = scanRawText("<!-- <script> --> </script>", 0, { tagName: "script", scriptState: "data" });
    expect(exitDouble).toEqual({
      closingTagStart: 18,
      state: { tagName: "script", scriptState: "data" },
    });

    // Unclosed raw-text returns -1 with the final scriptState.
    const unclosed = scanRawText("<!-- <script>", 0, { tagName: "script", scriptState: "data" });
    expect(unclosed).toEqual({
      closingTagStart: -1,
      state: { tagName: "script", scriptState: "double-escaped" },
    });
  });
});
