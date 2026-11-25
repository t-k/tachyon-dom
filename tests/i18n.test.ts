import { describe, expect, it } from "vitest";
import { createI18n, localeMiddleware } from "../src/i18n";
import { renderRoute } from "../src/router";

describe("i18n routing", () => {
  it("translates with interpolation and falls back to the default locale", () => {
    const i18n = createI18n({
      defaultLocale: "en",
      locales: ["en", "ja"],
      messages: {
        en: { greeting: "Hello {name}", saved: "Saved" },
        ja: { greeting: "こんにちは{name}" },
      },
    });

    expect(i18n.t("ja", "greeting", { name: "Ada" })).toBe("こんにちはAda");
    expect(i18n.t("ja", "saved")).toBe("Saved");
    expect(i18n.localeFromPath("/ja/dashboard")).toBe("ja");
  });

  it("redirects unprefixed requests to the negotiated locale prefix", async () => {
    const middleware = localeMiddleware({
      defaultLocale: "en",
      locales: ["en", "ja"],
      cookieName: "lang",
    });
    const request = new Request("https://example.com/dashboard?tab=1", {
      headers: { "accept-language": "ja,en;q=0.8" },
    });

    const result = await renderRoute([{ path: "/dashboard", render: () => "ok" }], request, {
      middleware: [middleware],
    });

    expect(result.ok).toBe(true);
    expect(result.ok && result.value.status).toBe(302);
    expect(result.ok && result.value.headers.get("location")).toBe("/ja/dashboard?tab=1");
  });

  it("handles Accept-Language q-weights, regional tags, empty messages, falsy interpolations, and cookie/root middleware edges", async () => {
    const i18n = createI18n({
      defaultLocale: "en",
      locales: ["en", "ja"],
      messages: {
        en: { empty: "fallback", count: "{n}:{flag}:{missing}" },
        ja: { empty: "" },
      },
    });

    // Empty string message is preserved (not falling back to defaultLocale or key); missing key returns key.
    expect(i18n.t("ja", "empty")).toBe("");
    expect(i18n.t("ja", "unknown.key")).toBe("unknown.key");
    expect(i18n.t("en", "count", { n: 0, flag: false })).toBe("0:false:");

    // Accept-Language: q=0 and q=NaN excluded, q-weight descending sort, regional tag normalized to base.
    expect(
      i18n.negotiateLocale(
        new Request("https://example.com/", {
          headers: { "accept-language": "ja;q=0, en;q=0.4, ja-JP;q=0.9, fr;q=bad" },
        }),
      ),
    ).toBe("ja");
    // Parameter containing q= not at start is ignored (defaults to q=1).
    expect(
      i18n.negotiateLocale(
        new Request("https://example.com/", {
          headers: { "accept-language": "ja;fooq=0.1, en;q=0.8" },
        }),
      ),
    ).toBe("ja");
    // Cookie negotiation picks matching cookie and ignores unrelated cookies.
    expect(
      i18n.negotiateLocale(
        new Request("https://example.com/", {
          headers: { cookie: "theme=dark; lang=ja" },
        }),
      ),
    ).toBe("ja");

    // Middleware passes through already-prefixed paths, redirects root "/" without trailing slash,
    // and honors custom cookieName and status.
    const mw = localeMiddleware({
      defaultLocale: "en",
      locales: ["en", "ja"],
      cookieName: "locale",
      status: 307,
    });
    const passthrough = await renderRoute(
      [{ path: "/ja/about", render: () => "ok" }],
      new Request("https://example.com/ja/about"),
      { middleware: [mw] },
    );
    expect(passthrough.ok && passthrough.value.status).toBe(200);

    const rootRedirect = await renderRoute(
      [{ path: "/", render: () => "ok" }],
      new Request("https://example.com/", { headers: { cookie: "locale=ja" } }),
      { middleware: [mw] },
    );
    expect(rootRedirect.ok && rootRedirect.value.status).toBe(307);
    expect(rootRedirect.ok && rootRedirect.value.headers.get("location")).toBe("/ja");

    // Unknown cookie locale falls back to Accept-Language negotiation.
    const fallbackRedirect = await renderRoute(
      [{ path: "/", render: () => "ok" }],
      new Request("https://example.com/", { headers: { cookie: "locale=zz", "accept-language": "ja" } }),
      { middleware: [mw] },
    );
    expect(fallbackRedirect.ok && fallbackRedirect.value.headers.get("location")).toBe("/ja");
  });
});
