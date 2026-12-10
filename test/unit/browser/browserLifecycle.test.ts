import { act, createElement, forwardRef, StrictMode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserTabState } from "@/features/browser/types";
import type { Workspace } from "@/shared/types";

const state = vi.hoisted(() => ({
  disposedIds: new Set<string>(),
  mountedTabs: new Map<string, BrowserTabState>(),
  latestUpdateCallbacks: new Map<string, (id: string, updates: Partial<BrowserTabState>) => void>(),
  latestLogCallbacks: new Map<
    string,
    (id: string, level: "log" | "info" | "warn" | "error", msg: string) => void
  >(),
  autoUpdateOnMount: false,
}));

vi.mock("@/platform", () => ({
  native: { events: { on: () => () => {} } },
}));
vi.mock("@/platform/capabilities", () => ({
  capabilities: { nativeBrowser: true },
}));
vi.mock("@/features/browser/webview-manager", () => ({
  webviewManager: { webContentsIdOf: () => undefined },
}));
vi.mock("@/features/browser/hooks/useBrowserInspection", () => ({
  useBrowserInspection: () => ({
    pendingInspection: null,
    pendingInspectionBounds: null,
    handleElementSelected: vi.fn(),
    handleInspectPromptSubmit: vi.fn(),
    disableElementSelector: vi.fn(),
  }),
}));
vi.mock("@/features/browser/ui/BrowserToolbar", () => ({
  BrowserToolbar: () => null,
}));
vi.mock("@/features/browser/ui/FocusModeOverlay", () => ({
  FocusModeOverlay: () => null,
}));
vi.mock("@/features/browser/ui/InspectPromptOverlay", () => ({
  InspectPromptOverlay: () => null,
}));
vi.mock("@/components/ui/button", () => ({ Button: () => null }));
vi.mock("@/components/ui/input", () => ({ Input: () => null }));
vi.mock("lucide-react", () => ({ ExternalLink: () => null, RotateCw: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@/features/browser/ui/BrowserTab", () => ({
  disposeBrowserTab: (id: string) => {
    state.disposedIds.add(id);
  },
  BrowserTab: forwardRef(function MockBrowserTab(
    {
      tab,
      onUpdateTab,
      onAddLog,
    }: {
      tab: BrowserTabState;
      onUpdateTab: (id: string, updates: Partial<BrowserTabState>) => void;
      onAddLog: (id: string, level: "log" | "info" | "warn" | "error", msg: string) => void;
    },
    _ref
  ) {
    state.latestUpdateCallbacks.set(tab.id, onUpdateTab);
    state.latestLogCallbacks.set(tab.id, onAddLog);
    useEffect(() => {
      state.mountedTabs.set(tab.id, tab);
    }, [tab]);
    useEffect(() => {
      state.mountedTabs.set(tab.id, tab);
      if (state.autoUpdateOnMount) {
        onUpdateTab(tab.id, { loading: true, injected: true });
      }
      return () => {
        state.mountedTabs.delete(tab.id);
      };
    }, [tab.id]);
    return null;
  }),
}));

import { CloudPreviewPanel } from "@/features/browser/ui/CloudPreviewPanel";
import { BrowserHost } from "@/features/browser/ui/BrowserHost";
import {
  cloudPreviewActions,
  useCloudPreviewStore,
} from "@/features/browser/cloud/cloudPreviewStore";
import {
  useWorkspaceLayoutStore,
  workspaceLayoutActions,
} from "@/features/workspace/store/workspaceLayoutStore";

function makeWorkspace(id: string): Workspace {
  return {
    id,
    repository_id: "repo-1",
    slug: id,
    title: id,
    git_branch: "main",
    git_target_branch: "main",
    kind: "cloud",
    provider_workspace_id: "prov-1",
    organization_id: null,
    state: "ready",
    status: "in-progress",
    current_session_id: "sess-1",
    chats: [],
    session_status: "idle",
    latest_message_sent_at: null,
    updated_at: "2026-12-10T00:00:00Z",
    repo_name: "deus",
    root_path: "/tmp/repo",
    workspace_path: "/tmp/repo",
    setup_status: "completed",
    error_message: null,
  };
}

function makeMockElement(tag: string) {
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    style: {},
    children: [] as unknown[],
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
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
}

describe("Browser lifecycle regressions", () => {
  let root: Root;

  beforeEach(() => {
    state.disposedIds.clear();
    state.mountedTabs.clear();
    state.latestUpdateCallbacks.clear();
    state.latestLogCallbacks.clear();
    state.autoUpdateOnMount = false;
    useCloudPreviewStore.setState({ byWorkspace: {}, fromChat: {}, pending: null });
    useWorkspaceLayoutStore.setState({ layouts: {} });

    const doc = Object.assign(new EventTarget(), {
      nodeType: 9,
      createElement: (tag: string) => makeMockElement(tag),
      createTextNode: (text: string) => ({ nodeType: 3, textContent: text }),
      createComment: (text: string) => ({ nodeType: 8, textContent: text }),
    });
    const container = Object.assign(makeMockElement("div"), { ownerDocument: doc });
    vi.stubGlobal("document", doc);
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, document: doc })
    );
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(container as unknown as Element);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("CloudPreviewPanel under StrictMode mounts a live non-disposed tab, ignores stale updates, and consumes pending requests", () => {
    const ws = makeWorkspace("ws-preview-1");
    act(() => {
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(CloudPreviewPanel, {
            workspace: ws,
            template: "https://{{port}}-sandbox.e2b.app",
            visible: true,
          })
        )
      );
    });

    // StrictMode ran mount -> cleanup (disposing tab #1) -> remount (minting fresh tab #2).
    expect(state.mountedTabs.size).toBe(1);
    const [liveTabId, liveTab] = Array.from(state.mountedTabs.entries())[0]!;
    expect(state.disposedIds.has(liveTabId)).toBe(false);
    expect(liveTab.url).toBe("https://3000-sandbox.e2b.app");

    // A late callback from an already-disposed tab must NOT clobber the current live tab.
    const disposedId = Array.from(state.disposedIds)[0];
    expect(disposedId).toBeDefined();
    const updateCb = state.latestUpdateCallbacks.get(liveTabId)!;
    act(() => {
      updateCb(disposedId!, { loading: true, title: "Stale Tab" });
    });
    expect(state.mountedTabs.get(liveTabId)?.title).toBe("Preview");
    expect(state.mountedTabs.get(liveTabId)?.loading).toBe(false);

    // A pending chat preview request for this workspace must update port/URL cleanly.
    act(() => {
      cloudPreviewActions.show(ws.id, 5173, "/dashboard");
    });
    expect(useCloudPreviewStore.getState().pending).toBeNull();
    const [nextTabId, nextTab] = Array.from(state.mountedTabs.entries())[0]!;
    expect(nextTabId).not.toBe(liveTabId);
    expect(state.disposedIds.has(nextTabId)).toBe(false);
    expect(nextTab.url).toBe("https://5173-sandbox.e2b.app/dashboard");
  });

  it("BrowserHost preserves all sibling tabs' mount runtime state and ignores closed tabs' late updates/logs", () => {
    state.autoUpdateOnMount = true;
    const wsId = "ws-browser-multi";
    useWorkspaceLayoutStore.setState({
      layouts: {
        [wsId]: {
          ...workspaceLayoutActions.getLayout(wsId),
          workspaceTabs: [
            { id: "tab-1", kind: "browser", url: "http://localhost:3000", title: "App 1" },
            { id: "tab-2", kind: "browser", url: "http://localhost:4000", title: "App 2" },
          ],
          activeTabId: "tab-1",
        },
      },
    });

    act(() => {
      root.render(
        createElement(BrowserHost, {
          workspaceId: wsId,
          activeTabId: "tab-1",
          panelVisible: true,
        })
      );
    });

    // Both tab-1 and tab-2 mounted and wrote runtime state; tab-2's mount must NOT prune tab-1.
    expect(state.mountedTabs.get("tab-1")?.loading).toBe(true);
    expect(state.mountedTabs.get("tab-1")?.injected).toBe(true);
    expect(state.mountedTabs.get("tab-2")?.loading).toBe(true);
    expect(state.mountedTabs.get("tab-2")?.injected).toBe(true);

    // Capture callbacks before closing tab-1.
    const tab1Update = state.latestUpdateCallbacks.get("tab-1")!;
    const tab1Log = state.latestLogCallbacks.get("tab-1")!;

    // Close tab-1 from the store.
    act(() => {
      useWorkspaceLayoutStore.setState({
        layouts: {
          [wsId]: {
            ...workspaceLayoutActions.getLayout(wsId),
            workspaceTabs: [
              { id: "tab-2", kind: "browser", url: "http://localhost:4000", title: "App 2" },
            ],
            activeTabId: "tab-2",
          },
        },
      });
    });

    expect(state.mountedTabs.has("tab-1")).toBe(false);
    expect(state.mountedTabs.get("tab-2")?.loading).toBe(true);

    // Late callbacks from closed tab-1 must be ignored without reviving its runtime state.
    act(() => {
      tab1Update("tab-1", { devtoolsOpen: true, loading: false });
      tab1Log("tab-1", "info", "late log after close");
    });

    // Re-opening a tab with the same ID starts fresh with default runtime, proving tab-1 was pruned
    // and late updates/logs were dropped.
    state.autoUpdateOnMount = false;
    act(() => {
      useWorkspaceLayoutStore.setState({
        layouts: {
          [wsId]: {
            ...workspaceLayoutActions.getLayout(wsId),
            workspaceTabs: [
              { id: "tab-1", kind: "browser", url: "http://localhost:3000", title: "App 1" },
              { id: "tab-2", kind: "browser", url: "http://localhost:4000", title: "App 2" },
            ],
            activeTabId: "tab-1",
          },
        },
      });
    });

    expect(state.mountedTabs.get("tab-1")?.devtoolsOpen).toBe(false);
    expect(state.mountedTabs.get("tab-1")?.consoleLogs).toEqual([]);
  });
});
