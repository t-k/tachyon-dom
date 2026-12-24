import { describe, expect, it } from "vitest";
import { createWorkersFetchHandler } from "../src/adapters/workers";
import { compileTemplate } from "../src/compiler/index";
import { normalizeHtmlTagWhitespace } from "../src/html-whitespace";
import { html, rawHtml } from "../src/server/html";

// JSON.parse() accepts unpaired surrogates, so request bodies and stored JSON can carry them into a render.
const units = {
  "low-low": "\udc00\udc00",
  "pair-low-low": "\ud83d\ude80\udc00\udc00",
  low: "\udc00",
  "high-high": "\ud800\ud800",
  "low-high": "\udc00\ud800",
  pair: "\ud83d\ude80",
} as const;

const documentAround = (root: "fragment" | "document", content: string): string =>
  root === "document" ? `<!doctype html><html><head></head><body>${content}</body></html>` : content;

describe("unpaired surrogates in parsed markup", () => {
  it.each([
    ["low-low", "text", "fragment", "literal-href"],
    ["low-low", "text", "fragment", "user-href"],
    ["low-low", "attribute", "fragment", "literal-href"],
    ["low-low", "split", "fragment", "literal-href"],
    ["pair-low-low", "text", "document", "literal-href"],
    ["pair", "text", "fragment", "literal-href"],
    ["low-high", "split", "document", "user-href"],
    ["pair-low-low", "attribute", "fragment", "user-href"],
    ["low", "text", "fragment", "literal-href"],
    ["high-high", "split", "document", "literal-href"],
    ["pair", "split", "document", "user-href"],
    ["low-high", "attribute", "fragment", "literal-href"],
    ["low", "split", "document", "user-href"],
    ["high-high", "attribute", "fragment", "user-href"],
    ["pair-low-low", "split", "document", "user-href"],
  ] as const)("renders %s units in %s of a %s checked because of a %s", (unit, place, root, trigger) => {
    const text = trigger === "user-href" ? `href=${units[unit]}` : units[unit];
    const link = trigger === "literal-href" ? '<a href="/x">x</a>' : "";
    const [open, close] = place === "attribute" ? ['<p title="', '">x</p>'] : ["<p>", "</p>"];
    const expected = documentAround(root, `${link}${open}${text}${close}`);
    const [before = "", after = ""] = documentAround(root, `${link}${open}|${close}`).split("|");
    // "split" puts the last code unit in its own interpolation, so the units only meet in the rendered output.
    const [strings, values] =
      place === "split"
        ? [
            [before, "", after],
            [text.slice(0, -1), text.slice(-1)],
          ]
        : [[before, after], [text]];

    expect(String(html(strings as unknown as TemplateStringsArray, ...values))).toBe(expected);
  });

  it.each([
    ["low-low", "text", "fragment"],
    ["low-low", "attribute", "document"],
    ["pair", "text", "fragment"],
    ["low-high", "text", "document"],
    ["low", "attribute", "fragment"],
    ["pair", "attribute", "document"],
    ["high-high", "text", "fragment"],
    ["pair-low-low", "text", "document"],
  ] as const)("keeps or normalizes tag whitespace around %s units in %s of a %s", (unit, place, root) => {
    const source = (space: string): string =>
      documentAround(
        root,
        place === "attribute" ? `<p${space}title="${units[unit]}">x</p>` : `<p${space}id="a">${units[unit]}</p>`,
      );

    // Markup with a parse error is returned unchanged, and an unpaired surrogate is a parse error.
    expect(normalizeHtmlTagWhitespace(source("  "))).toBe(source(unit === "pair" ? " " : "  "));
  });

  it("still checks URLs and attribute names in markup that follows unpaired surrogates", () => {
    const text = units["low-low"];

    expect(() => html`<p>${text}${rawHtml('<a href="javascript:alert(1)">x</a>')}</p>`).toThrow("Unsafe URL for href");
    expect(() => html`<p>${text}${rawHtml('<img onerror="alert(1)">')}</p>`).toThrow("Dangerous attribute");
  });

  it("compiles static await markup that contains unpaired surrogates", () => {
    const pending = `<p>${units["low-low"]}</p>`;

    expect(
      compileTemplate(`<main><await value={user} then="user" pending="${pending}"><p>{user}</p></await></main>`),
    ).toMatchObject({ ok: true });
  });

  it("answers a JSON request with replacement characters instead of failing", async () => {
    const handler = createWorkersFetchHandler({
      fetch: async (request) => {
        const { name } = (await request.json()) as { name: string };
        return new Response(String(html`<a href="/profile">${name}</a>`));
      },
    });

    const response = await handler.fetch(
      new Request("https://example.com/", { method: "POST", body: '{"name":"\\udc00\\udc00"}' }),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<a href="/profile">\ufffd\ufffd</a>');
  });
});
