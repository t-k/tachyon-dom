import { afterEach, describe, expect, it } from "vitest";
import {
  createCookieSessionStorage,
  createMemorySessionStorage,
  parseCookies,
  serializeCookie,
  signCookieValue,
  verifySignedCookieValue,
} from "../src/cookies";
import { escapeHtml } from "../src/html-escape";

const SECRET_A = "a".repeat(32);
const SECRET_B = "b".repeat(32);
const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");

const restoreCrypto = (): void => {
  if (cryptoDescriptor) {
    Object.defineProperty(globalThis, "crypto", cryptoDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "crypto");
  }
};

describe("cookies and html-escape security boundaries", () => {
  afterEach(restoreCrypto);

  it("round-trips multiple spaces and rejects DEL (0x7f) and malformed cookie names", () => {
    const serialized = serializeCookie("msg", "hello world again", { maxAge: 1.7 });
    expect(serialized).toBe("msg=hello+world+again; Max-Age=1");
    expect(parseCookies(serialized.split(";")[0])).toEqual({ msg: "hello world again" });

    expect(serializeCookie("neg", "x", { maxAge: -1.7 })).toBe("neg=x; Max-Age=-1");
    expect(parseCookies("good=1; bad=a\x7fb; %zz=broken")).toEqual({ good: "1" });
    expect(() => serializeCookie("k", "v", { path: "/a\x7fb" })).toThrow("Invalid cookie Path.");
  });

  it("validates cookie Domain strictly with anchors and rejects control chars, semicolons, and whitespace", () => {
    expect(serializeCookie("k", "v", { domain: "sub.example-1.com" })).toBe("k=v; Domain=sub.example-1.com");
    for (const domain of ["a\x1fb", "a\x7fb", "example.com;HttpOnly", "example .com", "!example.com", "example.com!"]) {
      expect(() => serializeCookie("k", "v", { domain }), domain).toThrow("Invalid cookie Domain.");
    }
  });

  it("validates base64url payloads, padding lengths, and empty signature/payload segments", () => {
    // Payloads of various byte lengths exercise all base64url mod-4 padding cases (0, 2, 3).
    for (const payload of ["a", "ab", "abc", "abcd"]) {
      const signed = signCookieValue(payload, SECRET_A);
      expect(verifySignedCookieValue(signed, SECRET_A)).toBe(payload);
    }

    expect(verifySignedCookieValue(".sig", SECRET_A)).toBeUndefined();
    expect(verifySignedCookieValue("payload.", SECRET_A)).toBeUndefined();
    expect(verifySignedCookieValue("a.a", SECRET_A)).toBeUndefined();
    expect(verifySignedCookieValue("abc.!abc", SECRET_A)).toBeUndefined();
    expect(verifySignedCookieValue("abc.abc!", SECRET_A)).toBeUndefined();
  });

  it("enforces __Host- and __Secure- prefix checks only at the start of cookie names", () => {
    expect(() =>
      createMemorySessionStorage({ cookieName: "foo__Host-bar", cookie: { secure: false, path: "/sub" } }),
    ).not.toThrow();
    expect(() =>
      createMemorySessionStorage({ cookieName: "foo__Secure-bar", cookie: { secure: false } }),
    ).not.toThrow();
    expect(() => createMemorySessionStorage({ cookieName: "__Secure-ok", cookie: { secure: true } })).not.toThrow();
    expect(() => createMemorySessionStorage({ cookieName: "__Secure-bad", cookie: { secure: false } })).toThrow(
      "__Secure- cookies require Secure.",
    );
  });

  it("falls back from crypto.randomUUID to crypto.getRandomValues and fails closed without crypto", async () => {
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: {
        getRandomValues: (arr: Uint8Array) => {
          arr.fill(7);
          return arr;
        },
      },
    });
    const mem = createMemorySessionStorage();
    const created = await mem.createSession({ role: "user" });
    expect(created.id.length).toBeGreaterThan(0);

    Object.defineProperty(globalThis, "crypto", { configurable: true, value: undefined });
    await expect(mem.createSession({ role: "user" })).rejects.toThrow("cryptographically secure random number generator");
  });

  it("enforces cookie session secret lengths, maxAgeMs bounds, expiry, and rotation", async () => {
    expect(() =>
      createCookieSessionStorage({ secret: SECRET_A, verificationSecrets: ["too-short"] }),
    ).toThrow("at least 32 bytes");

    for (const badMaxAge of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createCookieSessionStorage({ secret: SECRET_A, maxAgeMs: badMaxAge })).toThrow(
        "positive finite number",
      );
    }

    let clock = 10_000;
    const storage = createCookieSessionStorage<{ user?: string }>({
      secret: SECRET_B,
      verificationSecrets: [SECRET_A],
      maxAgeMs: 1_500,
      now: () => clock,
      id: () => "fixed-id",
    });

    const session = await storage.createSession({ user: "ada" });
    expect(session.id).toBe("fixed-id");
    const header = await storage.commitSession(session);
    // 1500ms -> Math.ceil(1.5) = 2s (floor/round would differ or be 1/2; 1200ms gives ceil=2 vs floor/round=1).
    expect(header).toContain("Max-Age=2");
    const cookiePair = header.split(";")[0]!;
    expect(await storage.getSession(cookiePair)).toEqual({ id: "fixed-id", data: { user: "ada" } });

    // Exactly at expiresAt (10_000 + 1_500 = 11_500) -> expired.
    clock = 11_500;
    expect(await storage.getSession(cookiePair)).toEqual({ id: "", data: {} });

    // Tampered expiresAt (non-number / missing) fails closed when maxAgeMs is configured.
    const noExpirySigned = signCookieValue(JSON.stringify({ id: "x", data: { user: "ada" } }), SECRET_B);
    expect(await storage.getSession(`__Host-tachyon_session=${noExpirySigned}`)).toEqual({ id: "", data: {} });
    const badExpirySigned = signCookieValue(
      JSON.stringify({ id: "x", data: { user: "ada" }, expiresAt: "soon" }),
      SECRET_B,
    );
    expect(await storage.getSession(`__Host-tachyon_session=${badExpirySigned}`)).toEqual({ id: "", data: {} });

    // Verify 1200ms specifically distinguishes Math.ceil (2) from Math.floor/Math.round (1).
    const shortStorage = createCookieSessionStorage({ secret: SECRET_A, maxAgeMs: 1_200 });
    const shortHeader = await shortStorage.commitSession(await shortStorage.createSession({}));
    expect(shortHeader).toContain("Max-Age=2");
  });

  it("escapes all HTML special characters and preserves falsy non-nullish primitives", () => {
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(undefined)).toBe("");
    expect(escapeHtml(0)).toBe("0");
    expect(escapeHtml(false)).toBe("false");
    expect(escapeHtml("plain text")).toBe("plain text");
    expect(escapeHtml(`<a href="x" title='y'>a & b</a>`)).toBe(
      "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;a &amp; b&lt;/a&gt;",
    );
  });
});
