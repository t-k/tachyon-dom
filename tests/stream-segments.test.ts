import { describe, expect, it } from "vitest";

import { closeAsyncIterable, composeSingleOutlet } from "../src/stream-segments";

const returnlessSource = (values: readonly string[]): { source: AsyncIterable<string>; nextCalls: () => number } => {
  let index = 0;
  let calls = 0;
  const iterator: AsyncIterableIterator<string> = {
    [Symbol.asyncIterator]: () => iterator,
    next: async () => {
      calls += 1;
      if (index < values.length) return { done: false, value: values[index++] as string };
      if (index === values.length) {
        index += 1;
        return { done: true, value: undefined };
      }
      throw new Error("source read after completion");
    },
  };
  return { source: { [Symbol.asyncIterator]: () => iterator }, nextCalls: () => calls };
};

const closeableSource = (): { source: AsyncIterable<string>; returnCalls: () => number } => {
  let calls = 0;
  const iterator: AsyncIterableIterator<string> = {
    [Symbol.asyncIterator]: () => iterator,
    next: async () => ({ done: true, value: undefined }),
    return: async () => {
      calls += 1;
      return { done: true, value: undefined };
    },
  };
  return { source: { [Symbol.asyncIterator]: () => iterator }, returnCalls: () => calls };
};

describe("single-outlet stream lifecycle", () => {
  it("closes a valid return-less source without throwing", async () => {
    const tracked = returnlessSource([]);
    await expect(closeAsyncIterable(tracked.source)).resolves.toBeUndefined();
  });

  it("emits each phase once and remains terminal", async () => {
    const tracked = returnlessSource(["source"]);
    const composed = await composeSingleOutlet(tracked.source, {
      before: "before",
      after: "after",
      outlet: "once",
    });
    const iterator = composed[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toEqual({ done: false, value: "before" });
    await expect(iterator.next()).resolves.toEqual({ done: false, value: "source" });
    await expect(iterator.next()).resolves.toEqual({ done: false, value: "after" });
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
    expect(tracked.nextCalls()).toBe(2);
  });

  it("returns an exact terminal result and closes the source at most once", async () => {
    const tracked = closeableSource();
    const composed = await composeSingleOutlet(tracked.source, { before: "", after: "", outlet: "once" });
    const iterator = composed[Symbol.asyncIterator]();

    await expect(iterator.return?.()).resolves.toEqual({ done: true, value: undefined });
    await expect(iterator.return?.()).resolves.toEqual({ done: true, value: undefined });
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
    expect(tracked.returnCalls()).toBe(1);
  });

  it("does not close the source again after natural completion", async () => {
    const tracked = closeableSource();
    const composed = await composeSingleOutlet(tracked.source, { before: "", after: "", outlet: "once" });
    const iterator = composed[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
    await expect(iterator.return?.()).resolves.toEqual({ done: true, value: undefined });
    expect(tracked.returnCalls()).toBe(0);
  });

  it("cancels a partially consumed return-less source without throwing", async () => {
    const tracked = returnlessSource(["source"]);
    const composed = await composeSingleOutlet(tracked.source, { before: "", after: "", outlet: "once" });
    const iterator = composed[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toEqual({ done: false, value: "source" });
    await expect(iterator.return?.()).resolves.toEqual({ done: true, value: undefined });
  });

  it("preserves async-generator request order when return follows a pending next", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const settled: string[] = [];

    async function* source(): AsyncIterable<string> {
      await gate;
      yield "late";
    }

    const composed = await composeSingleOutlet(source(), { before: "", after: "after", outlet: "once" });
    const iterator = composed[Symbol.asyncIterator]();
    const pendingNext = iterator.next().then((result) => {
      settled.push("next");
      return result;
    });
    const pendingReturn = iterator.return!().then((result) => {
      settled.push("return");
      return result;
    });

    release();

    await expect(pendingNext).resolves.toEqual({ done: false, value: "late" });
    await expect(pendingReturn).resolves.toEqual({ done: true, value: undefined });
    expect(settled).toEqual(["next", "return"]);
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("awaits async return in closeAsyncIterable, omits source when outlet=omit, and deduplicates concurrent returns", async () => {
    let closed = false;
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const delayedCloseSource: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return { done: false, value: "unused" };
          },
          async return() {
            await closeGate;
            closed = true;
            return { done: true, value: undefined };
          },
        };
      },
    };
    let closeResolved = false;
    const closing = closeAsyncIterable(delayedCloseSource).then(() => {
      closeResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(closeResolved).toBe(false);
    expect(closed).toBe(false);
    releaseClose();
    await closing;
    expect(closeResolved).toBe(true);
    expect(closed).toBe(true);

    const omittedSource = closeableSource();
    const omitted = await composeSingleOutlet(omittedSource.source, {
      before: "<head>",
      after: "</head>",
      outlet: "omit",
    });
    const out: string[] = [];
    for await (const chunk of omitted) out.push(chunk);
    expect(out).toEqual(["<head>", "</head>"]);
    expect(omittedSource.returnCalls()).toBe(1);

    // Concurrent return() calls while sourceIterator.return() is still pending invoke return() only once.
    let concurrentReturns = 0;
    let releaseConcurrent!: () => void;
    const concurrentGate = new Promise<void>((resolve) => {
      releaseConcurrent = resolve;
    });
    const slowReturnSource: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return { done: false, value: "chunk" };
          },
          async return() {
            concurrentReturns += 1;
            await concurrentGate;
            return { done: true, value: undefined };
          },
        };
      },
    };
    const composed = await composeSingleOutlet(slowReturnSource, { before: "", after: "", outlet: "once" });
    const iter = composed[Symbol.asyncIterator]();
    const r1 = iter.return!();
    const r2 = iter.return!();
    releaseConcurrent();
    await Promise.all([r1, r2]);
    expect(concurrentReturns).toBe(1);
  });
});
