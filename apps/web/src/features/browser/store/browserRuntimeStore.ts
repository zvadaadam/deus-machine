/**
 * browserRuntimeStore — ephemeral, non-persisted per-tab browser runtime state.
 *
 * Kept outside React component state so navigation history, loading/error state,
 * DevTools status, and console logs survive BrowserHost unmount/remount while
 * the underlying <webview> remains alive in WebviewManager.
 *
 * Persisted tab metadata (url, title, isMobileView, loopbackLocked, agentShown)
 * continues to live in workspaceLayoutStore.
 */

import { create } from "zustand";
import { isBlankUrl, type BrowserTabState, type ConsoleLog } from "../types";

const MAX_LOGS = 500;

export interface EphemeralBrowserRuntime {
  urlDraft?: string;
  history: string[];
  historyIndex: number;
  loading: boolean;
  error: string | null;
  injected: boolean;
  injectionFailed: boolean;
  selectorActive: boolean;
  devtoolsOpen: boolean;
  consoleLogs: ConsoleLog[];
}

export function defaultBrowserRuntime(url: string): EphemeralBrowserRuntime {
  const cleanUrl = isBlankUrl(url) ? "" : url;
  return {
    history: cleanUrl ? [cleanUrl] : [],
    historyIndex: cleanUrl ? 0 : -1,
    loading: false,
    error: null,
    injected: false,
    injectionFailed: false,
    selectorActive: false,
    devtoolsOpen: false,
    consoleLogs: [],
  };
}

interface BrowserRuntimeStoreState {
  byTabId: Record<string, EphemeralBrowserRuntime>;
  updateTab: (tabId: string, fallbackUrl: string, updates: Partial<BrowserTabState>) => void;
  addLog: (tabId: string, fallbackUrl: string, level: ConsoleLog["level"], message: string) => void;
  removeTab: (tabId: string) => void;
  pruneTabs: (liveIds: ReadonlySet<string>) => void;
  resetAll: () => void;
}

export const useBrowserRuntimeStore = create<BrowserRuntimeStoreState>((set) => ({
  byTabId: {},

  updateTab: (tabId, fallbackUrl, updates) =>
    set((state) => {
      const existing = state.byTabId[tabId] ?? defaultBrowserRuntime(fallbackUrl);
      const next: EphemeralBrowserRuntime = {
        ...existing,
        ...(updates.url !== undefined ? { urlDraft: updates.url } : {}),
        ...(updates.currentUrl !== undefined && updates.url === undefined
          ? { urlDraft: updates.currentUrl }
          : {}),
        ...(updates.history !== undefined ? { history: updates.history } : {}),
        ...(updates.historyIndex !== undefined ? { historyIndex: updates.historyIndex } : {}),
        ...(updates.loading !== undefined ? { loading: updates.loading } : {}),
        ...(updates.error !== undefined ? { error: updates.error } : {}),
        ...(updates.injected !== undefined ? { injected: updates.injected } : {}),
        ...(updates.injectionFailed !== undefined
          ? { injectionFailed: updates.injectionFailed }
          : {}),
        ...(updates.selectorActive !== undefined ? { selectorActive: updates.selectorActive } : {}),
        ...(updates.devtoolsOpen !== undefined ? { devtoolsOpen: updates.devtoolsOpen } : {}),
      };
      return { byTabId: { ...state.byTabId, [tabId]: next } };
    }),

  addLog: (tabId, fallbackUrl, level, message) =>
    set((state) => {
      const existing = state.byTabId[tabId] ?? defaultBrowserRuntime(fallbackUrl);
      const nextLogs = [...existing.consoleLogs, { timestamp: new Date(), level, message }];
      return {
        byTabId: {
          ...state.byTabId,
          [tabId]: {
            ...existing,
            consoleLogs:
              nextLogs.length > MAX_LOGS ? nextLogs.slice(nextLogs.length - MAX_LOGS) : nextLogs,
          },
        },
      };
    }),

  removeTab: (tabId) =>
    set((state) => {
      if (!(tabId in state.byTabId)) return state;
      const { [tabId]: _removed, ...rest } = state.byTabId;
      return { byTabId: rest };
    }),

  pruneTabs: (liveIds) =>
    set((state) => {
      const keys = Object.keys(state.byTabId);
      if (keys.every((k) => liveIds.has(k))) return state;
      const next: Record<string, EphemeralBrowserRuntime> = {};
      for (const key of keys) {
        if (liveIds.has(key)) next[key] = state.byTabId[key];
      }
      return { byTabId: next };
    }),

  resetAll: () => set({ byTabId: {} }),
}));

export const browserRuntimeActions = {
  updateTab: (tabId: string, fallbackUrl: string, updates: Partial<BrowserTabState>) =>
    useBrowserRuntimeStore.getState().updateTab(tabId, fallbackUrl, updates),
  addLog: (tabId: string, fallbackUrl: string, level: ConsoleLog["level"], message: string) =>
    useBrowserRuntimeStore.getState().addLog(tabId, fallbackUrl, level, message),
  removeTab: (tabId: string) => useBrowserRuntimeStore.getState().removeTab(tabId),
  pruneTabs: (liveIds: ReadonlySet<string>) => useBrowserRuntimeStore.getState().pruneTabs(liveIds),
  resetAll: () => useBrowserRuntimeStore.getState().resetAll(),
};
