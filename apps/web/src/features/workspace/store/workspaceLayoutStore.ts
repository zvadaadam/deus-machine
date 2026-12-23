/**
 * Per-workspace view, browser-style tabs, and file state. Of a terminal it keeps where its tab
 * sits; whether the terminal exists is the backend's to say (`syncTerminalTabs`).
 */

import { create } from "zustand";
import { createJSONStorage, devtools, persist, type StateStorage } from "zustand/middleware";
import { toast } from "sonner";
import { api } from "@shared/api";
import type { TerminalInfo } from "@shared/api/terminal";
import { getErrorMessage } from "@shared/lib/errors";
import { isBlankUrl } from "@/features/browser/types";
import { disposeBrowserTab, handoffBrowserTab } from "@/features/browser/browserTabLifecycle";
import { call } from "@/platform/ws";
import { normalizeWorkspaceRelativePath } from "@/features/workspace/lib/normalizeWorkspaceRelativePath";
import {
  DEFAULT_NEW_TAB,
  DEFAULT_NEW_TAB_ID,
  type ContentTab,
  type WorkspaceTab,
} from "@/features/workspace-tabs/types";
import {
  addNewTabState,
  clearTabUnseenState,
  closeTabState,
  focusTabState,
  openBrowserTabState,
  openFileTabState,
  openToolTabState,
  reorderTabState,
  showUrlInBrowserTabState,
  syncTerminalTabsState,
  updateTabState,
} from "@/features/workspace-tabs/lib/tabOperations";

export type { ContentTab, WorkspaceTab };

export type WorkspacePanelMode = "split" | "chat" | "content";

export type FileNavigationTarget = "files" | "changes";

export interface PendingFileNavigation {
  requestId: string;
  path: string;
  target: FileNavigationTarget;
}

export type DiffCommentSide = "additions" | "deletions";

export interface DiffComment {
  id: string;
  lineNumber: number;
  side: DiffCommentSide;
  text: string;
  createdAt: string;
}

export interface DiffCommentDraft {
  lineNumber: number;
  side: DiffCommentSide;
  text: string;
}

export interface ChatTabSequenceEntry {
  harness: string;
  sequence: number;
}

export interface WorkspaceLayoutState {
  workspaceTabs: WorkspaceTab[];
  activeWorkspaceTabId: string | null;
  deviceChoice: { key: string; started: boolean } | null;
  /** Terminals this window asked for that are not listed yet, and the launcher each replaces (ephemeral). */
  openingTerminals: Record<string, string | null>;
  selectedFilePath: string | null;
  pendingFileNavigation: PendingFileNavigation | null;
  /** Expanded file paths in ChangesView (ephemeral — not persisted across reloads). */
  expandedDiffFiles: string[];
  /** Saved inline review comments keyed by file path (ephemeral — survives collapse/tab switches). */
  diffComments: Record<string, DiffComment[]>;
  /** Open inline review comment drafts keyed by file path (ephemeral — survives collapse/tab switches). */
  diffCommentDrafts: Record<string, DiffCommentDraft>;
  panelMode: WorkspacePanelMode;
  fileTreePinned: boolean; // true = expanded file tree panel, false = minimap strip + hover
  chatTabSessionIds: string[]; // Ordered session IDs for open chat tabs
  activeChatTabSessionId: string | null; // Which chat tab is active
  knownChatSessionIds: string[]; // The chats the tab view knew when it last saved
  /** Stable per-harness #N sequence numbers keyed by sessionId across open & closed tabs. */
  chatTabSequences: Record<string, ChatTabSequenceEntry>;
}

export const defaultLayout: WorkspaceLayoutState = {
  workspaceTabs: [],
  activeWorkspaceTabId: null,
  deviceChoice: null,
  openingTerminals: {},
  selectedFilePath: null,
  pendingFileNavigation: null,
  expandedDiffFiles: [],
  diffComments: {},
  diffCommentDrafts: {},
  panelMode: "split",
  fileTreePinned: false,
  chatTabSessionIds: [],
  activeChatTabSessionId: null,
  knownChatSessionIds: [],
  chatTabSequences: {},
};

export function stripEphemeralLayouts(
  layouts: Record<string, WorkspaceLayoutState>
): Record<string, WorkspaceLayoutState> {
  return Object.fromEntries(
    Object.entries(layouts).map(([id, layout]) => {
      const persistedTabs = layout.workspaceTabs
        .filter((tab) => !(tab.kind === "browser" && !tab.cloud && isBlankUrl(tab.url)))
        .map((tab) => {
          if (tab.kind !== "browser") return tab;
          const { unseen: _unseen, ...clean } = tab;
          return clean;
        });
      return [
        id,
        {
          ...layout,
          workspaceTabs: persistedTabs,
          activeWorkspaceTabId: persistedTabs.some((tab) => tab.id === layout.activeWorkspaceTabId)
            ? layout.activeWorkspaceTabId
            : (persistedTabs[0]?.id ?? null),
          pendingFileNavigation: null,
          expandedDiffFiles: [],
          diffComments: {},
          diffCommentDrafts: {},
          openingTerminals: {},
        },
      ];
    })
  );
}

/** Resolve concrete tabs + active tab for rendering (falls back to virtual New Tab when empty). */
export function resolveWorkspaceTabs(
  layout: Pick<WorkspaceLayoutState, "workspaceTabs" | "activeWorkspaceTabId">
): {
  tabs: WorkspaceTab[];
  activeTabId: string;
  activeTab: WorkspaceTab;
} {
  const tabs = Array.isArray(layout.workspaceTabs) ? layout.workspaceTabs : [];
  if (tabs.length === 0) {
    return {
      tabs: [DEFAULT_NEW_TAB],
      activeTabId: DEFAULT_NEW_TAB_ID,
      activeTab: DEFAULT_NEW_TAB,
    };
  }
  const active =
    (layout.activeWorkspaceTabId
      ? tabs.find((t) => t.id === layout.activeWorkspaceTabId)
      : undefined) ?? tabs[0];
  return {
    tabs,
    activeTabId: active.id,
    activeTab: active,
  };
}

function revealedMode(mode: WorkspacePanelMode): WorkspacePanelMode {
  return mode === "content" ? "content" : "split";
}

/** Tear down native resources owned by a closed or cleared workspace tab. */
function disposeTabResources(tab: WorkspaceTab): void {
  if (tab.kind === "browser" && !tab.cloud) disposeBrowserTab(tab.id);
}

interface WorkspaceLayoutStore {
  layouts: Record<string, WorkspaceLayoutState>;

  getLayout: (workspaceId: string) => WorkspaceLayoutState;
  setLayout: (workspaceId: string, layout: Partial<WorkspaceLayoutState>) => void;

  setSelectedFilePath: (workspaceId: string, path: string | null) => void;
  setPendingFileNavigation: (workspaceId: string, navigation: PendingFileNavigation | null) => void;
  setPanelMode: (workspaceId: string, mode: WorkspacePanelMode) => void;
  setChatTabState: (
    workspaceId: string,
    sessionIds: string[],
    activeSessionId: string | null,
    knownSessionIds?: string[],
    chatTabSequences?: Record<string, ChatTabSequenceEntry>
  ) => void;

  clearWorkspaceLayout: (workspaceId: string) => void;
  resetAll: () => void;
}

function getLocalStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Quota- and permission-safe localStorage adapter so layout updates never crash the UI. */
const safeLocalStorage: StateStorage = {
  getItem(name) {
    try {
      return getLocalStorage()?.getItem(name) ?? null;
    } catch {
      return null;
    }
  },
  setItem(name, value) {
    try {
      getLocalStorage()?.setItem(name, value);
    } catch {
      // QuotaExceededError or restricted storage — keep in-memory layout updates working.
    }
  },
  removeItem(name) {
    try {
      getLocalStorage()?.removeItem(name);
    } catch {
      // Storage is unavailable.
    }
  },
};

export const useWorkspaceLayoutStore = create<WorkspaceLayoutStore>()(
  devtools(
    persist(
      (set, get) => ({
        layouts: {},

        getLayout: (workspaceId) => {
          const { layouts } = get();
          return { ...defaultLayout, ...(layouts[workspaceId] ?? {}) };
        },

        setLayout: (workspaceId, updates) =>
          set(
            (state) => ({
              layouts: {
                ...state.layouts,
                [workspaceId]: {
                  ...defaultLayout,
                  ...state.layouts[workspaceId],
                  ...updates,
                },
              },
            }),
            false,
            "workspaceLayout/setLayout"
          ),

        setSelectedFilePath: (workspaceId, path) =>
          get().setLayout(workspaceId, { selectedFilePath: path }),
        setPendingFileNavigation: (workspaceId, navigation) =>
          get().setLayout(workspaceId, { pendingFileNavigation: navigation }),
        setPanelMode: (workspaceId, panelMode) => {
          const layout = get().getLayout(workspaceId);
          const activeId = layout.activeWorkspaceTabId ?? layout.workspaceTabs[0]?.id ?? null;
          const clearedTabs =
            panelMode !== "chat" && activeId
              ? clearTabUnseenState(layout.workspaceTabs, activeId)
              : null;
          get().setLayout(workspaceId, {
            panelMode,
            ...(clearedTabs ? { workspaceTabs: clearedTabs } : {}),
          });
        },
        setChatTabState: (
          workspaceId,
          sessionIds,
          activeSessionId,
          knownSessionIds,
          chatTabSequences
        ) =>
          get().setLayout(workspaceId, {
            chatTabSessionIds: sessionIds,
            activeChatTabSessionId: activeSessionId,
            ...(knownSessionIds ? { knownChatSessionIds: knownSessionIds } : {}),
            ...(chatTabSequences ? { chatTabSequences } : {}),
          }),

        clearWorkspaceLayout: (workspaceId) => {
          const existing = get().layouts[workspaceId];
          if (existing) {
            for (const tab of existing.workspaceTabs) disposeTabResources(tab);
          }
          set(
            (state) => {
              const { [workspaceId]: _removed, ...remaining } = state.layouts;
              return { layouts: remaining };
            },
            false,
            "workspaceLayout/clearWorkspaceLayout"
          );
        },

        resetAll: () => set({ layouts: {} }, false, "workspaceLayout/resetAll"),
      }),
      {
        name: "workspace-layout-store",
        version: 15,
        storage: createJSONStorage(() => safeLocalStorage),
        partialize: (state) => ({ layouts: stripEphemeralLayouts(state.layouts) }),
        // v14 -> v15 switches the Changes right sidebar default to hidden (minimap mode)
        // while keeping existing workspace tabs intact. Earlier pre-launch versions reset.
        migrate: (persisted, version) => {
          if (version === 14 && persisted && typeof persisted === "object") {
            const prevLayouts = (persisted as { layouts?: Record<string, WorkspaceLayoutState> })
              .layouts;
            if (prevLayouts && typeof prevLayouts === "object") {
              const layouts = Object.fromEntries(
                Object.entries(prevLayouts).map(([id, layout]) => [
                  id,
                  { ...layout, fileTreePinned: false },
                ])
              );
              return { layouts };
            }
          }
          return { layouts: {} };
        },
      }
    ),
    {
      name: "workspace-layout-store",
      enabled: import.meta.env.DEV,
    }
  )
);

function currentTabState(layout: WorkspaceLayoutState) {
  return { tabs: layout.workspaceTabs, activeTabId: layout.activeWorkspaceTabId };
}

/**
 * Stable Actions - Call from anywhere without causing re-renders.
 */
export const workspaceLayoutActions = {
  getLayout: (workspaceId: string) => useWorkspaceLayoutStore.getState().getLayout(workspaceId),
  setLayout: (workspaceId: string, layout: Partial<WorkspaceLayoutState>) =>
    useWorkspaceLayoutStore.getState().setLayout(workspaceId, layout),
  setSelectedFilePath: (workspaceId: string, path: string | null) =>
    useWorkspaceLayoutStore.getState().setSelectedFilePath(workspaceId, path),
  setPendingFileNavigation: (workspaceId: string, navigation: PendingFileNavigation | null) =>
    useWorkspaceLayoutStore.getState().setPendingFileNavigation(workspaceId, navigation),
  toggleDiffFile: (workspaceId: string, path: string) => {
    const store = useWorkspaceLayoutStore.getState();
    const current = store.getLayout(workspaceId).expandedDiffFiles;
    const next = current.includes(path) ? current.filter((p) => p !== path) : [...current, path];
    store.setLayout(workspaceId, { expandedDiffFiles: next });
  },
  expandDiffFile: (workspaceId: string, path: string) => {
    const store = useWorkspaceLayoutStore.getState();
    const current = store.getLayout(workspaceId).expandedDiffFiles;
    if (current.includes(path)) return;
    store.setLayout(workspaceId, { expandedDiffFiles: [...current, path] });
  },
  setExpandedDiffFiles: (workspaceId: string, paths: string[]) => {
    useWorkspaceLayoutStore.getState().setLayout(workspaceId, { expandedDiffFiles: paths });
  },
  addDiffComment: (workspaceId: string, filePath: string, comment: DiffComment) => {
    const store = useWorkspaceLayoutStore.getState();
    const byFile = store.getLayout(workspaceId).diffComments;
    const current = Object.hasOwn(byFile, filePath) ? byFile[filePath] : [];
    store.setLayout(workspaceId, {
      diffComments: { ...byFile, [filePath]: [...current, comment] },
    });
  },
  removeDiffComment: (workspaceId: string, filePath: string, commentId: string) => {
    const store = useWorkspaceLayoutStore.getState();
    const byFile = store.getLayout(workspaceId).diffComments;
    if (!Object.hasOwn(byFile, filePath)) return;
    const nextList = byFile[filePath].filter((c) => c.id !== commentId);
    if (nextList.length === 0) {
      const { [filePath]: _removed, ...rest } = byFile;
      store.setLayout(workspaceId, { diffComments: rest });
    } else {
      store.setLayout(workspaceId, { diffComments: { ...byFile, [filePath]: nextList } });
    }
  },
  setDiffCommentDraft: (workspaceId: string, filePath: string, draft: DiffCommentDraft | null) => {
    const store = useWorkspaceLayoutStore.getState();
    const byFile = store.getLayout(workspaceId).diffCommentDrafts;
    if (draft === null) {
      if (!Object.hasOwn(byFile, filePath)) return;
      const { [filePath]: _removed, ...rest } = byFile;
      store.setLayout(workspaceId, { diffCommentDrafts: rest });
    } else {
      store.setLayout(workspaceId, { diffCommentDrafts: { ...byFile, [filePath]: draft } });
    }
  },
  setPanelMode: (workspaceId: string, mode: WorkspacePanelMode) =>
    useWorkspaceLayoutStore.getState().setPanelMode(workspaceId, mode),
  setChatTabState: (
    workspaceId: string,
    sessionIds: string[],
    activeSessionId: string | null,
    knownSessionIds?: string[],
    chatTabSequences?: Record<string, ChatTabSequenceEntry>
  ) =>
    useWorkspaceLayoutStore
      .getState()
      .setChatTabState(workspaceId, sessionIds, activeSessionId, knownSessionIds, chatTabSequences),
  clearWorkspaceLayout: (workspaceId: string) =>
    useWorkspaceLayoutStore.getState().clearWorkspaceLayout(workspaceId),
  resetAll: () => useWorkspaceLayoutStore.getState().resetAll(),

  /** Add a new "New tab" at the end of the tab strip and activate it. */
  addNewTab: (workspaceId: string, options?: { reveal?: boolean }) => {
    const store = useWorkspaceLayoutStore.getState();
    const layout = store.getLayout(workspaceId);
    const next = addNewTabState(currentTabState(layout));
    store.setLayout(workspaceId, {
      workspaceTabs: next.tabs,
      activeWorkspaceTabId: next.activeTabId,
      ...(options?.reveal !== false ? { panelMode: revealedMode(layout.panelMode) } : {}),
    });
    return next.tabId;
  },

  /** Focus an existing tab by ID. */
  selectWorkspaceTab: (workspaceId: string, tabId: string) => {
    const store = useWorkspaceLayoutStore.getState();
    const layout = store.getLayout(workspaceId);
    if (tabId === DEFAULT_NEW_TAB_ID && layout.workspaceTabs.length === 0) return;
    if (!layout.workspaceTabs.some((t) => t.id === tabId)) return;
    const clearedTabs = clearTabUnseenState(layout.workspaceTabs, tabId);
    store.setLayout(workspaceId, {
      activeWorkspaceTabId: tabId,
      ...(clearedTabs ? { workspaceTabs: clearedTabs } : {}),
    });
  },

  /** Close a tab, tearing down its native webview. A terminal is closed by `useTerminals`. */
  closeWorkspaceTab: (
    workspaceId: string,
    tabId: string,
    options?: { nextActiveTabId?: string }
  ) => {
    const store = useWorkspaceLayoutStore.getState();
    const layout = store.getLayout(workspaceId);
    const next = closeTabState(currentTabState(layout), tabId, options?.nextActiveTabId);
    if (!next.closedTab) return;
    disposeTabResources(next.closedTab);
    store.setLayout(workspaceId, {
      workspaceTabs: next.tabs,
      activeWorkspaceTabId: next.activeTabId,
    });
  },

  /** Reorder workspace tabs by `(draggedId, targetId)` against the full list (preserves hidden tabs). */
  reorderWorkspaceTabs: (workspaceId: string, draggedId: string, targetId: string) => {
    const store = useWorkspaceLayoutStore.getState();
    const layout = store.getLayout(workspaceId);
    const nextTabs = reorderTabState(layout.workspaceTabs, draggedId, targetId);
    if (nextTabs) {
      store.setLayout(workspaceId, { workspaceTabs: nextTabs });
    }
  },

  /** Runtime- and compile-time-safe updater for a specific tab kind. */
  updateWorkspaceTab: <K extends WorkspaceTab["kind"]>(
    workspaceId: string,
    tabId: string,
    kind: K,
    updater: (tab: Extract<WorkspaceTab, { kind: K }>) => Extract<WorkspaceTab, { kind: K }>
  ) => {
    const store = useWorkspaceLayoutStore.getState();
    const layout = store.getLayout(workspaceId);
    const nextTabs = updateTabState(layout.workspaceTabs, tabId, kind, updater);
    if (nextTabs) {
      store.setLayout(workspaceId, { workspaceTabs: nextTabs });
    }
  },

  /** Open a terminal and reveal the panel. Its tab comes with the backend's list. */
  openTerminalTab: (
    workspaceId: string,
    options?: { title?: string; command?: string; replaceTabId?: string }
  ) => {
    const store = useWorkspaceLayoutStore.getState();
    const layout = store.getLayout(workspaceId);
    const replaceTabId = options?.replaceTabId ?? null;
    // A second click on a launcher whose terminal is on its way.
    if (replaceTabId && Object.values(layout.openingTerminals).includes(replaceTabId)) return;
    const id = crypto.randomUUID();
    store.setLayout(workspaceId, {
      openingTerminals: { ...layout.openingTerminals, [id]: replaceTabId },
      panelMode: revealedMode(layout.panelMode),
    });
    call(api.openTerminal, {
      workspaceId,
      id,
      title: options?.title,
      command: options?.command,
    }).catch((error) => {
      const { [id]: _refused, ...openingTerminals } = store.getLayout(workspaceId).openingTerminals;
      store.setLayout(workspaceId, { openingTerminals });
      toast.error(getErrorMessage(error));
    });
  },

  /** The backend's list of this workspace's terminals changed: so do their tabs. */
  syncTerminalTabs: (workspaceId: string, terminals: readonly TerminalInfo[]) => {
    const store = useWorkspaceLayoutStore.getState();
    const { workspaceTabs, activeWorkspaceTabId, openingTerminals } = store.getLayout(workspaceId);
    const next = syncTerminalTabsState(
      { tabs: workspaceTabs, activeTabId: activeWorkspaceTabId, openingTerminals },
      terminals
    );
    if (next.tabs === workspaceTabs) return;
    store.setLayout(workspaceId, {
      workspaceTabs: next.tabs,
      activeWorkspaceTabId: next.activeTabId,
      openingTerminals: next.openingTerminals,
    });
  },

  /** Open a browser tab (local desktop: multi-instance; cloud or remote preview: singleton). */
  openBrowserTab: (
    workspaceId: string,
    url = "",
    options?: {
      background?: boolean;
      replaceTabId?: string;
      reveal?: boolean;
      cloud?: boolean;
      singleton?: boolean;
    }
  ) => {
    const store = useWorkspaceLayoutStore.getState();
    const layout = store.getLayout(workspaceId);
    const next = openBrowserTabState(currentTabState(layout), workspaceId, url, options);
    const shouldReveal = !options?.background && options?.reveal !== false;
    store.setLayout(workspaceId, {
      workspaceTabs: next.tabs,
      activeWorkspaceTabId: next.activeTabId,
      ...(shouldReveal ? { panelMode: revealedMode(layout.panelMode) } : {}),
    });
    return next.tabId;
  },

  /** Non-focus-stealing handoff from a live local BrowserShow tool call. */
  showUrlInBrowserTab: (
    workspaceId: string,
    url: string,
    options?: { title?: string; singleton?: boolean }
  ) => {
    const store = useWorkspaceLayoutStore.getState();
    const layout = store.getLayout(workspaceId);
    const next = showUrlInBrowserTabState(currentTabState(layout), workspaceId, url, {
      panelVisible: layout.panelMode !== "chat",
      title: options?.title,
      singleton: options?.singleton,
    });
    const target = next.tabs.find((tab) => tab.id === next.tabId);
    if (
      !options?.singleton &&
      target?.kind === "browser" &&
      handoffBrowserTab(next.tabId, url, {
        reusedExisting: next.reusedExisting,
        onArmed: () => {
          const current = store.getLayout(workspaceId);
          const visible =
            current.panelMode !== "chat" && current.activeWorkspaceTabId === target.id;
          workspaceLayoutActions.updateWorkspaceTab(workspaceId, target.id, "browser", (tab) => ({
            ...tab,
            url: target.url,
            title: target.title,
            agentShown: true,
            loopbackLocked: true,
            unseen: visible ? undefined : true,
          }));
        },
      })
    ) {
      return next.tabId;
    }
    store.setLayout(workspaceId, {
      workspaceTabs: next.tabs,
      activeWorkspaceTabId: next.activeTabId,
    });
    return next.tabId;
  },

  /** Open a dedicated single-file viewer tab (deduplicates if already open). */
  openFileTab: (
    workspaceId: string,
    rawPath: string,
    options?: { replaceTabId?: string; reveal?: boolean }
  ) => {
    const normalizedPath = normalizeWorkspaceRelativePath(rawPath);
    if (!normalizedPath) return null;

    const store = useWorkspaceLayoutStore.getState();
    const layout = store.getLayout(workspaceId);
    const next = openFileTabState(currentTabState(layout), normalizedPath, options?.replaceTabId);
    store.setLayout(workspaceId, {
      workspaceTabs: next.tabs,
      activeWorkspaceTabId: next.activeTabId,
      selectedFilePath: normalizedPath,
      ...(options?.reveal !== false ? { panelMode: revealedMode(layout.panelMode) } : {}),
    });
    return next.tabId;
  },

  /** Open a tool tab (singleton tools focus existing; terminal/local browser open or focus). */
  openToolTab: (
    workspaceId: string,
    kind: ContentTab,
    options?: {
      reveal?: boolean;
      forceNew?: boolean;
      replaceTabId?: string;
      cloud?: boolean;
      singleton?: boolean;
    }
  ) => {
    const store = useWorkspaceLayoutStore.getState();
    const layout = store.getLayout(workspaceId);
    const state = currentTabState(layout);
    let next;
    if (kind === "terminal") {
      const open = !options?.forceNew && state.tabs.find((tab) => tab.kind === "terminal");
      if (!open) return workspaceLayoutActions.openTerminalTab(workspaceId, options);
      next = focusTabState(state, open.id, options?.replaceTabId);
    } else {
      next = openToolTabState(state, workspaceId, kind, options);
    }
    store.setLayout(workspaceId, {
      workspaceTabs: next.tabs,
      activeWorkspaceTabId: next.activeTabId,
      ...(options?.reveal !== false ? { panelMode: revealedMode(layout.panelMode) } : {}),
    });
    return next.tabId;
  },

  /** Background tab selection — does not reveal a hidden workspace panel. */
  setActiveContentTab: (workspaceId: string, tab: ContentTab) => {
    workspaceLayoutActions.openToolTab(workspaceId, tab, { reveal: false });
  },

  /** Explicit tool navigation — reveals the workspace panel if hidden. */
  openContentTab: (workspaceId: string, tab: ContentTab, options?: { cloud?: boolean }) => {
    workspaceLayoutActions.openToolTab(workspaceId, tab, { reveal: true, cloud: options?.cloud });
  },

  /** Reveal a file in the Files explorer tree tab. */
  revealFileInTree: (workspaceId: string, rawPath: string) => {
    const normalizedPath = normalizeWorkspaceRelativePath(rawPath);
    if (!normalizedPath) return;

    const store = useWorkspaceLayoutStore.getState();
    const layout = store.getLayout(workspaceId);
    const next = openToolTabState(currentTabState(layout), workspaceId, "files");
    store.setLayout(workspaceId, {
      workspaceTabs: next.tabs,
      activeWorkspaceTabId: next.activeTabId,
      selectedFilePath: normalizedPath,
      panelMode: revealedMode(layout.panelMode),
      pendingFileNavigation: {
        requestId: crypto.randomUUID(),
        path: normalizedPath,
        target: "files",
      },
    });
  },

  /** Open a file from chat or resource cards in either Changes or a dedicated File tab. */
  openFileInContent: (workspaceId: string, path: string, target: FileNavigationTarget) => {
    const normalizedPath = normalizeWorkspaceRelativePath(path);
    if (!normalizedPath) return;

    const store = useWorkspaceLayoutStore.getState();
    const layout = store.getLayout(workspaceId);
    const next =
      target === "changes"
        ? openToolTabState(currentTabState(layout), workspaceId, "changes")
        : openFileTabState(currentTabState(layout), normalizedPath);

    store.setLayout(workspaceId, {
      workspaceTabs: next.tabs,
      activeWorkspaceTabId: next.activeTabId,
      selectedFilePath: normalizedPath,
      panelMode: revealedMode(layout.panelMode),
      pendingFileNavigation: {
        requestId: crypto.randomUUID(),
        path: normalizedPath,
        target,
      },
    });
  },
};
