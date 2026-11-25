import { describe, expect, it } from "vitest";
import { parseTemplate } from "../src/compiler/parser";

describe("parseTemplate", () => {
  it("handles tab, carriage return, newline whitespace, comments after -->, empty raw-text, and unquoted attrs before />", () => {
    const parsed = parseTemplate(
      "\t\r\n<div\tclass=\"a\"\r\ndata-x=val>before --> <!-- ignored --><span>ok</span><script></script><input value=foo/></div>\r\n",
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.value.tagName).toBe("div");
    expect(parsed.value.attrs.map((a) => [a.name, a.value])).toEqual([
      ["class", "a"],
      ["data-x", "val"],
    ]);

    const [textNode, spanNode, scriptNode, inputNode] = parsed.value.children;
    expect(textNode).toMatchObject({ type: "text", value: "before --> " });
    expect(spanNode).toMatchObject({ type: "element", tagName: "span" });
    expect(scriptNode).toMatchObject({ type: "element", tagName: "script", children: [] });
    expect(inputNode).toMatchObject({
      type: "element",
      tagName: "input",
      attrs: [expect.objectContaining({ name: "value", value: "foo" })],
    });
  });

  it("rejects malformed opening, closing, comment, raw-text, and multi-root templates", () => {
    const invalidInputs = [
      "plain text",
      "</div>",
      "<!-- comment only -->",
      "<div><!-- unclosed comment",
      "<div class='ok'",
      "<div><span></div>",
      "<div>",
      "<div></div extra>",
      "<script>const x = 1;",
      "<div></div><span></span>",
    ];

    for (const source of invalidInputs) {
      expect(parseTemplate(source).ok, source).toBe(false);
    }
  });
});
