import { afterEach, describe, expect, it, vi } from "vitest";
import { createVirtualizedList, type VirtualizedList } from "../src/runtime/virtual-list";

describe("virtualized list runtime", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects invalid geometry before mounting a virtual list", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const options = {
      scroller,
      items: ["row"],
      viewportHeight: 20,
      renderItem: () => document.createElement("div"),
    };

    for (const itemHeight of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createVirtualizedList({ ...options, itemHeight })).toThrow("itemHeight");
    }
  });

  it("keeps the original DOM and listeners untouched for an invalid viewport", () => {
    document.body.innerHTML = `<div id="scroller"><p>original</p></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    let viewportHeight = Number.NaN;
    let renders = 0;

    expect(() =>
      createVirtualizedList({
        scroller,
        items: ["row"],
        itemHeight: 20,
        viewportHeight: () => viewportHeight,
        renderItem: () => {
          renders++;
          return document.createElement("div");
        },
      }),
    ).toThrow("viewportHeight");

    viewportHeight = 20;
    scroller.dispatchEvent(new Event("scroll"));

    expect(scroller.innerHTML).toBe(`<p>original</p>`);
    expect(renders).toBe(0);
  });

  it("cleans rows created before a later virtual row fails", () => {
    document.body.innerHTML = `<div id="scroller"><p>original</p></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const disposed: number[] = [];
    let renders = 0;

    expect(() =>
      createVirtualizedList({
        scroller,
        items: [0, 1],
        itemHeight: 20,
        viewportHeight: 100,
        renderItem: (item) => {
          renders++;
          if (item === 1) throw new Error("virtual row failed");
          return { element: document.createElement("div"), dispose: () => disposed.push(item) };
        },
      }),
    ).toThrow("virtual row failed");

    scroller.dispatchEvent(new Event("scroll"));

    expect(scroller.innerHTML).toBe(`<p>original</p>`);
    expect(disposed).toEqual([0]);
    expect(renders).toBe(2);
  });

  it("keeps keyed elements and refreshes their content on update", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const list = createVirtualizedList({
      scroller,
      items: [{ id: "a", label: "A" }],
      itemHeight: 24,
      viewportHeight: 48,
      getKey: (item) => item.id,
      renderItem: (item) => {
        const row = document.createElement("button");
        row.textContent = item.label;
        return row;
      },
      updateItem: (element, item) => {
        element.textContent = item.label;
      },
    });
    const before = scroller.querySelector("button");

    list.update([{ id: "a", label: "B" }]);

    expect(scroller.querySelector("button")).toBe(before);
    expect(before?.textContent).toBe("B");
    list.destroy();
  });

  it("rolls back items when rendering a virtual-list update fails", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    let fail = true;
    let attemptedItemOne = false;
    const list = createVirtualizedList({
      scroller,
      items: [0],
      itemHeight: 20,
      viewportHeight: 40,
      overscan: 0,
      renderItem: (item) => {
        if (item === 1) {
          attemptedItemOne = true;
          if (fail) throw new Error("virtual update failed");
        }
        const element = document.createElement("div");
        element.textContent = String(item);
        return element;
      },
    });

    expect(() => list.update([0, 1])).toThrow("virtual update failed");
    attemptedItemOne = false;
    list.scrollToIndex(1);

    expect(attemptedItemOne).toBe(false);
    expect(scroller.textContent).toBe("0");
    fail = false;
    list.update([0, 1]);
    expect(scroller.textContent).toBe("01");
    list.destroy();
  });

  it("disposes rows that leave the window and makes destroy idempotent", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const disposed: string[] = [];
    const list = createVirtualizedList({
      scroller,
      items: [{ id: "a" }, { id: "b" }],
      itemHeight: 20,
      viewportHeight: 20,
      overscan: 0,
      getKey: (item) => item.id,
      renderItem: (item) => ({
        element: document.createElement("div"),
        dispose: () => disposed.push(item.id),
      }),
    });

    list.update([{ id: "b" }]);
    list.destroy();
    list.destroy();
    list.update([{ id: "c" }]);

    expect(disposed).toEqual(["a", "b"]);
    expect(scroller.childElementCount).toBe(0);
  });

  it("does not dispose an exiting row twice when its disposer destroys the list", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const disposed: string[] = [];
    let list: VirtualizedList<{ id: string }> | undefined;
    list = createVirtualizedList({
      scroller,
      items: [{ id: "a" }],
      itemHeight: 20,
      viewportHeight: 20,
      overscan: 0,
      getKey: (item) => item.id,
      renderItem: (item) => ({
        element: document.createElement("div"),
        dispose: () => {
          disposed.push(item.id);
          list?.destroy();
        },
      }),
    });

    list.update([]);

    expect(disposed).toEqual(["a"]);
    expect(scroller.childElementCount).toBe(0);
  });

  it("keeps the committed item generation after an exiting-row cleanup error", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const list = createVirtualizedList({
      scroller,
      items: [{ id: 0 }],
      itemHeight: 20,
      viewportHeight: 20,
      overscan: 0,
      getKey: (item) => item.id,
      renderItem: (item) => ({
        element: Object.assign(document.createElement("div"), { textContent: String(item.id) }),
        dispose: () => {
          if (item.id === 0) throw new Error("row cleanup failed");
        },
      }),
    });

    expect(() => list.update([{ id: 1 }, { id: 2 }])).toThrow("row cleanup failed");
    expect(scroller.textContent).toBe("1");

    list.scrollToIndex(1);

    expect(scroller.textContent).toBe("2");
    list.destroy();
  });

  it("renders only added keys and removes missing keys on update", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    let renders = 0;
    const list = createVirtualizedList({
      scroller,
      items: [{ id: "a" }, { id: "b" }],
      itemHeight: 20,
      viewportHeight: 100,
      getKey: (item) => item.id,
      renderItem: (item) => {
        renders++;
        const row = document.createElement("div");
        row.textContent = item.id;
        return row;
      },
    });
    const retained = scroller.querySelector(`[data-tachyon-virtual-item="b"]`);

    list.update([{ id: "b" }, { id: "c" }]);

    expect(renders).toBe(3);
    expect(scroller.querySelector(`[data-tachyon-virtual-item="a"]`)).toBeNull();
    expect(scroller.querySelector(`[data-tachyon-virtual-item="b"]`)).toBe(retained);
    expect(scroller.textContent).toBe("bc");
    list.destroy();
  });

  it("preserves focused input state for unchanged keys", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const list = createVirtualizedList({
      scroller,
      items: [{ id: "a" }],
      itemHeight: 20,
      viewportHeight: 100,
      getKey: (item) => item.id,
      renderItem: () => document.createElement("input"),
    });
    const input = scroller.querySelector("input");
    if (!(input instanceof HTMLInputElement)) throw new Error("Missing input.");
    input.value = "draft";
    input.focus();

    list.update([{ id: "a" }]);

    expect(scroller.querySelector("input")).toBe(input);
    expect(input.value).toBe("draft");
    expect(document.activeElement).toBe(input);
    list.destroy();
  });

  it("rejects duplicate keys before replacing the current window", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const list = createVirtualizedList({
      scroller,
      items: [{ id: "a" }],
      itemHeight: 20,
      viewportHeight: 100,
      getKey: (item) => item.id,
      renderItem: (item) => {
        const row = document.createElement("div");
        row.textContent = item.id;
        return row;
      },
    });

    expect(() => list.update([{ id: "a" }, { id: "a" }])).toThrow("Duplicate virtual list key: a");
    expect(scroller.textContent).toBe("a");
    list.destroy();
  });

  it("renders only the visible item window and preserves total scroll space", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) {
      throw new Error("Missing scroller.");
    }
    const list = createVirtualizedList({
      scroller,
      items: Array.from({ length: 1000 }, (_, index) => `Row ${index}`),
      itemHeight: 20,
      viewportHeight: 100,
      overscan: 1,
      renderItem: (item, index) => {
        const row = document.createElement("div");
        row.textContent = `${index}:${item}`;
        return row;
      },
    });

    expect(scroller.querySelectorAll("[data-tachyon-virtual-item]").length).toBe(7);
    expect(scroller.textContent).toContain("0:Row 0");
    expect(scroller.textContent).toContain("6:Row 6");
    expect(scroller.firstElementChild?.getAttribute("style")).toContain("height: 20000px");

    list.scrollToIndex(50);

    expect(scroller.textContent).toContain("49:Row 49");
    expect(scroller.textContent).toContain("55:Row 55");
    expect(scroller.textContent).not.toContain("0:Row 0");
    list.destroy();
  });

  it("rerenders the visible window when the scroller is resized", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) {
      throw new Error("Missing scroller.");
    }
    let resize: ResizeObserverCallback | undefined;
    class ResizeObserverStub {
      constructor(callback: ResizeObserverCallback) {
        resize = callback;
      }
      observe = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    let viewportHeight = 100;
    const list = createVirtualizedList({
      scroller,
      items: Array.from({ length: 100 }, (_, index) => `Row ${index}`),
      itemHeight: 20,
      viewportHeight: () => viewportHeight,
      overscan: 1,
      renderItem: (item, index) => {
        const row = document.createElement("div");
        row.textContent = `${index}:${item}`;
        return row;
      },
    });

    expect(scroller.querySelectorAll("[data-tachyon-virtual-item]").length).toBe(7);
    viewportHeight = 200;
    resize?.([], {} as ResizeObserver);

    expect(scroller.querySelectorAll("[data-tachyon-virtual-item]").length).toBe(12);
    expect(scroller.textContent).toContain("11:Row 11");
    list.destroy();
  });

  it("reuses unchanged item nodes while scrolling", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) {
      throw new Error("Missing scroller.");
    }
    const list = createVirtualizedList({
      scroller,
      items: Array.from({ length: 100 }, (_, index) => ({ id: index, label: `Row ${index}` })),
      itemHeight: 20,
      viewportHeight: 100,
      overscan: 1,
      getKey: (item) => item.id,
      renderItem: (item, index) => {
        const row = document.createElement("div");
        row.textContent = `${index}:${item.label}`;
        return row;
      },
    });
    const before = scroller.querySelector(`[data-tachyon-virtual-item="3"]`);
    if (!(before instanceof HTMLElement)) {
      throw new Error("Missing initial row.");
    }

    list.scrollToIndex(3);

    expect(scroller.querySelector(`[data-tachyon-virtual-item="3"]`)).toBe(before);
    list.destroy();
  });

  it("scrolls to a key and preserves the visible keyed row when items are prepended", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const original = Array.from({ length: 8 }, (_, index) => ({ id: `row-${index}` }));
    const list = createVirtualizedList({
      scroller,
      items: original,
      itemHeight: 20,
      viewportHeight: 40,
      overscan: 0,
      getKey: (item) => item.id,
      renderItem: (item) => {
        const row = document.createElement("input");
        row.value = item.id;
        return row;
      },
    });

    expect(list.scrollToKey("row-3")).toBe(true);
    expect(scroller.scrollTop).toBe(60);
    const focused = scroller.querySelector(`[data-tachyon-virtual-item="row-3"]`);
    if (!(focused instanceof HTMLInputElement)) throw new Error("Missing row.");
    focused.focus();
    focused.value = "draft";
    scroller.scrollTop = 65;
    list.update([{ id: "new-a" }, { id: "new-b" }, ...original], { preserveScrollAnchor: true });

    expect(scroller.scrollTop).toBe(105);
    expect(scroller.querySelector(`[data-tachyon-virtual-item="row-3"]`)).toBe(focused);
    expect(focused.value).toBe("draft");
    expect(document.activeElement).toBe(focused);
    expect(list.scrollToKey("missing")).toBe(false);
    expect(scroller.scrollTop).toBe(105);
    list.destroy();
  });

  it("requires keys for anchored updates and key scrolling", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const list = createVirtualizedList({
      scroller,
      items: ["a", "b"],
      itemHeight: 20,
      viewportHeight: 20,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: item }),
    });

    expect(() => list.scrollToKey("b")).toThrow("getKey");
    expect(() => list.update(["new", "a", "b"], { preserveScrollAnchor: true })).toThrow("getKey");
    expect(scroller.textContent).toBe("ab");
    list.destroy();
  });

  it("restores scroll position when an anchored update fails before commit", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    let fail = false;
    const original = Array.from({ length: 8 }, (_, index) => ({ id: index }));
    const list = createVirtualizedList({
      scroller,
      items: original,
      itemHeight: 20,
      viewportHeight: 40,
      overscan: 0,
      getKey: (item) => item.id,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: String(item.id) }),
      updateItem: () => {
        if (fail) throw new Error("row update failed");
      },
    });
    list.scrollToIndex(3);
    scroller.scrollTop = 65;
    fail = true;

    expect(() => list.update([{ id: -1 }, ...original], { preserveScrollAnchor: true })).toThrow("row update failed");
    expect(scroller.scrollTop).toBe(65);
    expect(scroller.firstElementChild?.getAttribute("style")).toContain("height: 160px");
    fail = false;
    expect(list.scrollToKey(3)).toBe(true);
    expect(scroller.scrollTop).toBe(60);
    list.destroy();
  });

  it("keeps the numeric offset when the visible anchor key is removed", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const list = createVirtualizedList({
      scroller,
      items: [0, 1, 2, 3, 4, 5],
      itemHeight: 20,
      viewportHeight: 40,
      overscan: 0,
      getKey: (item) => item,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: String(item) }),
    });
    list.scrollToIndex(2);
    scroller.scrollTop = 45;

    list.update([0, 1, 3, 4, 5], { preserveScrollAnchor: true });

    expect(scroller.scrollTop).toBe(45);
    expect(list.scrollToKey(2)).toBe(false);
    list.destroy();
  });

  it.each([false, true])(
    "renders the clamped end window after shrinking, preserveScrollAnchor=%s",
    (preserveScrollAnchor) => {
      document.body.innerHTML = `<div id="scroller"></div>`;
      const scroller = document.querySelector("#scroller");
      if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
      let requestedTop = 0;
      const clampedTop = () => {
        const height = Number.parseFloat((scroller.firstElementChild as HTMLElement | null)?.style.height ?? "0");
        return Math.max(0, Math.min(requestedTop, height - 40));
      };
      Object.defineProperty(scroller, "scrollTop", {
        configurable: true,
        get: clampedTop,
        set: (value: number) => {
          requestedTop = value;
        },
      });
      const items = Array.from({ length: 10 }, (_, index) => index);
      const list = createVirtualizedList({
        scroller,
        items,
        itemHeight: 20,
        viewportHeight: 40,
        overscan: 0,
        getKey: (item) => item,
        renderItem: (item) => Object.assign(document.createElement("div"), { textContent: String(item) }),
      });
      list.scrollToIndex(8);
      expect(scroller.textContent).toBe("89");

      list.update(items.slice(0, 8), { preserveScrollAnchor });

      expect(scroller.scrollTop).toBe(120);
      expect(scroller.textContent).toBe("67");
      list.destroy();
    },
  );

  it("clamps the logical scroll position even when the DOM host does not clamp it", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const items = Array.from({ length: 10 }, (_, index) => index);
    const list = createVirtualizedList({
      scroller,
      items,
      itemHeight: 20,
      viewportHeight: 40,
      overscan: 0,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: String(item) }),
    });
    list.scrollToIndex(8);

    list.update(items.slice(0, 8));

    expect(scroller.scrollTop).toBe(120);
    expect(scroller.textContent).toBe("67");
    list.destroy();
  });

  it("grows the spacer before scrolling to a prepended anchor near the bottom", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    let top = 0;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        const height = Number.parseFloat((scroller.firstElementChild as HTMLElement | null)?.style.height ?? "0");
        top = Math.max(0, Math.min(value, height - 40));
      },
    });
    const items = Array.from({ length: 8 }, (_, index) => ({ id: index }));
    const list = createVirtualizedList({
      scroller,
      items,
      itemHeight: 20,
      viewportHeight: 40,
      overscan: 0,
      getKey: (item) => item.id,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: String(item.id) }),
    });
    list.scrollToKey(6);
    expect(scroller.scrollTop).toBe(120);

    list.update([{ id: -2 }, { id: -1 }, ...items], { preserveScrollAnchor: true });

    expect(scroller.scrollTop).toBe(160);
    list.destroy();
  });

  it("anchors the current key through reordering, not the old numeric index", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const items = Array.from({ length: 8 }, (_, index) => ({ id: index }));
    const list = createVirtualizedList({
      scroller,
      items,
      itemHeight: 20,
      viewportHeight: 40,
      overscan: 0,
      getKey: (item) => item.id,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: String(item.id) }),
    });
    list.scrollToKey(3);
    scroller.scrollTop = 65;
    const retained = scroller.querySelector(`[data-tachyon-virtual-item="3"]`);

    list.update([items[3]!, items[0]!, items[1]!, items[2]!, ...items.slice(4)], {
      preserveScrollAnchor: true,
    });

    expect(scroller.scrollTop).toBe(5);
    expect(scroller.querySelector(`[data-tachyon-virtual-item="3"]`)).toBe(retained);
    list.destroy();
    expect(list.scrollToKey(3)).toBe(false);
    expect(() => list.update([{ id: 1 }, { id: 1 }], { preserveScrollAnchor: true })).not.toThrow();
  });

  it("coalesces scroll rendering with requestAnimationFrame", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) {
      throw new Error("Missing scroller.");
    }
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    let renderCount = 0;
    const list = createVirtualizedList({
      scroller,
      items: Array.from({ length: 100 }, (_, index) => `Row ${index}`),
      itemHeight: 20,
      viewportHeight: 100,
      overscan: 1,
      renderItem: (item, index) => {
        renderCount++;
        const row = document.createElement("div");
        row.textContent = `${index}:${item}`;
        return row;
      },
    });
    const initialRenderCount = renderCount;

    scroller.scrollTop = 40;
    scroller.dispatchEvent(new Event("scroll"));
    scroller.scrollTop = 60;
    scroller.dispatchEvent(new Event("scroll"));

    expect(frames).toHaveLength(1);
    expect(renderCount).toBe(initialRenderCount);
    frames.shift()?.(0);
    expect(scroller.textContent).toContain("2:Row 2");
    list.destroy();
  });

  it("skips DOM replacement when the virtual window range is unchanged", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) {
      throw new Error("Missing scroller.");
    }
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const list = createVirtualizedList({
      scroller,
      items: Array.from({ length: 100 }, (_, index) => `Row ${index}`),
      itemHeight: 20,
      viewportHeight: 100,
      overscan: 1,
      renderItem: (item, index) => {
        const row = document.createElement("div");
        row.textContent = `${index}:${item}`;
        return row;
      },
    });
    const windowEl = scroller.firstElementChild?.firstElementChild;
    if (!(windowEl instanceof HTMLElement)) {
      throw new Error("Missing virtual window.");
    }
    const replaceChildren = vi.spyOn(windowEl, "replaceChildren");

    scroller.scrollTop = 1;
    scroller.dispatchEvent(new Event("scroll"));
    frames.shift()?.(0);

    expect(replaceChildren).not.toHaveBeenCalled();
    list.destroy();
  });

  it("rejects invalid renderItem return values, overscan, viewportHeight, and scrollToIndex inputs", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");

    expect(() =>
      createVirtualizedList({
        scroller,
        items: ["a"],
        itemHeight: 20,
        viewportHeight: 40,
        renderItem: () => null as unknown as Element,
      }),
    ).toThrow("Virtual list renderItem must return an Element or a view handle.");

    expect(() =>
      createVirtualizedList({
        scroller,
        items: ["a"],
        itemHeight: 20,
        viewportHeight: 40,
        renderItem: () => ({ element: "not-an-element" }) as unknown as Element,
      }),
    ).toThrow("Virtual list renderItem must return an Element or a view handle.");

    for (const overscan of [-1, 1.5]) {
      expect(() =>
        createVirtualizedList({
          scroller,
          items: ["a"],
          itemHeight: 20,
          viewportHeight: 40,
          overscan,
          renderItem: () => document.createElement("div"),
        }),
      ).toThrow("overscan");
    }

    expect(() =>
      createVirtualizedList({
        scroller,
        items: ["a"],
        itemHeight: 20,
        viewportHeight: -1,
        renderItem: () => document.createElement("div"),
      }),
    ).toThrow("viewportHeight");

    const minHeightList = createVirtualizedList({
      scroller,
      items: ["a", "b"],
      itemHeight: 1,
      viewportHeight: 0,
      overscan: 0,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: item }),
    });
    expect(scroller.querySelectorAll("[data-tachyon-virtual-item]").length).toBe(0);
    expect(() => minHeightList.scrollToIndex(1.5)).toThrow("finite integer");
    minHeightList.destroy();
  });

  it("falls back to scroller.clientHeight only when viewportHeight is omitted and reuses measured viewport height", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 40 });

    const fallbackList = createVirtualizedList({
      scroller,
      items: ["0", "1", "2", "3"],
      itemHeight: 20,
      overscan: 0,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: item }),
    });
    expect(scroller.textContent).toBe("01");
    fallbackList.destroy();

    const zeroList = createVirtualizedList({
      scroller,
      items: ["0", "1"],
      itemHeight: 20,
      viewportHeight: 0,
      overscan: 0,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: item }),
    });
    expect(scroller.querySelectorAll("[data-tachyon-virtual-item]").length).toBe(0);
    zeroList.destroy();

    let measurements = 0;
    const measuredList = createVirtualizedList({
      scroller,
      items: ["0", "1"],
      itemHeight: 20,
      viewportHeight: () => {
        measurements++;
        return 0;
      },
      overscan: 0,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: item }),
    });
    expect(measurements).toBe(1);
    measuredList.update(["0", "1", "2"]);
    expect(measurements).toBe(2);
    measuredList.destroy();
  });

  it("snapshots the caller items array so external mutations do not alter rendered items", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const source = ["a", "b", "c", "d"];
    const list = createVirtualizedList({
      scroller,
      items: source,
      itemHeight: 20,
      viewportHeight: 40,
      overscan: 0,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: item }),
    });

    source[2] = "mutated";
    list.scrollToIndex(2);

    expect(scroller.textContent).toBe("cd");
    list.destroy();
  });

  it("uses ceil for fractional viewport counts, floor for scroll offsets, and sets aria-posinset and translateY", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const list = createVirtualizedList({
      scroller,
      items: ["a", "b", "c", "d", "e", "f"],
      itemHeight: 20,
      viewportHeight: 25,
      overscan: 0,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: item }),
    });

    // 25 / 20 = 1.25 -> ceil = 2 visible items (floor/round would give 1).
    const initialRows = Array.from(scroller.querySelectorAll("[data-tachyon-virtual-item]"));
    expect(initialRows.map((row) => row.textContent)).toEqual(["a", "b"]);
    expect(initialRows.map((row) => row.getAttribute("aria-posinset"))).toEqual(["1", "2"]);
    expect(initialRows.map((row) => row.getAttribute("aria-setsize"))).toEqual(["6", "6"]);

    // 55 / 20 = 2.75 -> floor = 2 (round would give 3); translateY = 2 * 20 = 40px.
    scroller.scrollTop = 55;
    list.update(["a", "b", "c", "d", "e", "f"]);
    const windowEl = scroller.firstElementChild?.firstElementChild as HTMLElement | null;
    const scrolledRows = Array.from(scroller.querySelectorAll("[data-tachyon-virtual-item]"));
    expect(scrolledRows.map((row) => row.textContent)).toEqual(["c", "d"]);
    expect(scrolledRows.map((row) => row.getAttribute("aria-posinset"))).toEqual(["3", "4"]);
    expect(windowEl?.style.transform).toBe("translateY(40px)");
    list.destroy();
  });

  it("skips updateItem on unchanged scroll ranges but runs it on forced scrollToIndex", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    vi.stubGlobal("requestAnimationFrame", undefined);
    const updateItem = vi.fn();
    const list = createVirtualizedList({
      scroller,
      items: ["a", "b", "c", "d"],
      itemHeight: 20,
      viewportHeight: 40,
      overscan: 0,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: item }),
      updateItem,
    });

    // Without requestAnimationFrame, scroll renders synchronously; same range skips updateItem.
    scroller.scrollTop = 5;
    scroller.dispatchEvent(new Event("scroll"));
    expect(updateItem).not.toHaveBeenCalled();

    // Synchronous scroll to a new range renders immediately without rAF.
    scroller.scrollTop = 40;
    scroller.dispatchEvent(new Event("scroll"));
    expect(scroller.textContent).toBe("cd");

    // scrollToIndex forces a render even when the range is unchanged.
    list.scrollToIndex(2);
    expect(updateItem).toHaveBeenCalledTimes(2);
    list.destroy();
  });

  it("anchors using floor of fractional scrollTop and clamps anchor index beyond the end", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    const items = Array.from({ length: 6 }, (_, index) => ({ id: `k${index}` }));
    const list = createVirtualizedList({
      scroller,
      items,
      itemHeight: 20,
      viewportHeight: 40,
      overscan: 0,
      getKey: (item) => item.id,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: item.id }),
    });

    // 35 / 20 = 1.75 -> floor = 1 (k1), offset within row = 15.
    // Move k1 to index 4 while k2 stays at index 2 so floor (k1 -> 95) differs from round (k2 -> 55).
    scroller.scrollTop = 35;
    list.update([items[0]!, items[3]!, items[2]!, items[4]!, items[1]!, items[5]!], {
      preserveScrollAnchor: true,
    });
    expect(scroller.scrollTop).toBe(80); // clamped from 95 to maxScroll (6 * 20 - 40 = 80), whereas round would give 55.

    // Beyond the last item: 125 / 20 = 6.25 -> clamped to items.length - 1 = 5 (k5), offset = 25.
    // Move k5 to index 0 so anchoring on k5 scrolls to 25 (whereas undefined anchor keeps 125 -> clamped 80).
    scroller.scrollTop = 125;
    list.update([items[5]!, items[0]!, items[3]!, items[2]!, items[4]!, items[1]!], {
      preserveScrollAnchor: true,
    });
    expect(scroller.scrollTop).toBe(25);
    list.destroy();
  });

  it("does not restore pre-update state when update fails after the list is destroyed", () => {
    document.body.innerHTML = `<div id="scroller"></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");
    let list: VirtualizedList<{ id: string }> | undefined;
    list = createVirtualizedList({
      scroller,
      items: [{ id: "a" }, { id: "b" }],
      itemHeight: 20,
      viewportHeight: 20,
      overscan: 0,
      getKey: (item) => item.id,
      renderItem: (item) => ({
        element: Object.assign(document.createElement("div"), { textContent: item.id }),
        dispose: () => {
          if (item.id === "a") {
            list?.destroy();
            throw new Error("dispose after destroy");
          }
        },
      }),
    });
    scroller.scrollTop = 20;

    expect(() => list?.update([{ id: "b" }])).toThrow("dispose after destroy");
    expect(scroller.scrollTop).toBe(0);
    expect(scroller.childElementCount).toBe(0);
  });

  it("cancels pending animation frames on destroy and init rollback only when scheduled and supported", () => {
    document.body.innerHTML = `<div id="scroller"><p>original</p></div>`;
    const scroller = document.querySelector("#scroller");
    if (!(scroller instanceof HTMLElement)) throw new Error("Missing scroller.");

    // 1. destroy without a pending frame does not call cancelAnimationFrame.
    const cancelSpy = vi.fn();
    vi.stubGlobal("requestAnimationFrame", () => 42);
    vi.stubGlobal("cancelAnimationFrame", cancelSpy);
    const idleList = createVirtualizedList({
      scroller,
      items: ["a", "b"],
      itemHeight: 20,
      viewportHeight: 20,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: item }),
    });
    idleList.destroy();
    expect(cancelSpy).not.toHaveBeenCalled();

    // 2. destroy with a pending frame cancels that exact frame.
    const pendingList = createVirtualizedList({
      scroller,
      items: ["a", "b"],
      itemHeight: 20,
      viewportHeight: 20,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: item }),
    });
    scroller.dispatchEvent(new Event("scroll"));
    pendingList.destroy();
    expect(cancelSpy).toHaveBeenCalledWith(42);

    // 3. destroy with a pending frame and missing cancelAnimationFrame does not throw.
    vi.stubGlobal("cancelAnimationFrame", undefined);
    const noCancelList = createVirtualizedList({
      scroller,
      items: ["a", "b"],
      itemHeight: 20,
      viewportHeight: 20,
      renderItem: (item) => Object.assign(document.createElement("div"), { textContent: item }),
    });
    scroller.dispatchEvent(new Event("scroll"));
    expect(() => noCancelList.destroy()).not.toThrow();

    // 4. init rollback cancels a pending frame scheduled before ResizeObserver.observe fails.
    const rollbackCancel = vi.fn();
    vi.stubGlobal("cancelAnimationFrame", rollbackCancel);
    scroller.innerHTML = `<p>original</p>`;
    class FailingResizeObserver {
      observe(target: Element) {
        target.dispatchEvent(new Event("scroll"));
        throw new Error("observer failed");
      }
      disconnect = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", FailingResizeObserver);
    expect(() =>
      createVirtualizedList({
        scroller,
        items: ["a"],
        itemHeight: 20,
        viewportHeight: 20,
        renderItem: (item) => Object.assign(document.createElement("div"), { textContent: item }),
      }),
    ).toThrow("observer failed");
    expect(rollbackCancel).toHaveBeenCalledWith(42);
    expect(scroller.innerHTML).toBe(`<p>original</p>`);
  });
});
