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
    history: ["http://localhost:3000"],
    historyIndex: 0,
    loading: false,
    error: null,
    injected: false,
    injectionFailed: false,
    selectorActive: false,
    devtoolsOpen: false,
    consoleLogs: [],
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

    browserRuntimeActions.updateTab(tabId, "http://localhost:3000", { devtoolsOpen: true });
    expect(useBrowserRuntimeStore.getState().byTabId[tabId]?.devtoolsOpen).toBe(true);

    disposeBrowserTab(tabId);
    expect(webviewManager.get(dtId)).toBeNull();
    expect(useBrowserRuntimeStore.getState().byTabId[tabId]).toBeUndefined();
  });

  it("lazily injects inspect-mode.js only on activation and receives push ipc-message events without polling", async () => {
    const fakeWv = makeFakeElement("webview");
    const onUpdateTab = vi.fn();
    const onAddLog = vi.fn();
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
        onAddLog,
        onElementSelected,
      });
      return null;
    }

    act(() => {
      root.render(createElement(Harness, { tab: currentTab }));
    });

    // Normal page load must NEVER inject inspect-mode.js.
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

    // Activating inspect mode lazily injects + verifies + enables.
    await act(async () => {
      await bridgeApi!.setElementSelectorActive(true);
    });
    expect(fakeWv.executeJavaScript).toHaveBeenCalledTimes(3); // SETUP, VERIFY, ENABLE
    expect(onUpdateTab).toHaveBeenCalledWith(currentTab.id, {
      injected: true,
      injectionFailed: false,
    });
    expect(onUpdateTab).toHaveBeenCalledWith(currentTab.id, { selectorActive: true });

    // Once active, malformed element-event missing numeric rect is dropped safely.
    currentTab = makeTabState({ injected: true, selectorActive: true });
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

    // Escape / disable event pushed from guest turns selectorActive off.
    act(() => {
      fakeWv.emit("ipc-message", {
        channel: "inspect",
        args: [{ type: "selection-mode", data: { active: false } }],
      });
    });
    expect(onUpdateTab).toHaveBeenCalledWith(currentTab.id, { selectorActive: false });
  });

  it("reconciles stale loading state and background URL navigation when a retained guest reattaches", () => {
    const fakeWv = Object.assign(makeFakeElement("webview"), {
      getURL: () => "http://localhost:3000/after-handoff",
      getTitle: () => "After Handoff",
      isLoading: () => false,
    });
    const onUpdateTab = vi.fn();
    const onAddLog = vi.fn();
    const staleTab = makeTabState({
      url: "http://localhost:3000/before",
      currentUrl: "http://localhost:3000/before",
      history: ["http://localhost:3000/before"],
      historyIndex: 0,
      loading: true,
    });

    function NavHarness({ tab }: { tab: BrowserTabState }) {
      const tabRef = useRef(tab);
      tabRef.current = tab;
      useBrowserNavigation({
        tabId: tab.id,
        tabRef,
        getWebview: () => fakeWv as unknown as WebviewElement,
        onUpdateTab,
        onAddLog,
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
        history: ["http://localhost:3000/before", "http://localhost:3000/after-handoff"],
        historyIndex: 1,
      })
    );
  });
});
