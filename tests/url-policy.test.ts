import { describe, expect, it } from "vitest";
import {
  decideSrcset,
  decideUrlAttribute,
  sanitizeElementUrlAttributes,
  sanitizeMetaRefreshContent,
  sanitizeUrlAttributeValue,
  urlKindForAttribute,
  urlPurposeForAttribute,
} from "../src/url-policy";

describe("URL attribute policy", () => {
  it.each([
    ["object", "data", "subresource", "url"],
    ["video", "poster", "subresource", "url"],
    ["audio", "poster", "subresource", "url"],
    ["img", "srcset", "subresource", "srcset"],
    ["source", "srcset", "subresource", "srcset"],
    ["audio", "src", "subresource", "url"],
    ["embed", "src", "subresource", "url"],
    ["iframe", "src", "subresource", "url"],
    ["base", "href", "document-navigation", "url"],
    ["a", "href", "document-navigation", "url"],
    ["link", "href", "subresource", "url"],
    ["script", "src", "subresource", "url"],
    ["use", "xlink:href", "subresource", "url"],
    ["form", "action", "form-submission", "url"],
    ["button", "formaction", "form-submission", "url"],
  ])("maps %s[%s] to its canonical policy", (element, attribute, purpose, kind) => {
    expect(urlPurposeForAttribute(element as string, attribute as string)).toBe(purpose);
    expect(urlKindForAttribute(element as string, attribute as string)).toBe(kind);
  });

  it.each(["https://example.com/?q=100%", "https://example.com/a%zz", "/search?q=100%", "/search?q=%20", "/検索?q=値"])(
    "allows a safe URL containing percent or non-ASCII text: %s",
    (value) => {
      expect(decideUrlAttribute({ element: "a", attribute: "href", purpose: "document-navigation", value })).toEqual({
        ok: true,
        value,
      });
    },
  );

  it.each([
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "//evil.example/path",
    "java\tscript:alert(1)",
    "java%73cript:alert(1)",
    "/%5C%5Cevil.example/path",
  ])("rejects an unsafe or obfuscated URL: %s", (value) => {
    expect(decideUrlAttribute({ element: "a", attribute: "href", purpose: "document-navigation", value }).ok).toBe(
      false,
    );
  });

  it("validates every srcset candidate and descriptor", () => {
    expect(sanitizeUrlAttributeValue("img", "srcset", "/a.jpg 1x, https://cdn.example/b.jpg 2x")).toBe(
      "/a.jpg 1x, https://cdn.example/b.jpg 2x",
    );
    expect(sanitizeUrlAttributeValue("source", "srcset", "/a%2Cb.jpg 640w, /b.jpg 1280w")).toBe(
      "/a%2Cb.jpg 640w, /b.jpg 1280w",
    );
    for (const value of [
      "/safe.jpg 1x, javascript:alert(1) 2x",
      "data:image/png;base64,AAAA 1x",
      "/a.jpg 0x",
      "/a.jpg 1x 2x",
      "/a.jpg 1q",
      "/a.jpg 1x,",
    ]) {
      expect(() => sanitizeUrlAttributeValue("img", "srcset", value), value).toThrow("Unsafe URL for srcset");
    }
  });

  it("validates meta refresh as a whole-element policy", () => {
    expect(sanitizeMetaRefreshContent("0; url=/login")).toEqual({ ok: true, value: "0; url=/login" });
    expect(sanitizeMetaRefreshContent("5")).toEqual({ ok: true, value: "5" });
    expect(sanitizeMetaRefreshContent("0; URL=javascript:alert(1)").ok).toBe(false);
    expect(sanitizeMetaRefreshContent("0; url=/safe; url=//evil.example").ok).toBe(false);
    expect(sanitizeMetaRefreshContent("0;url='javascript:alert(1)'junk").ok).toBe(false);
    expect(sanitizeMetaRefreshContent('0;url="https://example.test/path"junk').ok).toBe(false);
    expect(sanitizeMetaRefreshContent("0;url='https://example.test/path").ok).toBe(false);

    const safe = sanitizeElementUrlAttributes("meta", { "http-equiv": " Refresh ", content: "0;url=/safe" });
    const unsafe = sanitizeElementUrlAttributes("meta", {
      content: "0;url=javascript:alert(1)",
      "HTTP-EQUIV": "REFRESH",
    });
    expect(safe.ok && safe.value.content).toBe("0;url=/safe");
    expect(unsafe.ok).toBe(false);
  });

  it.each([
    ["object", "data", "javascript:alert(1)"],
    ["object", "data", "data:text/html,<script>alert(1)</script>"],
    ["video", "poster", "javascript:alert(1)"],
  ])("rejects dangerous %s[%s] values", (element, attribute, value) => {
    expect(() => sanitizeUrlAttributeValue(element, attribute, value)).toThrow(`Unsafe URL for ${attribute}`);
  });

  it("enforces control character boundaries, raw vs decoded checks, and empty URLs", () => {
    // 0x20 (space) inside a URL is allowed; 0x1f and 0x7f are rejected.
    expect(decideUrlAttribute({ element: "a", attribute: "href", purpose: "document-navigation", value: "/a b" })).toEqual({
      ok: true,
      value: "/a b",
    });
    expect(decideUrlAttribute({ element: "a", attribute: "href", purpose: "document-navigation", value: "   " })).toEqual({
      ok: true,
      value: "",
    });
    // Raw control char, raw backslash, raw protocol-relative, and raw scheme with malformed percent-encoding.
    for (const value of [
      "/a\x1fb%zz",
      "/a\x7fb%zz",
      "/a\\b%zz",
      "//evil.example/%zz",
      "javascript:%zz",
      "/a%1fb",
      "/a%7fb",
      "%2F%2Fevil.example/path",
    ]) {
      expect(
        decideUrlAttribute({ element: "a", attribute: "href", purpose: "document-navigation", value }).ok,
        value,
      ).toBe(false);
    }
  });

  it("enforces scheme restrictions and allowedOrigins for navigation and subresources", () => {
    const allowedOrigins = ["https://allowed.example", "http://allowed.example"];

    // http and https schemes with allowedOrigins
    expect(
      decideUrlAttribute({
        element: "a",
        attribute: "href",
        purpose: "document-navigation",
        allowedOrigins,
        value: "http://allowed.example/page",
      }),
    ).toEqual({ ok: true, value: "http://allowed.example/page" });
    expect(
      decideUrlAttribute({
        element: "a",
        attribute: "href",
        purpose: "document-navigation",
        allowedOrigins,
        value: "https://other.example/page",
      }).ok,
    ).toBe(false);

    // Empty URLs are allowed even when allowedOrigins is set; non-root relative URLs are allowed without allowedOrigins.
    expect(
      decideUrlAttribute({
        element: "a",
        attribute: "href",
        purpose: "document-navigation",
        allowedOrigins,
        value: "",
      }),
    ).toEqual({ ok: true, value: "" });
    expect(
      decideUrlAttribute({
        element: "a",
        attribute: "href",
        purpose: "document-navigation",
        value: "relative/path",
      }),
    ).toEqual({ ok: true, value: "relative/path" });

    // Relative paths and fragments under allowedOrigins
    expect(
      decideUrlAttribute({
        element: "a",
        attribute: "href",
        purpose: "document-navigation",
        allowedOrigins,
        value: "/root-relative",
      }),
    ).toEqual({ ok: true, value: "/root-relative" });
    expect(
      decideUrlAttribute({
        element: "a",
        attribute: "href",
        purpose: "document-navigation",
        allowedOrigins,
        value: "relative/path",
      }).ok,
    ).toBe(false);
    expect(
      decideUrlAttribute({
        element: "a",
        attribute: "href",
        purpose: "document-navigation",
        allowedOrigins,
        value: "#section",
      }),
    ).toEqual({ ok: true, value: "#section" });
    expect(
      decideUrlAttribute({
        element: "a",
        attribute: "href",
        purpose: "document-navigation",
        allowedOrigins,
        value: "page#section",
      }).ok,
    ).toBe(false);
    expect(
      decideUrlAttribute({
        element: "img",
        attribute: "src",
        purpose: "subresource",
        allowedOrigins,
        value: "#section",
      }).ok,
    ).toBe(false);

    // mailto: and tel: are allowed only for document-navigation
    for (const value of ["mailto:user@example.com", "tel:+1234567890"]) {
      expect(
        decideUrlAttribute({ element: "a", attribute: "href", purpose: "document-navigation", value }),
      ).toEqual({ ok: true, value });
      expect(
        decideUrlAttribute({ element: "img", attribute: "src", purpose: "subresource", value }).ok,
      ).toBe(false);
    }

    // Invalid rule or mismatched purpose
    expect(
      decideUrlAttribute({ element: "div", attribute: "title", purpose: "subresource", value: "/safe" }),
    ).toEqual({ ok: false, message: "Invalid URL context for title." });
    expect(
      decideUrlAttribute({ element: "img", attribute: "src", purpose: "document-navigation", value: "/safe" }),
    ).toEqual({ ok: false, message: "Invalid URL context for src." });
  });

  it("enforces srcset descriptor anchors, defaults, and allowedOrigins", () => {
    expect(decideSrcset({ value: "/a.jpg" })).toEqual({ ok: true, value: "/a.jpg" });
    expect(decideSrcset({ value: "/a.jpg 1.5x" })).toEqual({ ok: true, value: "/a.jpg 1.5x" });
    expect(decideSrcset({ value: "   " })).toEqual({ ok: false, message: "Unsafe URL for srcset." });
    expect(decideSrcset({ attribute: "data-srcset", value: "javascript:alert(1)" })).toEqual({
      ok: false,
      message: "Unsafe URL for data-srcset.",
    });

    for (const value of ["/a.jpg x100w", "/a.jpg 100wx", "/a.jpg x2x", "/a.jpg 1x2x", "/a.jpg 2xx"]) {
      expect(decideSrcset({ value }).ok, value).toBe(false);
    }

    const allowedOrigins = ["https://cdn.example"];
    expect(
      sanitizeUrlAttributeValue("img", "srcset", "https://cdn.example/a.jpg 1x", allowedOrigins),
    ).toBe("https://cdn.example/a.jpg 1x");
    expect(() =>
      sanitizeUrlAttributeValue("img", "srcset", "https://evil.example/a.jpg 1x", allowedOrigins),
    ).toThrow("Unsafe URL for srcset");
    expect(
      sanitizeUrlAttributeValue("a", "href", "https://cdn.example/page", allowedOrigins),
    ).toBe("https://cdn.example/page");
    expect(() =>
      sanitizeUrlAttributeValue("a", "href", "https://evil.example/page", allowedOrigins),
    ).toThrow("Unsafe URL for href");
  });

  it("enforces meta refresh quoting, syntax, and allowedOrigins", () => {
    expect(sanitizeMetaRefreshContent('0; url="/safe"')).toEqual({ ok: true, value: '0; url="/safe"' });
    expect(sanitizeMetaRefreshContent("0; url='/safe'")).toEqual({ ok: true, value: "0; url='/safe'" });
    expect(sanitizeMetaRefreshContent('0; url=""')).toEqual({ ok: true, value: '0; url=""' });
    expect(sanitizeMetaRefreshContent("0; url=https://allowed.example/ok", ["https://allowed.example"])).toEqual({
      ok: true,
      value: "0; url=https://allowed.example/ok",
    });

    for (const value of [
      "not-a-number; url=/safe",
      '0; url="',
      "0; url='",
      '0; url="/a"b"',
      "0; url='/a'b'",
      '0; url=/a"b',
      "0; url=/a'b",
    ]) {
      expect(sanitizeMetaRefreshContent(value).ok, value).toBe(false);
    }
    expect(sanitizeMetaRefreshContent("0; url=https://other.example/x", ["https://allowed.example"]).ok).toBe(false);
  });

  it("sanitizes element attributes without mutating input and enforces SVG animation and meta refresh boundaries", () => {
    const input = { "http-equiv": "refresh", content: "  0; url=/safe  " };
    const result = sanitizeElementUrlAttributes("meta", input);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).not.toBe(input);
      expect(result.value).toEqual({ "http-equiv": "refresh", content: "0; url=/safe" });
      expect(input.content).toBe("  0; url=/safe  ");
    }

    // Non-meta element ignores meta refresh rules; non-refresh or contentless meta is allowed.
    expect(
      sanitizeElementUrlAttributes("div", { "http-equiv": "refresh", content: "0;url=javascript:alert(1)" }).ok,
    ).toBe(true);
    expect(
      sanitizeElementUrlAttributes("meta", { "http-equiv": "content-type", content: "text/html" }).ok,
    ).toBe(true);
    expect(sanitizeElementUrlAttributes("meta", { "http-equiv": "refresh" }).ok).toBe(true);

    // Duplicate case-variant keys use the first matching attribute.
    expect(
      sanitizeElementUrlAttributes("meta", {
        "http-equiv": "refresh",
        "HTTP-EQUIV": "content-type",
        content: "0;url=javascript:alert(1)",
      }).ok,
    ).toBe(false);
    expect(
      sanitizeElementUrlAttributes("meta", {
        "http-equiv": "refresh",
        content: "0;url=javascript:alert(1)",
        CONTENT: "0;url=/safe",
      }).ok,
    ).toBe(false);

    // SVG animation elements validate attributeName strictly.
    expect(
      sanitizeElementUrlAttributes("animate", { attributeName: "opacity", from: "0", to: "1" }).ok,
    ).toBe(true);
    for (const target of ["1opacity", "opacity!", "xlink:href", "href", "content", "http-equiv", "style", "onclick"]) {
      expect(
        sanitizeElementUrlAttributes("animate", { attributeName: target, to: "javascript:alert(1)" }).ok,
        target,
      ).toBe(false);
    }
  });
});
