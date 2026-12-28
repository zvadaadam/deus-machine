// A window with just enough DOM for `webviewManager`: elements that keep their style, attributes
// and listeners, and move the focus with the events Electron 45 was seen to send for it
// (`.focus()` and a click in a <webview>, traced in a hidden window).

import { vi } from "vitest";

export interface FakeElement extends EventTarget {
  tag: string;
  style: Record<string, string>;
  attributes: Map<string, string>;
  isConnected: boolean;
  focus: ReturnType<typeof vi.fn>;
  blur: ReturnType<typeof vi.fn>;
}

export function stubWindow() {
  class Input extends EventTarget {
    selectionStart = 0;
    selectionEnd = 0;
    selectionDirection = "none";
    setSelectionRange(start: number, end: number, direction = "none") {
      this.selectionStart = start;
      this.selectionEnd = end;
      this.selectionDirection = direction;
    }
  }
  vi.stubGlobal("HTMLInputElement", Input);
  vi.stubGlobal("HTMLTextAreaElement", class {});
  const page = Object.assign(new EventTarget(), {
    innerWidth: 1440,
    HTMLIFrameElement: class {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  const webviews: FakeElement[] = [];

  /** Where a pressed key goes. `document.activeElement` can say otherwise. */
  let keys: unknown = null;
  /** True while Chromium moves the focus into a page: a `focus()` meanwhile moves no keys. */
  let moving = false;

  const isPage = (element: unknown) => (element as FakeElement | null)?.tag === "webview";
  const tell = (type: string, target: unknown = page) =>
    page.dispatchEvent(Object.defineProperty(new Event(type), "target", { value: target }));

  function focus(element: FakeElement): void {
    if (document.activeElement === element) return;
    document.activeElement = element;
    // From one page straight to another the keys stay behind.
    if (!moving && !(isPage(element) && isPage(keys))) keys = element;
    tell("focus", element);
    if (!isPage(element)) tell("focusin", element);
  }

  function blur(element: FakeElement): void {
    if (document.activeElement !== element) return;
    document.activeElement = document.body;
    keys = document.body;
    if (keys === element) keys = document.body;
    if (isPage(element)) return void tell("focus");
    tell("blur", element);
    tell("focusout", element);
  }

  /** An agent clicks in its page, which takes the focus. No `focusin` ever tells of it. */
  function clickIn(target: FakeElement): void {
    const before = document.activeElement as FakeElement;
    if (!isPage(before)) {
      blur(before);
      moving = true;
    }
    document.activeElement = target;
    keys = target;
    if (moving) tell("blur");
    moving = false;
    // Electron's own event, once the page's process has told the window's.
    setTimeout(() => {
      if (document.activeElement === target) tell("focus", target);
    });
  }

  function createElement(tag: string): FakeElement {
    const attributes = new Map<string, string>();
    const element = Object.assign(tag === "input" ? new Input() : new EventTarget(), {
      tag,
      style: {},
      dataset: {},
      attributes,
      isConnected: true,
      append() {},
      remove() {},
      getAttribute: (name: string) => attributes.get(name) ?? null,
      setAttribute: (name: string, value: string) => void attributes.set(name, value),
      removeAttribute: (name: string) => void attributes.delete(name),
      focus: vi.fn(() => focus(element)),
      blur: vi.fn(() => blur(element)),
    });
    if (tag === "webview") {
      const id = webviews.push(element);
      Object.assign(element, { getWebContentsId: () => id });
    }
    return element;
  }

  const document = Object.assign(new EventTarget(), {
    body: { append() {} } as unknown,
    head: { append() {} },
    getElementById: () => ({}),
    visibilityState: "visible",
    activeElement: null as unknown,
    createElement,
  });
  document.activeElement = document.body;
  keys = document.body;
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", document);
  return { page, document, webviews, createElement, clickIn, keysGoTo: () => keys };
}
