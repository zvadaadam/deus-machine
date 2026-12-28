/**
 * browserRuntimeStore — ephemeral, non-persisted per-tab browser runtime state.
 *
 * Kept outside React component state so navigation capability, loading/error
 * state, and DevTools status survive BrowserHost unmount/remount while the
 * underlying <webview> remains alive in WebviewManager.
 *
 * Persisted tab metadata (url, title, isMobileView, agentShown)
 * continues to live in workspaceLayoutStore.
 */

import { create } from "zustand";
import type { BrowserTabState } from "../types";

export interface EphemeralBrowserRuntime {
  urlDraft?: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  error: string | null;
  inspectScriptLoaded: boolean;
  inspectScriptFailed: boolean;
  selectorActive: boolean;
  devtoolsOpen: boolean;
}

export function defaultBrowserRuntime(): EphemeralBrowserRuntime {
  return {
    canGoBack: false,
    canGoForward: false,
    loading: false,
    error: null,
    inspectScriptLoaded: false,
    inspectScriptFailed: false,
    selectorActive: false,
    devtoolsOpen: false,
  };
}

interface BrowserRuntimeStoreState {
  byTabId: Record<string, EphemeralBrowserRuntime>;
}

export const useBrowserRuntimeStore = create<BrowserRuntimeStoreState>(() => ({ byTabId: {} }));

export const browserRuntimeActions = {
  updateTab(tabId: string, updates: Partial<BrowserTabState>) {
    const { byTabId } = useBrowserRuntimeStore.getState();
    const current = byTabId[tabId] ?? defaultBrowserRuntime();
    const next = { ...current };
    const draft = updates.url ?? updates.currentUrl;
    if (draft !== undefined) next.urlDraft = draft;
    if (updates.canGoBack !== undefined) next.canGoBack = updates.canGoBack;
    if (updates.canGoForward !== undefined) next.canGoForward = updates.canGoForward;
    if (updates.loading !== undefined) next.loading = updates.loading;
    if (updates.error !== undefined) next.error = updates.error;
    if (updates.inspectScriptLoaded !== undefined)
      next.inspectScriptLoaded = updates.inspectScriptLoaded;
    if (updates.inspectScriptFailed !== undefined)
      next.inspectScriptFailed = updates.inspectScriptFailed;
    if (updates.selectorActive !== undefined) next.selectorActive = updates.selectorActive;
    if (updates.devtoolsOpen !== undefined) next.devtoolsOpen = updates.devtoolsOpen;
    useBrowserRuntimeStore.setState({ byTabId: { ...byTabId, [tabId]: next } });
  },

  removeTab: (tabId: string) =>
    useBrowserRuntimeStore.setState((state) => {
      if (!(tabId in state.byTabId)) return state;
      const { [tabId]: _removed, ...rest } = state.byTabId;
      return { byTabId: rest };
    }),

  pruneTabs: (liveIds: ReadonlySet<string>) =>
    useBrowserRuntimeStore.setState((state) => {
      const keys = Object.keys(state.byTabId);
      if (keys.every((k) => liveIds.has(k))) return state;
      const next: Record<string, EphemeralBrowserRuntime> = {};
      for (const key of keys) {
        if (liveIds.has(key)) next[key] = state.byTabId[key];
      }
      return { byTabId: next };
    }),

  resetAll: () => useBrowserRuntimeStore.setState({ byTabId: {} }),
};
