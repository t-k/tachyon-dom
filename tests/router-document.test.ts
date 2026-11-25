import { describe, expect, it, vi } from "vitest";
import { json, renderRoute, renderRouteStream, type RouteDefinition } from "../src/router";
import { composeBufferedDocument, composeStreamingDocument, htmlDocument } from "../src/router-document";

const collect = async (chunks: AsyncIterable<string>): Promise<string> => {
  let output = "";
  for await (const chunk of chunks) output += chunk;
  return output;
};

const trackedChunks = (...values: string[]) => {
  let index = 0;
  const next = vi.fn(async () =>
    index < values.length
      ? { done: false as const, value: values[index++] as string }
      : { done: true as const, value: undefined },
  );
  const returnIterator = vi.fn(async () => ({ done: true as const, value: undefined }));
  const chunks: AsyncIterable<string> = {
    [Symbol.asyncIterator]: () => ({
      next,
      return: returnIterator,
    }),
  };
  return { chunks, next, returnIterator };
};

describe("route document and progressive layout composition", () => {
  it.each([
    [
      "synchronous throw",
      () => {
        throw new Error("composer failed");
      },
      "composer failed",
    ],
    ["asynchronous rejection", async () => Promise.reject(new Error("composer rejected")), "composer rejected"],
    [
      "invalid segments",
      () => ({ before: "<main>", after: "</main>", outlet: "many" }) as never,
      "must return bounded before/after segments",
    ],
  ])("closes an unpulled child exactly once after %s", async (_case, composer, message) => {
    const tracked = trackedChunks("child");

    await expect(
      composeStreamingDocument(tracked.chunks, { headHtml: "", resourceHints: "", stateScript: "" }, composer),
    ).rejects.toThrow(message);

    expect(tracked.next).not.toHaveBeenCalled();
    expect(tracked.returnIterator).toHaveBeenCalledTimes(1);
  });

  it("does not expose a legacy progressive outlet token to error hooks or boundaries", async () => {
    let hookError = "";
    let boundaryError = "";
    const routes: RouteDefinition[] = [
      {
        path: "/",
        render: ({ outlet }) => {
          throw new Error(`layout failed: ${outlet}`);
        },
        error: ({ error }) => {
          boundaryError = String(error);
          return "<h1>Contained</h1>";
        },
        children: [
          {
            path: "child",
            render: () => "buffered",
            stream: async function* () {
              yield "child";
            },
          },
        ],
      },
    ];

    const result = await renderRouteStream(routes, "https://example.test/child", {
      hooks: {
        onError: ({ error }) => {
          hookError = String(error);
        },
      },
    });
    if (!result.ok) throw new Error(result.error.message);

    expect(await collect(result.value.chunks)).toBe("<h1>Contained</h1>");
    expect(hookError).toBe("TypeError: A progressive ancestor layout failed while rendering.");
    expect(boundaryError).toBe(hookError);
    expect(hookError).not.toContain("__tachyon_progressive_outlet_");
  });

  it("preserves the route failure when progressive source cleanup rejects", async () => {
    const cleanup = vi.fn(async () => Promise.reject(new Error("cleanup failed")));
    const chunks: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => ({
        next: vi.fn(async () => ({ done: false as const, value: "child" })),
        return: cleanup,
      }),
    };
    const result = await renderRouteStream(
      [
        {
          path: "/",
          render: () => {
            throw new Error("route failed");
          },
          error: ({ error }) => `<h1>${error instanceof Error ? error.message : "unknown"}</h1>`,
          children: [{ path: "child", render: () => "buffered", stream: () => chunks }],
        },
      ],
      "https://example.test/child",
    );
    if (!result.ok) throw new Error(result.error.message);

    expect(await collect(result.value.chunks)).toBe("<h1>A progressive ancestor layout failed while rendering.</h1>");
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("reports an explicit body kind for buffered route, pass-through, and bodyless results", async () => {
    const route = await renderRoute([{ path: "/", render: () => "route" }], "https://example.test/");
    const passThrough = await renderRoute(
      [{ path: "/", loader: () => json({ native: true }), render: () => "unused" }],
      "https://example.test/",
    );
    const bodyless = await renderRoute(
      [{ path: "/", render: () => "route" }],
      new Request("https://example.test/", { method: "HEAD" }),
    );
    if (!route.ok || !passThrough.ok || !bodyless.ok) throw new Error("Expected successful renders.");

    expect(route.value.bodyKind).toBe("route");
    expect(passThrough.value.bodyKind).toBe("pass-through");
    expect(bodyless.value.bodyKind).toBe("bodyless");
  });

  it("streams a nested child at the exact legacy outlet with buffered structural parity", async () => {
    const parentRender = vi.fn(({ outlet }: { outlet: string }) => `<main>${outlet}</main>`);
    const observedHeadOutlets: string[] = [];
    const routes: RouteDefinition[] = [
      {
        path: "/",
        render: parentRender,
        head: ({ outlet }) => {
          observedHeadOutlets.push(outlet);
          return { title: "Post" };
        },
        children: [
          {
            path: "post",
            render: () => `<article><h1>Post</h1><p>Done</p></article>`,
            stream: async function* () {
              yield `<article><h1>Post</h1>`;
              yield `<p>Done</p></article>`;
            },
          },
        ],
      },
    ];

    const buffered = await renderRoute(routes, "https://example.test/post");
    const streamed = await renderRouteStream(routes, "https://example.test/post");
    if (!buffered.ok || !streamed.ok) throw new Error("Expected route render success.");
    const iterator = streamed.value.chunks[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toEqual({ done: false, value: "<main>" });
    await expect(iterator.next()).resolves.toEqual({ done: false, value: "<article><h1>Post</h1>" });
    let joined = "<main><article><h1>Post</h1>";
    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      joined += next.value;
    }

    expect(joined).toBe(buffered.value.html);
    expect(parentRender).toHaveBeenCalledTimes(2);
    expect(observedHeadOutlets).toEqual([buffered.value.html.replace(/^<main>|<\/main>$/g, ""), ""]);
  });

  it("preserves every ancestor in a three-level progressive route", async () => {
    const routes: RouteDefinition[] = [
      {
        path: "/",
        render: ({ outlet }) => `<html><body>${outlet}</body></html>`,
        children: [
          {
            path: "docs",
            render: ({ outlet }) => `<main>${outlet}</main>`,
            children: [
              {
                path: ":id",
                render: ({ params }) => `<h1>${params.id}</h1>`,
                stream: async function* ({ params }) {
                  yield `<h1>${params.id}</h1>`;
                },
              },
            ],
          },
        ],
      },
    ];

    const result = await renderRouteStream(routes, "https://example.test/docs/api");
    if (!result.ok) throw new Error(result.error.message);

    expect(await collect(result.value.chunks)).toBe(`<html><body><main><h1>api</h1></main></body></html>`);
  });

  it.each([
    ["zero", () => "<main>fixed</main>"],
    ["many", ({ outlet }: { outlet: string }) => `<main>${outlet}${outlet}</main>`],
    ["transformed", ({ outlet }: { outlet: string }) => `<main>${outlet.toUpperCase()}</main>`],
  ])("rejects an ambiguous legacy %s outlet before pulling the child", async (_case, render) => {
    const tracked = trackedChunks("child");
    const routes: RouteDefinition[] = [
      {
        path: "/",
        render,
        children: [
          {
            path: "child",
            render: () => "buffered",
            stream: () => tracked.chunks,
          },
        ],
      },
    ];

    const result = await renderRouteStream(routes, "https://example.test/child");
    if (!result.ok) throw new Error(result.error.message);

    expect(result.value.status).toBe(500);
    expect(await collect(result.value.chunks)).toBe("<h1>Internal Server Error</h1>");
    expect(tracked.next).not.toHaveBeenCalled();
    expect(tracked.returnIterator).toHaveBeenCalledTimes(1);
  });

  it("supports explicit bounded child omission without pulling the child", async () => {
    const tracked = trackedChunks("child");
    const routes: RouteDefinition[] = [
      {
        path: "/",
        render: ({ outlet }) => `<main>${outlet}</main>`,
        streamLayout: () => ({ before: "<main>fixed", after: "</main>", outlet: "omit" }),
        children: [
          {
            path: "child",
            render: () => "buffered",
            stream: () => tracked.chunks,
          },
        ],
      },
    ];

    const result = await renderRouteStream(routes, "https://example.test/child");
    if (!result.ok) throw new Error(result.error.message);

    expect(await collect(result.value.chunks)).toBe("<main>fixed</main>");
    expect(tracked.next).not.toHaveBeenCalled();
    expect(tracked.returnIterator).toHaveBeenCalledTimes(1);
  });

  it.each(["before-first-pull", "after-prefix", "during-child"] as const)(
    "propagates cancellation exactly once at %s",
    async (phase) => {
      const tracked = trackedChunks("first", "second");
      const routes: RouteDefinition[] = [
        {
          path: "/",
          render: ({ outlet }) => `<main>${outlet}</main>`,
          children: [{ path: "child", render: () => "buffered", stream: () => tracked.chunks }],
        },
      ];
      const result = await renderRouteStream(routes, "https://example.test/child");
      if (!result.ok) throw new Error(result.error.message);
      const iterator = result.value.chunks[Symbol.asyncIterator]();

      if (phase !== "before-first-pull") {
        await expect(iterator.next()).resolves.toEqual({ done: false, value: "<main>" });
        expect(tracked.next).not.toHaveBeenCalled();
      }
      if (phase === "during-child") {
        await expect(iterator.next()).resolves.toEqual({ done: false, value: "first" });
        expect(tracked.next).toHaveBeenCalledTimes(1);
      }
      await iterator.return?.();

      expect(tracked.next).toHaveBeenCalledTimes(phase === "during-child" ? 1 : 0);
      expect(tracked.returnIterator).toHaveBeenCalledTimes(1);
    },
  );

  it("validates document segments, escapes htmlDocument attributes, composes buffered omit/once, and awaits close on error", async () => {
    const meta = { headHtml: "<title>T</title>", resourceHints: "<link>", stateScript: "<script></script>" };

    // htmlDocument escapes multiple &, ", < in lang and applies head/bodyBefore/bodyAfter options.
    const doc = htmlDocument({
      lang: 'a&b&"c"d<e<',
      head: "<meta>",
      bodyBefore: "<header>",
      bodyAfter: "<footer>",
    });
    expect(await composeBufferedDocument("<main>B</main>", meta, doc)).toBe(
      `<!doctype html><html lang="a&amp;b&amp;&quot;c&quot;d&lt;e&lt;"><head><meta><title>T</title><link></head><body><header><main>B</main><footer><script></script></body></html>`,
    );
    expect(await composeBufferedDocument("B", meta, htmlDocument())).toBe(
      `<!doctype html><html><head><title>T</title><link></head><body>B<script></script></body></html>`,
    );
    expect(
      await composeBufferedDocument("IGNORED", meta, () => ({ before: "<a/>", after: "<b/>", outlet: "omit" })),
    ).toBe("<a/><b/>");

    // validateSegments rejects null and non-string before/after.
    for (const bad of [
      null,
      { before: 123, after: "", outlet: "once" },
      { before: "", after: 123, outlet: "once" },
    ]) {
      await expect(composeBufferedDocument("B", meta, () => bad as never)).rejects.toThrow(TypeError);
    }

    // composeStreamingDocument awaits closeAsyncIterable(body) before rejecting.
    let closed = false;
    let releaseClose!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const slowBody: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false, value: "x" }),
        return: async () => {
          await gate;
          closed = true;
          return { done: true, value: undefined };
        },
      }),
    };
    let rejected = false;
    const failing = composeStreamingDocument(slowBody, meta, () => {
      throw new Error("boom");
    }).catch(() => {
      rejected = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(rejected).toBe(false);
    expect(closed).toBe(false);
    releaseClose();
    await failing;
    expect(rejected).toBe(true);
    expect(closed).toBe(true);
  });
});
