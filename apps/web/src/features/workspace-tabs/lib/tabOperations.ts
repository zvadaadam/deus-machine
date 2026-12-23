/**
 * Pure, immutable state transitions for the right-side workspace tab list.
 *
 * Keeping all tab-list math here (zero Zustand / DOM / webview side effects)
 * makes every transition trivial to reason about, compose, and test.
 */

import { deriveTitleFromUrl, isBlankUrl } from "@/features/browser/types";
import {
  DEFAULT_NEW_TAB_ID,
  createBrowserTabItem,
  createFileTab,
  createNewTab,
  createToolTab,
  type ContentTab,
  type WorkspaceTab,
} from "../types";

export interface TabListState {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
}

export interface TabMutationResult extends TabListState {
  /** ID of the tab created or focused by the operation. */
  tabId: string;
}

export interface CloseTabResult extends TabListState {
  /** The tab that was removed (for caller-side resource disposal), or null. */
  closedTab: WorkspaceTab | null;
}

function isVirtualDefaultTab(tabs: WorkspaceTab[], tabId?: string): boolean {
  return tabs.length === 0 && (tabId === undefined || tabId === DEFAULT_NEW_TAB_ID);
}

/**
 * Insert a new tab at the end, or replace `replaceTabId` in-place ONLY when
 * `replaceTabId` refers to an empty `new-tab` launcher. Restricting replacement
 * to launcher tabs guarantees callers can never silently overwrite a live
 * browser tab and bypass resource disposal.
 */
function insertOrReplaceLauncher(
  tabs: WorkspaceTab[],
  newTab: WorkspaceTab,
  replaceTabId?: string
): WorkspaceTab[] {
  if (isVirtualDefaultTab(tabs, replaceTabId)) {
    return [newTab];
  }
  if (replaceTabId) {
    const idx = tabs.findIndex((t) => t.id === replaceTabId);
    if (idx !== -1 && tabs[idx].kind === "new-tab") {
      const next = [...tabs];
      next[idx] = newTab;
      return next;
    }
  }
  return [...tabs, newTab];
}

/** Drop an empty `new-tab` launcher when focusing an already-open deduplicated tab. */
function dropLauncherIfEmpty(tabs: WorkspaceTab[], replaceTabId?: string): WorkspaceTab[] {
  if (!replaceTabId) return tabs;
  const target = tabs.find((t) => t.id === replaceTabId);
  if (!target || target.kind !== "new-tab") return tabs;
  const filtered = tabs.filter((t) => t.id !== replaceTabId);
  return filtered.length > 0 ? filtered : tabs;
}

export function addNewTabState(state: TabListState): TabMutationResult {
  const baseTabs = state.tabs.length === 0 ? [createNewTab()] : state.tabs;
  const nextTab = createNewTab();
  return {
    tabs: [...baseTabs, nextTab],
    activeTabId: nextTab.id,
    tabId: nextTab.id,
  };
}

export function closeTabState(
  state: TabListState,
  tabId: string,
  nextActiveTabId?: string
): CloseTabResult {
  const idx = state.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) {
    return { ...state, closedTab: null };
  }

  const closedTab = state.tabs[idx];
  const remaining = state.tabs.filter((t) => t.id !== tabId);

  if (remaining.length === 0) {
    const fresh = createNewTab();
    return {
      tabs: [fresh],
      activeTabId: fresh.id,
      closedTab,
    };
  }

  let activeTabId = state.activeTabId;
  if (state.activeTabId === tabId) {
    activeTabId =
      nextActiveTabId && remaining.some((t) => t.id === nextActiveTabId)
        ? nextActiveTabId
        : remaining[Math.min(idx, remaining.length - 1)].id;
  }

  return {
    tabs: remaining,
    activeTabId,
    closedTab,
  };
}

/**
 * Reorder tabs against the FULL tab list by `(draggedId, targetId)`.
 * Hidden/gated tabs that are filtered out of the rendered strip remain
 * preserved in the array rather than being dropped.
 */
export function reorderTabState(
  tabs: WorkspaceTab[],
  draggedId: string,
  targetId: string
): WorkspaceTab[] | null {
  if (draggedId === targetId) return null;
  const fromIdx = tabs.findIndex((t) => t.id === draggedId);
  const toIdx = tabs.findIndex((t) => t.id === targetId);
  if (fromIdx === -1 || toIdx === -1) return null;

  const next = [...tabs];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  return next;
}

export function updateTabState<K extends WorkspaceTab["kind"]>(
  tabs: WorkspaceTab[],
  tabId: string,
  kind: K,
  updater: (tab: Extract<WorkspaceTab, { kind: K }>) => Extract<WorkspaceTab, { kind: K }>
): WorkspaceTab[] | null {
  let changed = false;
  const nextTabs = tabs.map((tab) => {
    if (tab.id !== tabId || tab.kind !== kind) return tab;
    const updated = updater(tab as Extract<WorkspaceTab, { kind: K }>);
    if (updated !== tab) changed = true;
    return updated;
  });
  return changed ? nextTabs : null;
}

export interface TerminalTabsState extends TabListState {
  /** Terminals this window asked for that are not listed yet, and the launcher each replaces. */
  openingTerminals: Record<string, string | null>;
}

/**
 * Make the terminal tabs those of the backend's list, which alone says which terminals exist.
 * One this window opened takes the place it was opened in and comes to the front; any other is
 * added at the end and changes nothing on screen.
 */
export function syncTerminalTabsState(
  state: TerminalTabsState,
  terminals: readonly { id: string; title: string }[]
): TerminalTabsState {
  let { tabs, activeTabId, openingTerminals } = state;
  for (const tab of state.tabs) {
    if (tab.kind !== "terminal" || terminals.some(({ id }) => id === tab.id)) continue;
    ({ tabs, activeTabId } = closeTabState({ tabs, activeTabId }, tab.id));
  }
  for (const { id, title } of terminals) {
    if (tabs.some((tab) => tab.id === id)) continue;
    const tab: WorkspaceTab = { id, kind: "terminal", title };
    if (id in openingTerminals) {
      const { [id]: replaceTabId, ...rest } = openingTerminals;
      openingTerminals = rest;
      tabs = insertOrReplaceLauncher(tabs, tab, replaceTabId ?? undefined);
      activeTabId = id;
    } else {
      tabs = [...(tabs.length > 0 ? tabs : [createNewTab()]), tab];
    }
  }
  return { tabs, activeTabId, openingTerminals };
}

/**
 * Reuse an existing browser tab when singleton semantics apply (always for
 * cloud sandbox previews, or for local tabs when `forceNew` is not set).
 * Drops an empty launcher tab and promotes the cloud flag when requested.
 */
function reuseExistingBrowserTab(
  state: TabListState,
  options?: { background?: boolean; replaceTabId?: string; cloud?: boolean }
): TabMutationResult | null {
  const existing = state.tabs.find((t) => t.kind === "browser");
  if (!existing) return null;

  const cleaned = dropLauncherIfEmpty(state.tabs, options?.replaceTabId);
  const clearUnseen = !options?.background;
  const tabs = cleaned.map((t) => {
    if (t.id !== existing.id || t.kind !== "browser") return t;
    const needsCloud = Boolean(options?.cloud && !t.cloud);
    const needsClearUnseen = Boolean(clearUnseen && t.unseen);
    if (!needsCloud && !needsClearUnseen) return t;
    const next = { ...t, ...(needsCloud ? { cloud: true } : {}) };
    if (needsClearUnseen) delete next.unseen;
    return next;
  });
  return {
    tabs,
    activeTabId: options?.background ? state.activeTabId : existing.id,
    tabId: existing.id,
  };
}

export function openBrowserTabState(
  state: TabListState,
  workspaceId: string,
  url: string,
  options?: { background?: boolean; replaceTabId?: string; cloud?: boolean; singleton?: boolean }
): TabMutationResult {
  // Cloud workspaces and remote local previews share one preview panel — treat as a singleton.
  if (options?.cloud || options?.singleton) {
    const reused = reuseExistingBrowserTab(state, options);
    if (reused) return reused;
  }

  const newTab = createBrowserTabItem(workspaceId, url, { cloud: options?.cloud });
  const replaceId = options?.background ? undefined : options?.replaceTabId;
  const tabs = insertOrReplaceLauncher(state.tabs, newTab, replaceId);
  return {
    tabs,
    activeTabId: options?.background ? state.activeTabId : newTab.id,
    tabId: newTab.id,
  };
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Handle a live local `BrowserShow` handoff without stealing layout or focus:
 * - If the right panel is visible and active on a Browser tab that is blank,
 *   agent-shown, or on the same origin: navigate that tab in place.
 * - Otherwise (panel closed, active on another tab, or user browsing a
 *   different origin): reuse an existing agent-shown Browser tab or open a new
 *   background tab marked `unseen: true`, leaving `activeTabId` untouched.
 */
export function showUrlInBrowserTabState(
  state: TabListState,
  workspaceId: string,
  url: string,
  options: { panelVisible: boolean; title?: string; singleton?: boolean }
): TabMutationResult & { reusedExisting: boolean } {
  const cleanUrl = isBlankUrl(url) ? "" : url;
  const resolvedTitle =
    options.title?.trim() || (cleanUrl ? deriveTitleFromUrl(cleanUrl) : "Browser");
  const active = state.tabs.find((t) => t.id === state.activeTabId);

  if (options.singleton) {
    const existing = state.tabs.find((t) => t.kind === "browser" && !t.cloud);
    if (existing) {
      const isVisibleActive = options.panelVisible && active?.id === existing.id;
      const nextTabs = state.tabs.map((t) =>
        t.id === existing.id && t.kind === "browser"
          ? {
              ...t,
              url: cleanUrl,
              title: resolvedTitle,
              agentShown: true,
              loopbackLocked: true,
              unseen: isVisibleActive ? undefined : true,
            }
          : t
      );
      return {
        tabs: nextTabs,
        activeTabId: state.activeTabId,
        tabId: existing.id,
        reusedExisting: true,
      };
    }
  }

  const onVisibleBrowser = options.panelVisible && active?.kind === "browser" && !active.cloud;

  if (onVisibleBrowser && active.kind === "browser") {
    const canReuseActive =
      isBlankUrl(active.url) ||
      active.agentShown === true ||
      (cleanUrl !== "" && sameOrigin(active.url, cleanUrl));
    if (canReuseActive) {
      const nextTabs = state.tabs.map((t) =>
        t.id === active.id && t.kind === "browser"
          ? {
              ...t,
              url: cleanUrl,
              title: resolvedTitle,
              agentShown: true,
              loopbackLocked: true,
              unseen: undefined,
            }
          : t
      );
      return {
        tabs: nextTabs,
        activeTabId: active.id,
        tabId: active.id,
        reusedExisting: true,
      };
    }
  }

  // Never rip the user off another tab or another site: update existing agent-shown tab
  // or append a new background tab with an unseen dot, preserving `activeTabId`.
  const existingAgentTab = state.tabs.find(
    (t): t is Extract<WorkspaceTab, { kind: "browser" }> =>
      t.kind === "browser" && !t.cloud && t.agentShown === true
  );
  if (existingAgentTab) {
    const nextTabs = state.tabs.map((t) =>
      t.id === existingAgentTab.id && t.kind === "browser"
        ? {
            ...t,
            url: cleanUrl,
            title: resolvedTitle,
            loopbackLocked: true,
            unseen: true,
          }
        : t
    );
    return {
      tabs: nextTabs,
      activeTabId: state.activeTabId,
      tabId: existingAgentTab.id,
      reusedExisting: true,
    };
  }

  const backgroundTab = createBrowserTabItem(workspaceId, cleanUrl, {
    title: resolvedTitle,
    agentShown: true,
    loopbackLocked: true,
    unseen: true,
  });
  if (state.tabs.length === 0) {
    const launcher = createNewTab();
    return {
      tabs: [launcher, backgroundTab],
      activeTabId: launcher.id,
      tabId: backgroundTab.id,
      reusedExisting: false,
    };
  }
  return {
    tabs: [...state.tabs, backgroundTab],
    activeTabId: state.activeTabId,
    tabId: backgroundTab.id,
    reusedExisting: false,
  };
}

/** Clear the `unseen` indicator on a specific tab. Returns null when unchanged. */
export function clearTabUnseenState(tabs: WorkspaceTab[], tabId: string): WorkspaceTab[] | null {
  let changed = false;
  const next = tabs.map((tab) => {
    if (tab.id === tabId && tab.kind === "browser" && tab.unseen) {
      changed = true;
      const { unseen: _removed, ...rest } = tab;
      return rest;
    }
    return tab;
  });
  return changed ? next : null;
}

export function openFileTabState(
  state: TabListState,
  normalizedPath: string,
  replaceTabId?: string
): TabMutationResult {
  const existing = state.tabs.find((t) => t.kind === "file" && t.path === normalizedPath);
  if (existing) return focusTabState(state, existing.id, replaceTabId);

  const newTab = createFileTab(normalizedPath);
  return {
    tabs: insertOrReplaceLauncher(state.tabs, newTab, replaceTabId),
    activeTabId: newTab.id,
    tabId: newTab.id,
  };
}

/** Bring an open tab to the front, dropping the empty launcher it was asked from. */
export function focusTabState(
  state: TabListState,
  tabId: string,
  replaceTabId?: string
): TabMutationResult {
  return { tabs: dropLauncherIfEmpty(state.tabs, replaceTabId), activeTabId: tabId, tabId };
}

export function openToolTabState(
  state: TabListState,
  workspaceId: string,
  kind: Exclude<ContentTab, "terminal">,
  options: {
    forceNew?: boolean;
    replaceTabId?: string;
    cloud?: boolean;
    singleton?: boolean;
  } = {}
): TabMutationResult {
  if (kind === "browser") {
    // Cloud and remote local previews are always singleton; local desktop browser respects `forceNew`.
    if (options.cloud || options.singleton || !options.forceNew) {
      const reused = reuseExistingBrowserTab(state, {
        replaceTabId: options.replaceTabId,
        cloud: options.cloud,
      });
      if (reused) return reused;
    }
    return openBrowserTabState(state, workspaceId, "", {
      replaceTabId: options.replaceTabId,
      cloud: options.cloud,
      singleton: options.singleton,
    });
  }

  // Each remaining tool has one tab per workspace.
  const existing = state.tabs.find((t) => t.kind === kind);
  if (existing) return focusTabState(state, existing.id, options.replaceTabId);

  const active = state.tabs.find((t) => t.id === state.activeTabId);
  const replaceId = options.replaceTabId ?? (active?.kind === "new-tab" ? active.id : undefined);
  const newTab = createToolTab(kind, workspaceId, { cloud: options.cloud });
  return {
    tabs: insertOrReplaceLauncher(state.tabs, newTab, replaceId),
    activeTabId: newTab.id,
    tabId: newTab.id,
  };
}
