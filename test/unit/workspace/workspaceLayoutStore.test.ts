import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveWorkspaceTabs,
  useWorkspaceLayoutStore,
  workspaceLayoutActions,
} from "@/features/workspace/store/workspaceLayoutStore";
import { createBrowserTabItem, DEFAULT_NEW_TAB_ID } from "@/features/workspace-tabs/types";
import { getWorkspaceTabTitle } from "@/features/workspace-tabs/registry";
import { placeTerminals } from "@/features/workspace-tabs/lib/tabOperations";

const storage = vi.hoisted(() => {
  const storage = {
    getItem: vi.fn<() => string | null>(() => null),
    setItem: vi.fn<(key: string, value: string) => void>(),
    removeItem: vi.fn<(key: string) => void>(),
  };
  vi.stubGlobal("window", { localStorage: storage });
  return storage;
});

/** The backend has a new terminal, and this window brings it to the front. */
function openTerminal(workspaceId: string, replaceTabId?: string) {
  const id = crypto.randomUUID();
  workspaceLayoutActions.showTerminalTab(workspaceId, id, { replaceTabId });
  return id;
}

describe("workspaceLayoutStore", () => {
  beforeEach(() => {
    workspaceLayoutActions.resetAll();
    vi.clearAllMocks();
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("defaults a fresh workspace to a single New Tab and hidden Changes sidebar", () => {
    const layout = workspaceLayoutActions.getLayout("ws-fresh");
    const resolved = resolveWorkspaceTabs(layout);

    expect(resolved.tabs).toHaveLength(1);
    expect(resolved.activeTabId).toBe(DEFAULT_NEW_TAB_ID);
    expect(resolved.activeTab).toEqual({ id: DEFAULT_NEW_TAB_ID, kind: "new-tab" });
    expect(layout.fileTreePinned).toBe(false);
  });

  it("migrates v14 layouts to hidden Changes sidebar without dropping workspace tabs", async () => {
    storage.setItem.mockClear();
    storage.getItem.mockReturnValueOnce(
      JSON.stringify({
        version: 14,
        state: {
          layouts: {
            a: {
              workspaceTabs: [{ id: "tab-1", kind: "changes" }],
              activeWorkspaceTabId: "tab-1",
              fileTreePinned: true,
            },
          },
        },
      })
    );
    await useWorkspaceLayoutStore.persist.rehydrate();
    const layout = workspaceLayoutActions.getLayout("a");
    expect(layout.fileTreePinned).toBe(false);
    expect(layout.workspaceTabs).toEqual([{ id: "tab-1", kind: "changes" }]);
  });

  it("tracks expanded diff files per workspace without persisting them across reloads", async () => {
    workspaceLayoutActions.toggleDiffFile("ws-a", "src/a.ts");
    workspaceLayoutActions.expandDiffFile("ws-a", "src/b.ts");
    workspaceLayoutActions.expandDiffFile("ws-a", "src/b.ts"); // idempotent
    expect(workspaceLayoutActions.getLayout("ws-a").expandedDiffFiles).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
    expect(workspaceLayoutActions.getLayout("ws-b").expandedDiffFiles).toEqual([]);

    const saved = storage.setItem.mock.lastCall![1];
    expect(JSON.parse(saved).state.layouts["ws-a"].expandedDiffFiles).toEqual([]);

    workspaceLayoutActions.toggleDiffFile("ws-a", "src/a.ts");
    expect(workspaceLayoutActions.getLayout("ws-a").expandedDiffFiles).toEqual(["src/b.ts"]);
    workspaceLayoutActions.setExpandedDiffFiles("ws-a", []);
    expect(workspaceLayoutActions.getLayout("ws-a").expandedDiffFiles).toEqual([]);
  });

  it("preserves diff comments and drafts per workspace/file across collapse without persisting them", () => {
    const comment = {
      id: "c1",
      lineNumber: 12,
      side: "additions" as const,
      text: "Check null handling",
      createdAt: "2026-11-28T00:00:00.000Z",
    };
    const draft = { lineNumber: 20, side: "deletions" as const, text: "Work in progress" };

    workspaceLayoutActions.expandDiffFile("ws-a", "src/a.ts");
    workspaceLayoutActions.addDiffComment("ws-a", "src/a.ts", comment);
    workspaceLayoutActions.setDiffCommentDraft("ws-a", "src/a.ts", draft);

    // Collapse all files — comments and active drafts stay intact
    workspaceLayoutActions.setExpandedDiffFiles("ws-a", []);
    expect(workspaceLayoutActions.getLayout("ws-a").diffComments["src/a.ts"]).toEqual([comment]);
    expect(workspaceLayoutActions.getLayout("ws-a").diffCommentDrafts["src/a.ts"]).toEqual(draft);
    expect(workspaceLayoutActions.getLayout("ws-b").diffComments).toEqual({});

    // Ephemeral: stripped from persisted localStorage payload
    const saved = JSON.parse(storage.setItem.mock.lastCall![1]);
    expect(saved.state.layouts["ws-a"].diffComments).toEqual({});
    expect(saved.state.layouts["ws-a"].diffCommentDrafts).toEqual({});

    // Removing comment and clearing draft cleans up keys
    workspaceLayoutActions.removeDiffComment("ws-a", "src/a.ts", "c1");
    workspaceLayoutActions.setDiffCommentDraft("ws-a", "src/a.ts", null);
    expect(workspaceLayoutActions.getLayout("ws-a").diffComments).toEqual({});
    expect(workspaceLayoutActions.getLayout("ws-a").diffCommentDrafts).toEqual({});

    // Object.prototype property names (e.g. root-level file named "constructor") use own-property lookups
    workspaceLayoutActions.removeDiffComment("ws-a", "constructor", "missing");
    workspaceLayoutActions.setDiffCommentDraft("ws-a", "constructor", null);
    workspaceLayoutActions.addDiffComment("ws-a", "constructor", comment);
    workspaceLayoutActions.setDiffCommentDraft("ws-a", "constructor", draft);
    expect(workspaceLayoutActions.getLayout("ws-a").diffComments["constructor"]).toEqual([comment]);
    expect(workspaceLayoutActions.getLayout("ws-a").diffCommentDrafts["constructor"]).toEqual(
      draft
    );
    workspaceLayoutActions.removeDiffComment("ws-a", "constructor", "c1");
    workspaceLayoutActions.setDiffCommentDraft("ws-a", "constructor", null);
    expect(
      Object.hasOwn(workspaceLayoutActions.getLayout("ws-a").diffComments, "constructor")
    ).toBe(false);
    expect(
      Object.hasOwn(workspaceLayoutActions.getLayout("ws-a").diffCommentDrafts, "constructor")
    ).toBe(false);
  });

  it("remembers the chosen device with its workspace across a reload", async () => {
    const deviceChoice = { key: "android:Pixel", started: true };
    workspaceLayoutActions.setLayout("first", { deviceChoice });
    const saved = storage.setItem.mock.lastCall![1];
    workspaceLayoutActions.resetAll();
    storage.getItem.mockReturnValueOnce(saved);
    await useWorkspaceLayoutStore.persist.rehydrate();
    expect(workspaceLayoutActions.getLayout("first").deviceChoice).toEqual(deviceChoice);
    expect(workspaceLayoutActions.getLayout("second").deviceChoice).toBeNull();
  });

  it("keeps an agent's tab apart: never saved, and never the person's to reuse", () => {
    const own = createBrowserTabItem("w", "", { ownerSessionId: "s1", unseen: true });
    workspaceLayoutActions.addBackgroundBrowserTab("w", own);
    // The first tab of an empty strip still opens behind what the person was looking at.
    expect(resolveWorkspaceTabs(workspaceLayoutActions.getLayout("w")).activeTab.kind).toBe(
      "new-tab"
    );
    const saved = JSON.parse(storage.setItem.mock.lastCall![1]);
    expect(JSON.stringify(saved)).not.toContain(own.id);

    workspaceLayoutActions.selectWorkspaceTab("w", own.id);
    expect(workspaceLayoutActions.openToolTab("w", "browser")).not.toBe(own.id);
    for (const singleton of [false, true]) {
      workspaceLayoutActions.selectWorkspaceTab("w", own.id);
      const shown = workspaceLayoutActions.showUrlInBrowserTab("w", "http://localhost:3000", {
        singleton,
      });
      expect(shown).not.toBe(own.id);
    }
  });

  it.each([12, 13])("resets v%i layouts before the next workspace write", async (version) => {
    workspaceLayoutActions.openFileTab("open", "before.md");
    storage.setItem.mockClear();
    storage.getItem.mockReturnValueOnce(
      JSON.stringify({
        version,
        state: {
          layouts: {
            a: {
              workspaceTabs: [{ id: "old-device", kind: "simulator" }, null],
              activeWorkspaceTabId: "gone",
            },
            b: { workspaceTabs: { broken: true } },
          },
        },
      })
    );
    await useWorkspaceLayoutStore.persist.rehydrate();
    expect(storage.setItem.mock.calls.map(([name, value]) => [name, JSON.parse(value)])).toEqual([
      ["workspace-layout-store", { state: { layouts: {} }, version: 15 }],
    ]);
    expect(useWorkspaceLayoutStore.getState().layouts).toEqual({});
    workspaceLayoutActions.openFileTab("a", "README.md");
    workspaceLayoutActions.openToolTab("a", "device");
    const saved = JSON.parse(storage.setItem.mock.lastCall![1]);
    expect(saved.version).toBe(15);
    expect(saved.state.layouts.a.workspaceTabs).toEqual([
      { id: expect.any(String), kind: "file", path: "README.md" },
      { id: expect.any(String), kind: "device" },
    ]);
  });

  it("opens a dedicated file tab when opening a file in files target and queues reveal state", () => {
    workspaceLayoutActions.openFileInContent("ws-123", "./src/demo.tsx", "files");

    const layout = useWorkspaceLayoutStore.getState().getLayout("ws-123");
    const { activeTab } = resolveWorkspaceTabs(layout);

    expect(activeTab.kind).toBe("file");
    if (activeTab.kind === "file") {
      expect(activeTab.path).toBe("src/demo.tsx");
    }
    expect(layout.selectedFilePath).toBe("src/demo.tsx");
    expect(layout.panelMode).toBe("split");
    expect(layout.pendingFileNavigation).toMatchObject({
      path: "src/demo.tsx",
      target: "files",
    });
    expect(layout.pendingFileNavigation?.requestId).toEqual(expect.any(String));
  });

  it("deduplicates file tabs for the same path and allows multiple distinct file tabs", () => {
    const firstId = workspaceLayoutActions.openFileTab("ws-files", "src/a.ts");
    const secondId = workspaceLayoutActions.openFileTab("ws-files", "src/b.ts");
    const duplicateId = workspaceLayoutActions.openFileTab("ws-files", "./src/a.ts");

    const layout = workspaceLayoutActions.getLayout("ws-files");
    expect(duplicateId).toBe(firstId);
    expect(layout.workspaceTabs).toHaveLength(2);
    expect(layout.activeWorkspaceTabId).toBe(firstId);
    expect(secondId).not.toBe(firstId);
  });

  it("issues a fresh reveal request even when reopening the same file in changes", () => {
    workspaceLayoutActions.openFileInContent("ws-123", "src/demo.tsx", "changes");
    const firstRequestId = useWorkspaceLayoutStore.getState().getLayout("ws-123")
      .pendingFileNavigation?.requestId;

    workspaceLayoutActions.openFileInContent("ws-123", "src/demo.tsx", "changes");
    const secondLayout = useWorkspaceLayoutStore.getState().getLayout("ws-123");
    const { activeTab, tabs } = resolveWorkspaceTabs(secondLayout);

    expect(activeTab.kind).toBe("changes");
    expect(tabs.filter((t) => t.kind === "changes")).toHaveLength(1);
    expect(secondLayout.pendingFileNavigation).toMatchObject({
      path: "src/demo.tsx",
      target: "changes",
    });
    expect(secondLayout.pendingFileNavigation?.requestId).not.toBe(firstRequestId);
  });

  it("ignores invalid traversal paths", () => {
    workspaceLayoutActions.openFileInContent("ws-123", "../outside.ts", "files");

    expect(useWorkspaceLayoutStore.getState().layouts["ws-123"]).toBeUndefined();
  });

  it("supports multiple terminal and browser tabs side-by-side while deduplicating singletons", () => {
    const term1 = openTerminal("ws-multi");
    const term2 = openTerminal("ws-multi");
    const browser1 = workspaceLayoutActions.openBrowserTab("ws-multi", "http://localhost:1420");
    const browser2 = workspaceLayoutActions.openBrowserTab("ws-multi", "https://example.com");
    const changes1 = workspaceLayoutActions.openToolTab("ws-multi", "changes");
    const changes2 = workspaceLayoutActions.openToolTab("ws-multi", "changes");

    const layout = workspaceLayoutActions.getLayout("ws-multi");
    expect(changes2).toBe(changes1);
    expect(layout.workspaceTabs.map((t) => t.kind)).toEqual([
      "terminal",
      "terminal",
      "browser",
      "browser",
      "changes",
    ]);
    expect(term1).not.toBe(term2);
    expect(browser1).not.toBe(browser2);
  });

  it("closing the last tab creates a fresh New Tab", () => {
    workspaceLayoutActions.closeWorkspaceTab("ws-close", openTerminal("ws-close"));
    const { tabs, activeTab } = resolveWorkspaceTabs(workspaceLayoutActions.getLayout("ws-close"));
    expect(tabs).toHaveLength(1);
    expect(activeTab.kind).toBe("new-tab");
  });

  it("drops an empty launcher New Tab when jumping to an already-open singleton tool", () => {
    const changesId = workspaceLayoutActions.openToolTab("ws-dedup", "changes");
    const newTabId = workspaceLayoutActions.addNewTab("ws-dedup");
    expect(workspaceLayoutActions.getLayout("ws-dedup").workspaceTabs).toHaveLength(2);

    const focusedId = workspaceLayoutActions.openToolTab("ws-dedup", "changes", {
      replaceTabId: newTabId,
    });
    const layout = workspaceLayoutActions.getLayout("ws-dedup");
    expect(focusedId).toBe(changesId);
    expect(layout.workspaceTabs).toHaveLength(1);
    expect(layout.activeWorkspaceTabId).toBe(changesId);
  });

  it("changes views without losing tool or session state or touching another workspace", () => {
    workspaceLayoutActions.openBrowserTab("first", "http://localhost:3000");
    workspaceLayoutActions.setSelectedFilePath("first", "README.md");
    workspaceLayoutActions.setChatTabState("first", ["claude", "codex"], "codex");
    openTerminal("first");
    workspaceLayoutActions.setPanelMode("second", "content");
    const before = workspaceLayoutActions.getLayout("first");

    for (const mode of ["chat", "content", "split"] as const) {
      workspaceLayoutActions.setPanelMode("first", mode);
      expect(workspaceLayoutActions.getLayout("first")).toEqual({ ...before, panelMode: mode });
      expect(workspaceLayoutActions.getLayout("second").panelMode).toBe("content");
    }
  });

  it("keeps a hidden workspace hidden for background events, and opens it for explicit navigation", () => {
    workspaceLayoutActions.setPanelMode("first", "chat");
    workspaceLayoutActions.setActiveContentTab("first", "browser");
    expect(workspaceLayoutActions.getLayout("first").panelMode).toBe("chat");

    workspaceLayoutActions.openContentTab("first", "files");
    const layout = workspaceLayoutActions.getLayout("first");
    expect(layout.panelMode).toBe("split");
    expect(resolveWorkspaceTabs(layout).activeTab.kind).toBe("files");

    workspaceLayoutActions.setPanelMode("first", "chat");
    workspaceLayoutActions.openFileInContent("first", "README.md", "files");
    expect(workspaceLayoutActions.getLayout("first").panelMode).toBe("split");
  });

  it("keeps the workspace expanded when navigating between tools and files", () => {
    workspaceLayoutActions.setPanelMode("first", "content");
    workspaceLayoutActions.openContentTab("first", "browser");
    expect(workspaceLayoutActions.getLayout("first").panelMode).toBe("content");
    workspaceLayoutActions.openFileInContent("first", "README.md", "changes");
    expect(workspaceLayoutActions.getLayout("first").panelMode).toBe("content");
  });

  it("preserves hidden/gated tabs when reordering visible tabs by (draggedId, targetId)", () => {
    const changesId = workspaceLayoutActions.openToolTab("ws-reorder", "changes");
    const browserId = workspaceLayoutActions.openBrowserTab("ws-reorder", "http://localhost:1420");
    const filesId = workspaceLayoutActions.openToolTab("ws-reorder", "files");

    // Simulate Browser hidden from visible strip: drag Files before Changes.
    workspaceLayoutActions.reorderWorkspaceTabs("ws-reorder", filesId, changesId);

    const { workspaceTabs } = workspaceLayoutActions.getLayout("ws-reorder");
    expect(workspaceTabs.map((t) => t.id)).toEqual([filesId, changesId, browserId]);
    expect(workspaceTabs.some((t) => t.id === browserId && t.kind === "browser")).toBe(true);
  });

  it("treats cloud Browser as a singleton and persists URL-less cloud preview tabs", () => {
    const cloudFirst = workspaceLayoutActions.openToolTab("ws-cloud", "browser", { cloud: true });
    const cloudSecond = workspaceLayoutActions.openBrowserTab("ws-cloud", "", { cloud: true });
    expect(cloudSecond).toBe(cloudFirst);

    // Also open a blank local browser tab to confirm only cloud URL-less tabs persist.
    workspaceLayoutActions.openBrowserTab("ws-local-blank", "");

    const [key, raw] = storage.setItem.mock.lastCall!;
    expect(key).toBe("workspace-layout-store");
    const parsed = JSON.parse(raw);
    expect(parsed.state.layouts["ws-cloud"].workspaceTabs).toHaveLength(1);
    expect(parsed.state.layouts["ws-cloud"].workspaceTabs[0]).toMatchObject({
      id: cloudFirst,
      kind: "browser",
      cloud: true,
    });
    expect(parsed.state.layouts["ws-local-blank"].workspaceTabs).toHaveLength(0);
  });

  it("restricts replaceTabId to launcher tabs so callers cannot overwrite live tabs", () => {
    const browserId = workspaceLayoutActions.openBrowserTab("ws-guard", "https://example.com");
    const termId = openTerminal("ws-guard", browserId);
    const fileId = workspaceLayoutActions.openFileTab("ws-guard", "README.md", {
      replaceTabId: termId,
    });

    const { workspaceTabs } = workspaceLayoutActions.getLayout("ws-guard");
    expect(workspaceTabs.map((t) => t.id)).toEqual([browserId, termId, fileId]);
  });

  it("selects the visible successor when closing an active tab adjacent to a hidden tab", () => {
    const changesId = workspaceLayoutActions.openToolTab("ws-hidden-close", "changes");
    const filesId = workspaceLayoutActions.openToolTab("ws-hidden-close", "files");
    const browserId = workspaceLayoutActions.openBrowserTab(
      "ws-hidden-close",
      "http://localhost:1420"
    );
    const agentId = workspaceLayoutActions.openToolTab("ws-hidden-close", "config");

    workspaceLayoutActions.selectWorkspaceTab("ws-hidden-close", filesId);
    // Simulate Browser hidden from visible strip [Changes, Files, Agent]: closing Files selects Agent.
    workspaceLayoutActions.closeWorkspaceTab("ws-hidden-close", filesId, {
      nextActiveTabId: agentId,
    });

    const layout = workspaceLayoutActions.getLayout("ws-hidden-close");
    expect(layout.workspaceTabs.map((t) => t.id)).toEqual([changesId, browserId, agentId]);
    expect(layout.activeWorkspaceTabId).toBe(agentId);
  });

  it("swallows localStorage quota and access errors without breaking in-memory layout updates", async () => {
    storage.setItem.mockImplementationOnce(() => {
      throw new DOMException("Storage quota exceeded", "QuotaExceededError");
    });
    const tabId = workspaceLayoutActions.openFileTab("ws-quota", "src/index.ts");
    expect(tabId).toEqual(expect.any(String));
    const layout = workspaceLayoutActions.getLayout("ws-quota");
    expect(layout.workspaceTabs).toEqual([{ id: tabId, kind: "file", path: "src/index.ts" }]);

    storage.getItem.mockImplementationOnce(() => {
      throw new Error("SecurityError");
    });
    await expect(useWorkspaceLayoutStore.persist.rehydrate()).resolves.toBeUndefined();

    storage.removeItem.mockImplementationOnce(() => {
      throw new Error("SecurityError");
    });
    expect(() => useWorkspaceLayoutStore.persist.clearStorage()).not.toThrow();
  });

  it("promotes an existing browser tab to cloud and drops an empty launcher on singleton reuse", () => {
    const localBrowserId = workspaceLayoutActions.openBrowserTab(
      "ws-promote",
      "http://localhost:3000"
    );
    const launcherId = workspaceLayoutActions.addNewTab("ws-promote");

    const reusedViaTool = workspaceLayoutActions.openToolTab("ws-promote", "browser", {
      cloud: true,
      replaceTabId: launcherId,
    });
    expect(reusedViaTool).toBe(localBrowserId);
    const afterTool = workspaceLayoutActions.getLayout("ws-promote");
    expect(afterTool.workspaceTabs).toHaveLength(1);
    expect(afterTool.workspaceTabs[0]).toMatchObject({
      id: localBrowserId,
      kind: "browser",
      cloud: true,
    });
    expect(afterTool.activeWorkspaceTabId).toBe(localBrowserId);

    const filesId = workspaceLayoutActions.openToolTab("ws-promote", "files");
    const reusedInBg = workspaceLayoutActions.openBrowserTab("ws-promote", "", {
      cloud: true,
      background: true,
    });
    expect(reusedInBg).toBe(localBrowserId);
    expect(workspaceLayoutActions.getLayout("ws-promote").activeWorkspaceTabId).toBe(filesId);
  });

  describe("terminals", () => {
    const layoutOf = (workspaceId: string) => workspaceLayoutActions.getLayout(workspaceId);
    /** What a window shows while the backend has these terminals, the tab in front starred. */
    function shown(...ids: string[]) {
      const { workspaceTabs, activeWorkspaceTabId } = layoutOf("w");
      const listed = ids.map((id) => ({ id, title: "" }));
      const { tabs, activeTabId } = resolveWorkspaceTabs({
        workspaceTabs: placeTerminals(workspaceTabs, listed),
        activeWorkspaceTabId,
      });
      return tabs.map((tab) => {
        const name = tab.kind === "terminal" ? tab.id : getWorkspaceTabTitle(tab);
        return tab.id === activeTabId ? `${name}*` : name;
      });
    }

    it("take the launcher's place and come to the front", () => {
      workspaceLayoutActions.openToolTab("w", "files");
      const launcher = workspaceLayoutActions.addNewTab("w");
      workspaceLayoutActions.openFileTab("w", "a.ts");
      workspaceLayoutActions.setPanelMode("w", "chat");
      workspaceLayoutActions.showTerminalTab("w", "one", { replaceTabId: launcher, reveal: false });
      expect(shown("one")).toEqual(["Files", "one*", "a.ts"]);
      expect(layoutOf("w").panelMode).toBe("chat");

      // One that has its place keeps it, and the launcher it was asked from goes.
      const another = workspaceLayoutActions.addNewTab("w");
      workspaceLayoutActions.setPanelMode("w", "chat");
      workspaceLayoutActions.showTerminalTab("w", "one", { replaceTabId: another });
      expect(shown("one")).toEqual(["Files", "one*", "a.ts"]);
      expect(layoutOf("w").panelMode).toBe("split");
    });

    it("come last when another window opened them, and take nobody there", () => {
      expect(shown("one")).toEqual(["New tab*", "one"]);
      workspaceLayoutActions.openToolTab("w", "files");
      expect(shown("one", "two")).toEqual(["Files*", "one", "two"]);
    });

    it("have no tab once they are gone", () => {
      workspaceLayoutActions.showTerminalTab("w", "one");
      workspaceLayoutActions.openToolTab("w", "files");
      workspaceLayoutActions.showTerminalTab("w", "two");
      expect(shown("one", "two")).toEqual(["one", "Files", "two*"]);
      expect(shown("one")).toEqual(["one*", "Files"]);
      expect(shown()).toEqual(["Files*"]);
      workspaceLayoutActions.closeWorkspaceTab("w", layoutOf("w").workspaceTabs[1].id);
      expect(shown()).toEqual(["New tab*"]);
    });

    it("leave the view alone when the person moves a tab after the one in front was closed", () => {
      const files = workspaceLayoutActions.openToolTab("w", "files")!;
      const changes = workspaceLayoutActions.openToolTab("w", "changes")!;
      workspaceLayoutActions.showTerminalTab("w", "one");
      expect(shown()).toEqual(["Files*", "Changes"]);
      workspaceLayoutActions.placeTerminals("w", []);
      workspaceLayoutActions.reorderWorkspaceTabs("w", changes, files);
      expect(shown()).toEqual(["Changes", "Files*"]);
    });

    it("leave the tabs as they are when nothing is new", () => {
      workspaceLayoutActions.showTerminalTab("w", "one");
      const { workspaceTabs } = layoutOf("w");
      expect(placeTerminals(workspaceTabs, [{ id: "one", title: "" }])).toBe(workspaceTabs);
    });

    it("keep their place across a reload", async () => {
      workspaceLayoutActions.openToolTab("w", "files");
      workspaceLayoutActions.showTerminalTab("w", "one");
      const saved = storage.setItem.mock.lastCall![1];
      workspaceLayoutActions.resetAll();
      storage.getItem.mockReturnValueOnce(saved);
      await useWorkspaceLayoutStore.persist.rehydrate();
      const { workspaceTabs } = layoutOf("w");
      expect(workspaceTabs[1]).toEqual({ id: "one", kind: "terminal" });
      expect(getWorkspaceTabTitle(workspaceTabs[1])).toBe("Terminal");
      expect(shown("one")).toEqual(["Files", "one*"]);
    });
  });
});
