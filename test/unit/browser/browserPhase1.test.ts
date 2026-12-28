import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWebview } from "@/features/browser/hooks/useWebview";
import { useBrowserInspectBridge } from "@/features/browser/hooks/useBrowserInspectBridge";
import { useBrowserNavigation } from "@/features/browser/hooks/useBrowserNavigation";
import {
  browserRuntimeActions,
  useBrowserRuntimeStore,
} from "@/features/browser/store/browserRuntimeStore";
import { devtoolsWebviewId, disposeBrowserTab } from "@/features/browser/browserTabLifecycle";
import { webviewManager, type WebviewElement } from "@/features/browser/webview-manager";
import type { BrowserTabState, ElementSelectedEvent } from "@/features/browser/types";

function makeFakeElement(tag: string) {
  const listeners = new Map<string, Set<EventListener>>();
  const attrs: Record<string, string> = {};
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
    children: [] as unknown[],
    append: vi.fn(),
    appendChild(child: unknown) {
      this.children.push(child);
      return child;
    },
    insertBefore(child: unknown) {
      this.children.push(child);
      return child;
    },
    removeChild(child: unknown) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      return child;
    },
    remove: vi.fn(),
    setAttribute: vi.fn((k: string, v: string) => {
      attrs[k] = v;
    }),
    removeAttribute: vi.fn(),
    addEventListener: vi.fn((type: string, cb: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    }),
    removeEventListener: vi.fn((type: string, cb: EventListener) => {
      listeners.get(type)?.delete(cb);
    }),
    emit(type: string, event: unknown) {
      for (const cb of listeners.get(type) ?? []) cb(event as Event);
    },
    executeJavaScript: vi.fn(async (code: string) => {
      if (code.includes("hasControls")) {
        return JSON.stringify({ deusInspect: true, hasControls: true });
      }
      return undefined;
    }),
  };
  return el;
}

function makeTabState(overrides: Partial<BrowserTabState> = {}): BrowserTabState {
  return {
    id: "tab-inspect-1",
    title: "App",
    url: "http://localhost:3000",
    currentUrl: "http://localhost:3000",
    canGoBack: false,
    canGoForward: false,
    loading: false,
    error: null,
    inspectScriptLoaded: false,
    inspectScriptFailed: false,
    selectorActive: false,
    devtoolsOpen: false,
    isMobileView: false,
    ...overrides,
  };
}

describe("Phase 1 browser decoupling & lazy lifecycles", () => {
  let root: Root;

  beforeEach(() => {
    webviewManager.disposeAll();
    browserRuntimeActions.resetAll();

    const doc = Object.assign(new EventTarget(), {
      nodeType: 9,
      body: { append: vi.fn() },
      head: { append: vi.fn() },
      getElementById: () => ({}),
      visibilityState: "visible",
      createElement: (tag: string) => makeFakeElement(tag),
      createTextNode: (text: string) => ({ nodeType: 3, textContent: text }),
      createComment: (text: string) => ({ nodeType: 8, textContent: text }),
    });
    const container = Object.assign(makeFakeElement("div"), { ownerDocument: doc });
    vi.stubGlobal("document", doc);
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, document: doc })
    );
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(container as unknown as Element);
  });

  afterEach(() => {
    act(() => root.unmount());
    webviewManager.disposeAll();
    browserRuntimeActions.resetAll();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("defers DevTools <webview> creation until enabled flips true, then cleans up on disposeBrowserTab", () => {
    const tabId = "tab-lazy-dt";
    const dtId = devtoolsWebviewId(tabId);
    const getOrCreateSpy = vi.spyOn(webviewManager, "getOrCreate");

    function Harness({ devtoolsOpen }: { devtoolsOpen: boolean }) {
      useWebview({
        id: dtId,
        initialUrl: "about:blank",
        bounds: devtoolsOpen ? { x: 0, y: 300, width: 600, height: 240 } : null,
        isVisible: devtoolsOpen,
        enabled: devtoolsOpen,
      });
      return null;
    }

    act(() => {
      root.render(createElement(Harness, { devtoolsOpen: false }));
    });
    expect(getOrCreateSpy).not.toHaveBeenCalled();
    expect(webviewManager.get(dtId)).toBeNull();

    act(() => {
      root.render(createElement(Harness, { devtoolsOpen: true }));
    });
    expect(getOrCreateSpy).toHaveBeenCalledTimes(1);
    expect(webviewManager.get(dtId)).not.toBeNull();

    browserRuntimeActions.updateTab(tabId, { devtoolsOpen: true });
    expect(useBrowserRuntimeStore.getState().byTabId[tabId]?.devtoolsOpen).toBe(true);

    disposeBrowserTab(tabId);
    expect(webviewManager.get(dtId)).toBeNull();
    expect(useBrowserRuntimeStore.getState().byTabId[tabId]).toBeUndefined();
  });

  it("lazily loads inspect-mode.js only on activation and receives push ipc-message events without polling", async () => {
    const fakeWv = makeFakeElement("webview");
    const onUpdateTab = vi.fn();
    const onElementSelected = vi.fn();
    let bridgeApi: ReturnType<typeof useBrowserInspectBridge> | null = null;
    let currentTab = makeTabState();

    function Harness({ tab }: { tab: BrowserTabState }) {
      const tabRef = useRef(tab);
      tabRef.current = tab;
      bridgeApi = useBrowserInspectBridge({
        tabId: tab.id,
        tabRef,
        getWebview: () => fakeWv as unknown as WebviewElement,
        onUpdateTab,
        onElementSelected,
      });
      return null;
    }

    act(() => {
      root.render(createElement(Harness, { tab: currentTab }));
    });

    // Normal page load must NEVER load inspect-mode.js.
    act(() => {
      fakeWv.emit("did-stop-loading", {});
    });
    expect(fakeWv.executeJavaScript).not.toHaveBeenCalled();

    // Forged or stray inspect ipc-message while inspect mode is OFF must be ignored.
    const sampleEvent: ElementSelectedEvent = {
      type: "element-selected",
      ref: "deus-1",
      selectionKey: "deus-1@1",
      url: "http://localhost:3000",
      timestamp: 123,
      element: {
        tagName: "button",
        path: "button#cta",
        rect: { left: 10, top: 20, width: 100, height: 40 },
        styles: {},
      },
    };
    act(() => {
      fakeWv.emit("ipc-message", {
        channel: "inspect",
        args: [{ type: "element-event", data: sampleEvent }],
      });
    });
    expect(onElementSelected).not.toHaveBeenCalled();

    // Activating inspect mode lazily loads + verifies + enables.
    await act(async () => {
      await bridgeApi!.setElementSelectorActive(true);
    });
    expect(fakeWv.executeJavaScript).toHaveBeenCalledTimes(3); // SETUP, VERIFY, ENABLE
    expect(onUpdateTab).toHaveBeenCalledWith(currentTab.id, {
      inspectScriptLoaded: true,
      inspectScriptFailed: false,
    });
    expect(onUpdateTab).toHaveBeenCalledWith(currentTab.id, { selectorActive: true });

    // Once active, malformed element-event missing numeric rect is dropped safely.
    currentTab = makeTabState({ inspectScriptLoaded: true, selectorActive: true });
    act(() => {
      root.render(createElement(Harness, { tab: currentTab }));
    });
    act(() => {
      fakeWv.emit("ipc-message", {
        channel: "inspect",
        args: [
          {
            type: "element-event",
            data: {
              type: "element-selected",
              element: { tagName: "div", path: "div", styles: {} },
            },
          },
        ],
      });
    });
    expect(onElementSelected).not.toHaveBeenCalled();

    // Valid element-event with numeric rect delivers immediately without any polling timer.
    act(() => {
      fakeWv.emit("ipc-message", {
        channel: "inspect",
        args: [{ type: "element-event", data: sampleEvent }],
      });
    });
    expect(onElementSelected).toHaveBeenCalledWith(currentTab.id, sampleEvent);

    onUpdateTab.mockClear();
    fakeWv.emit("did-start-loading", {});
    fakeWv.emit("did-fail-load", { errorCode: -3, isMainFrame: true });
    fakeWv.emit("did-stop-loading", {});
    fakeWv.emit("did-navigate-in-page", { isMainFrame: true });
    expect(onUpdateTab).not.toHaveBeenCalled();

    // Escape / disable event pushed from guest turns selectorActive off.
    act(() => {
      fakeWv.emit("ipc-message", {
        channel: "inspect",
        args: [{ type: "selection-mode", data: { active: false } }],
      });
    });
    expect(onUpdateTab).toHaveBeenCalledWith(currentTab.id, { selectorActive: false });

    fakeWv.emit("did-navigate", { url: "http://localhost:3000/new" });
    expect(onUpdateTab).toHaveBeenLastCalledWith(currentTab.id, {
      selectorActive: false,
      inspectScriptLoaded: false,
      inspectScriptFailed: false,
    });
  });

  it.each(["did-navigate", "did-stop-loading", "reattach"])(
    "clears the previous site on a return to blank (%s)",
    (when) => {
      let url = "about:blank";
      const wv = Object.assign(makeFakeElement("webview"), {
        getURL: () => url,
        isLoading: () => false,
        canGoBack: () => true,
        canGoForward: () => false,
      });
      const tab = makeTabState({ url: "draft", currentUrl: "", title: "Browser" });
      function Page() {
        useBrowserNavigation({
          tabId: tab.id,
          tabRef: { current: tab },
          getWebview: () => wv as unknown as WebviewElement,
          onUpdateTab: (_, update) => Object.assign(tab, update),
        });
        return null;
      }
      act(() => root.render(createElement(Page)));
      act(() => {
        wv.emit("did-navigate", { url });
        wv.emit("did-stop-loading", {});
      });
      expect(tab).toMatchObject({ url: "draft", title: "Browser" });

      url = "https://example.com/";
      act(() => wv.emit("did-navigate", { url }));
      expect(tab.currentUrl).toBe(url);
      Object.assign(tab, {
        error: "Offline",
        canGoBack: false,
        canGoForward: true,
        agentShown: true,
      });
      url = "about:blank";
      if (when === "reattach") {
        act(() => root.render(null));
        act(() => root.render(createElement(Page)));
      } else {
        act(() => wv.emit(when, { url }));
      }
      expect(tab).toMatchObject({
        url: "",
        currentUrl: "",
        title: "New Tab",
        error: null,
        canGoBack: true,
        canGoForward: false,
        agentShown: false,
      });
      act(() => wv.emit("did-stop-loading", {}));
      expect(tab.currentUrl).toBe("");
    }
  );

  it("refreshes canGoBack / canGoForward from the page's own history on navigation and reattach", async () => {
    let back = true;
    let forward = false;
    const goBackSpy = vi.fn();
    const goForwardSpy = vi.fn();
    const fakeWv = Object.assign(makeFakeElement("webview"), {
      getURL: () => "http://localhost:3000/after-handoff",
      getTitle: () => "After Handoff",
      isLoading: () => false,
      canGoBack: () => back,
      canGoForward: () => forward,
      goBack: goBackSpy,
      goForward: goForwardSpy,
    });
    const onUpdateTab = vi.fn();
    let navApi: ReturnType<typeof useBrowserNavigation> | null = null;
    const staleTab = makeTabState({
      url: "http://localhost:3000/before",
      currentUrl: "http://localhost:3000/before",
      loading: true,
    });

    function NavHarness({ tab }: { tab: BrowserTabState }) {
      const tabRef = useRef(tab);
      tabRef.current = tab;
      navApi = useBrowserNavigation({
        tabId: tab.id,
        tabRef,
        getWebview: () => fakeWv as unknown as WebviewElement,
        onUpdateTab,
      });
      return null;
    }

    act(() => {
      root.render(createElement(NavHarness, { tab: staleTab }));
    });

    expect(onUpdateTab).toHaveBeenCalledWith(
      staleTab.id,
      expect.objectContaining({
        loading: false,
        url: "http://localhost:3000/after-handoff",
        currentUrl: "http://localhost:3000/after-handoff",
        title: "After Handoff",
        canGoBack: true,
      })
    );

    // Full navigation and in-page navigation both refresh canGoBack / canGoForward from the page.
    onUpdateTab.mockClear();
    back = false;
    forward = true;
    act(() => {
      fakeWv.emit("did-navigate", { url: "http://localhost:3000/page-2" });
    });
    expect(onUpdateTab).toHaveBeenCalledWith(
      staleTab.id,
      expect.objectContaining({
        url: "http://localhost:3000/page-2",
        canGoBack: false,
        canGoForward: true,
      })
    );

    onUpdateTab.mockClear();
    back = true;
    forward = false;
    act(() => {
      fakeWv.emit("did-navigate-in-page", {
        url: "http://localhost:3000/page-2#step1",
        isMainFrame: true,
      });
    });
    expect(onUpdateTab).toHaveBeenCalledWith(
      staleTab.id,
      expect.objectContaining({
        url: "http://localhost:3000/page-2#step1",
        canGoBack: true,
        canGoForward: false,
      })
    );

    // A step inside the document, and a reload, keep the title the page gave.
    expect(onUpdateTab.mock.calls.at(-1)?.[1]).not.toHaveProperty("title");
    onUpdateTab.mockClear();
    act(() => {
      fakeWv.emit("did-navigate", { url: staleTab.currentUrl });
    });
    expect(onUpdateTab.mock.calls.at(-1)?.[1]).toMatchObject({ url: staleTab.currentUrl });
    expect(onUpdateTab.mock.calls.at(-1)?.[1]).not.toHaveProperty("title");

    // goForward returns early when the page cannot go forward; goBack delegates to the page.
    onUpdateTab.mockClear();
    act(() => {
      navApi!.goForward();
    });
    expect(goForwardSpy).not.toHaveBeenCalled();
    expect(onUpdateTab).not.toHaveBeenCalled();

    await act(async () => {
      navApi!.goBack();
      await Promise.resolve();
    });
    expect(goBackSpy).toHaveBeenCalledOnce();
  });
});
