/**
 * BrowserHost — persistent local Electron browser host driven by workspace tabs.
 *
 * Unlike the old BrowserPanel, BrowserHost renders NO nested tab bar: every
 * local browser tab is a first-class tab in the right-pane WorkspaceTabBar.
 *
 * Layout:
 *   Navigation Bar (h-9) — < > R [URL bar] inspect screenshot mobile cookie devtools
 *   Tab Content (flex-1)  — all open browser tabs stacked in a CSS Grid so
 *                           <webview> bounds and state stay intact across switches.
 */

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { BrowserTab } from "./BrowserTab";
import { BrowserToolbar } from "./BrowserToolbar";
import { FocusModeOverlay } from "./FocusModeOverlay";
import { InspectPromptOverlay } from "./InspectPromptOverlay";
import { useBrowserInspection } from "../hooks/useBrowserInspection";
import { webviewManager } from "../webview-manager";
import type { BrowserTabState, BrowserTabHandle, ConsoleLog } from "../types";
import { deriveTitleFromUrl, isBlankUrl, FOCUS_URL_BAR_EVENT } from "../types";
import {
  workspaceLayoutActions,
  useWorkspaceLayoutStore,
} from "@/features/workspace/store/workspaceLayoutStore";
import { normalizeNavigationUrl } from "@/features/workspace-tabs/lib/omnibox";
import type { WorkspaceTab } from "@/features/workspace-tabs/types";
import { composerTarget } from "@/features/session/store/sessionComposerStore";
import { attachScreenshotToComposer } from "../lib/attachScreenshotToComposer";
import { clearBrowserSiteData } from "../lib/clearSiteData";
import { native } from "@/platform";
import { toast } from "sonner";
import { BROWSER_NEW_TAB_REQUESTED } from "@shared/events";

const EMPTY_TABS: WorkspaceTab[] = [];
const MAX_LOGS = 500;

type PersistedBrowserTabItem = Extract<WorkspaceTab, { kind: "browser" }>;

interface EphemeralBrowserRuntime {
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

function defaultRuntime(url: string): EphemeralBrowserRuntime {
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

interface BrowserHostProps {
  workspaceId: string | null;
  /** ID of the currently active workspace tab (when it is a browser tab). */
  activeTabId: string | null;
  /** Whether the local browser host is currently visible on screen. */
  panelVisible: boolean;
}

export function BrowserHost({ workspaceId, activeTabId, panelVisible }: BrowserHostProps) {
  const workspaceTabs = useWorkspaceLayoutStore((s) =>
    workspaceId ? (s.layouts[workspaceId]?.workspaceTabs ?? EMPTY_TABS) : EMPTY_TABS
  );

  const browserItems = useMemo(
    () => workspaceTabs.filter((t): t is PersistedBrowserTabItem => t.kind === "browser"),
    [workspaceTabs]
  );

  const [runtimeByTabId, setRuntimeByTabId] = useState<Record<string, EphemeralBrowserRuntime>>({});

  // Prune stale runtime entries whenever tabs are closed so long sessions never leak memory.
  useEffect(() => {
    const liveIds = new Set(browserItems.map((item) => item.id));
    // eslint-disable-next-line react-hooks/set-state-in-effect -- prune closed tabs from ephemeral runtime map when store tab list shrinks
    setRuntimeByTabId((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => liveIds.has(k))) return prev;
      const next: Record<string, EphemeralBrowserRuntime> = {};
      for (const key of keys) {
        if (liveIds.has(key)) next[key] = prev[key];
      }
      return next;
    });
  }, [browserItems]);

  // Merge store tabs with ephemeral runtime state into BrowserTabState[] for BrowserTab children.
  const tabs: BrowserTabState[] = useMemo(
    () =>
      browserItems.map((item) => {
        const rt = runtimeByTabId[item.id] ?? defaultRuntime(item.url);
        const cleanUrl = isBlankUrl(item.url) ? "" : item.url;
        return {
          id: item.id,
          title: item.title || (cleanUrl ? deriveTitleFromUrl(cleanUrl) : "Browser"),
          url: rt.urlDraft !== undefined ? rt.urlDraft : cleanUrl,
          currentUrl: cleanUrl,
          history: rt.history,
          historyIndex: rt.historyIndex,
          loading: rt.loading,
          error: rt.error,
          injected: rt.injected,
          injectionFailed: rt.injectionFailed,
          selectorActive: rt.selectorActive,
          devtoolsOpen: rt.devtoolsOpen,
          consoleLogs: rt.consoleLogs,
          isMobileView: item.isMobileView ?? false,
          loopbackLocked: item.loopbackLocked,
          agentShown: item.agentShown,
        };
      }),
    [browserItems, runtimeByTabId]
  );

  const tabsRef = useRef(tabs);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId]
  );
  const activeSelectorActive = !!activeTab?.selectorActive;

  // Workspace focus owns geometry. The browser supplies its floating composer overlay.
  const expanded = useWorkspaceLayoutStore(
    (s) => !!workspaceId && s.layouts[workspaceId]?.panelMode === "content"
  );
  const showFocusOverlay = expanded && panelVisible && !!workspaceId && !!activeTab;
  const exitFocusMode = useCallback(() => {
    if (workspaceId) workspaceLayoutActions.setPanelMode(workspaceId, "split");
  }, [workspaceId]);

  useEffect(() => {
    if (!showFocusOverlay) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !activeSelectorActive) exitFocusMode();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showFocusOverlay, activeSelectorActive, exitFocusMode]);

  const tabRefs = useRef<Map<string, BrowserTabHandle>>(new Map());
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const [tabHostEl, setTabHostEl] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    const onFocus = () => {
      if (!panelVisible) return;
      urlInputRef.current?.focus();
      urlInputRef.current?.select();
    };
    window.addEventListener(FOCUS_URL_BAR_EVENT, onFocus);
    return () => window.removeEventListener(FOCUS_URL_BAR_EVENT, onFocus);
  }, [panelVisible]);

  // Auto-focus URL bar when landing on a blank browser tab
  const activeTabUrl = activeTab?.currentUrl ?? "";
  const activeBrowserId = activeTab?.id ?? null;
  useEffect(() => {
    if (!panelVisible || !activeBrowserId) return;
    if (!isBlankUrl(activeTabUrl)) return;
    const raf = requestAnimationFrame(() => {
      urlInputRef.current?.focus();
      urlInputRef.current?.select();
    });
    return () => cancelAnimationFrame(raf);
  }, [activeBrowserId, activeTabUrl, panelVisible]);

  // --- Popup / OAuth new-tab requests from main process ---
  useEffect(() => {
    if (!workspaceId) return;
    return native.events.on(BROWSER_NEW_TAB_REQUESTED, (data) => {
      if (
        data.sourceWebContentsId !== undefined &&
        !tabsRef.current.some(
          (t) => webviewManager.webContentsIdOf(t.id) === data.sourceWebContentsId
        )
      ) {
        return;
      }
      workspaceLayoutActions.openBrowserTab(workspaceId, data.url, {
        background: data.disposition === "background-tab",
      });
    });
  }, [workspaceId]);

  // Read live browser tabs directly from the store so child mount effects (which
  // run before parent effects sync refs) and late callbacks from closed tabs both
  // observe the authoritative tab set.
  const findLiveBrowserTab = useCallback(
    (tabId: string): PersistedBrowserTabItem | undefined => {
      if (!workspaceId) return undefined;
      const tabsForWorkspace =
        useWorkspaceLayoutStore.getState().layouts[workspaceId]?.workspaceTabs;
      return tabsForWorkspace?.find(
        (t): t is PersistedBrowserTabItem => t.kind === "browser" && t.id === tabId
      );
    },
    [workspaceId]
  );

  // --- Tab state updater (splits persisted store fields vs ephemeral runtime) ---
  const handleUpdateTab = useCallback(
    (tabId: string, updates: Partial<BrowserTabState>) => {
      const hasRuntimeUpdate =
        updates.url !== undefined ||
        updates.history !== undefined ||
        updates.historyIndex !== undefined ||
        updates.loading !== undefined ||
        updates.error !== undefined ||
        updates.injected !== undefined ||
        updates.injectionFailed !== undefined ||
        updates.selectorActive !== undefined ||
        updates.devtoolsOpen !== undefined;

      if (hasRuntimeUpdate) {
        const liveTab = findLiveBrowserTab(tabId);
        if (liveTab) {
          setRuntimeByTabId((prev) => {
            const existing = prev[tabId] ?? defaultRuntime(liveTab.url);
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
              ...(updates.selectorActive !== undefined
                ? { selectorActive: updates.selectorActive }
                : {}),
              ...(updates.devtoolsOpen !== undefined ? { devtoolsOpen: updates.devtoolsOpen } : {}),
            };
            return { ...prev, [tabId]: next };
          });
        }
      }

      if (
        workspaceId &&
        (updates.currentUrl !== undefined ||
          updates.title !== undefined ||
          updates.isMobileView !== undefined ||
          updates.loopbackLocked !== undefined ||
          updates.agentShown !== undefined ||
          (updates.loading === false && !updates.error))
      ) {
        workspaceLayoutActions.updateWorkspaceTab(workspaceId, tabId, "browser", (tab) => {
          const nextUrl = updates.currentUrl !== undefined ? updates.currentUrl : tab.url;
          let nextTitle = updates.title !== undefined ? updates.title : tab.title;
          if (
            updates.loading === false &&
            !updates.error &&
            nextUrl &&
            (!nextTitle || nextTitle === "Browser" || nextTitle === "New Tab")
          ) {
            nextTitle = deriveTitleFromUrl(nextUrl);
          }
          const nextMobile =
            updates.isMobileView !== undefined ? updates.isMobileView : tab.isMobileView;
          const nextLocked =
            updates.loopbackLocked !== undefined ? updates.loopbackLocked : tab.loopbackLocked;
          const nextAgentShown =
            updates.agentShown !== undefined ? updates.agentShown : tab.agentShown;
          if (
            tab.url === nextUrl &&
            tab.title === nextTitle &&
            tab.isMobileView === nextMobile &&
            Boolean(tab.loopbackLocked) === Boolean(nextLocked) &&
            Boolean(tab.agentShown) === Boolean(nextAgentShown)
          ) {
            return tab;
          }
          return {
            ...tab,
            url: nextUrl,
            title: nextTitle,
            ...(nextMobile ? { isMobileView: true } : { isMobileView: undefined }),
            ...(nextLocked ? { loopbackLocked: true } : { loopbackLocked: undefined }),
            ...(nextAgentShown ? { agentShown: true } : { agentShown: undefined }),
          };
        });
      }
    },
    [workspaceId, findLiveBrowserTab]
  );

  const handleAddLog = useCallback(
    (tabId: string, level: ConsoleLog["level"], message: string) => {
      const liveTab = findLiveBrowserTab(tabId);
      if (!liveTab) return;
      setRuntimeByTabId((prev) => {
        const existing = prev[tabId] ?? defaultRuntime(liveTab.url);
        const nextLogs = [...existing.consoleLogs, { timestamp: new Date(), level, message }];
        return {
          ...prev,
          [tabId]: {
            ...existing,
            consoleLogs:
              nextLogs.length > MAX_LOGS ? nextLogs.slice(nextLogs.length - MAX_LOGS) : nextLogs,
          },
        };
      });
    },
    [findLiveBrowserTab]
  );

  // --- Navigation handlers ---
  const handleScreenshot = useCallback(async () => {
    if (!activeTab?.currentUrl || !workspaceId) return;
    const sid = workspaceLayoutActions.getLayout(workspaceId).activeChatTabSessionId;
    if (!sid) return;
    const handle = tabRefs.current.get(activeTab.id);
    if (!handle?.captureScreenshot) return;
    const target = composerTarget(sid);
    const dataUrl = await handle.captureScreenshot();
    await attachScreenshotToComposer(target, dataUrl, "full-page");
  }, [activeTab, workspaceId]);

  const handleToggleMobileView = useCallback(() => {
    if (!activeTab?.id) return;
    handleUpdateTab(activeTab.id, { isMobileView: !activeTab.isMobileView });
  }, [activeTab, handleUpdateTab]);

  const handleNavigate = useCallback(() => {
    if (!activeTab) return;
    const targetUrl = activeTab.url.trim();
    if (!targetUrl) return;

    const fullUrl = normalizeNavigationUrl(targetUrl);
    const title = deriveTitleFromUrl(fullUrl);
    const newHistory = activeTab.history.slice(0, activeTab.historyIndex + 1);
    newHistory.push(fullUrl);

    handleUpdateTab(activeTab.id, {
      url: fullUrl,
      currentUrl: fullUrl,
      loading: true,
      error: null,
      injected: false,
      title,
      history: newHistory,
      historyIndex: newHistory.length - 1,
    });

    handleAddLog(activeTab.id, "info", `Navigating to: ${fullUrl}`);
    tabRefs.current.get(activeTab.id)?.navigateToUrl(fullUrl);
  }, [activeTab, handleUpdateTab, handleAddLog]);

  const navigateHistory = useCallback(
    (delta: -1 | 1) => {
      if (!activeTab) return;
      const newIndex = activeTab.historyIndex + delta;
      if (newIndex < 0 || newIndex >= activeTab.history.length) return;
      const nextUrl = activeTab.history[newIndex];
      handleUpdateTab(activeTab.id, {
        url: nextUrl,
        currentUrl: nextUrl,
        historyIndex: newIndex,
        loading: true,
        error: null,
        injected: false,
        title: deriveTitleFromUrl(nextUrl),
      });
      const handle = tabRefs.current.get(activeTab.id);
      if (delta === -1) handle?.goBack();
      else handle?.goForward();
    },
    [activeTab, handleUpdateTab]
  );

  const handleGoBack = useCallback(() => navigateHistory(-1), [navigateHistory]);
  const handleGoForward = useCallback(() => navigateHistory(1), [navigateHistory]);

  const handleReload = useCallback(() => {
    if (!activeTab) return;
    tabRefs.current.get(activeTab.id)?.reload();
  }, [activeTab]);

  const handleOpenExternal = useCallback(() => {
    if (!activeTab?.currentUrl || isBlankUrl(activeTab.currentUrl)) return;
    window.open(activeTab.currentUrl, "_blank");
  }, [activeTab]);

  const handleToggleSelector = useCallback(() => {
    if (!activeTab?.currentUrl) return;
    tabRefs.current.get(activeTab.id)?.toggleElementSelector();
  }, [activeTab]);

  const {
    pendingInspection,
    pendingInspectionBounds,
    handleElementSelected,
    handleInspectPromptSubmit,
    disableElementSelector,
  } = useBrowserInspection({
    workspaceId,
    activeTab,
    activeTabId,
    panelVisible,
    tabHostEl,
    tabRefs,
    onToggleSelector: handleToggleSelector,
  });

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter") handleNavigate();
      if (e.key === "Escape" && activeTab) {
        handleUpdateTab(activeTab.id, { url: activeTab.currentUrl });
        e.currentTarget.blur();
      }
    },
    [handleNavigate, activeTab, handleUpdateTab]
  );

  const handleUrlChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (activeTab) {
        handleUpdateTab(activeTab.id, { url: e.target.value });
      }
    },
    [activeTab, handleUpdateTab]
  );

  const handleToggleDevtools = useCallback(() => {
    if (!activeTab) return;
    const handle = tabRefs.current.get(activeTab.id);
    if (!handle) return;
    const action = activeTab.devtoolsOpen ? handle.closeDevtools : handle.openDevtools;
    if (!action) return;
    action()
      .then(() => handleUpdateTab(activeTab.id, { devtoolsOpen: !activeTab.devtoolsOpen }))
      .catch((err) => handleAddLog(activeTab.id, "error", `DevTools toggle failed: ${err}`));
  }, [activeTab, handleUpdateTab, handleAddLog]);

  const handleClearCookies = useCallback(() => {
    if (!activeTab?.currentUrl) return;
    const handle = tabRefs.current.get(activeTab.id);
    if (!handle) return;
    void clearBrowserSiteData({
      tabId: activeTab.id,
      currentUrl: activeTab.currentUrl,
      handle,
      addLog: handleAddLog,
    }).then((outcome) => {
      if (outcome.success) {
        toast.success(`Cleared site data for ${outcome.hostname ?? "site"}`);
      } else if (outcome.error) {
        toast.error(outcome.error);
      }
    });
  }, [activeTab, handleAddLog]);

  const setTabRef = useCallback(
    (tabId: string) => (handle: BrowserTabHandle | null) => {
      if (handle) tabRefs.current.set(tabId, handle);
      else tabRefs.current.delete(tabId);
    },
    []
  );

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden">
      <BrowserToolbar
        activeTab={activeTab}
        urlInputRef={urlInputRef}
        onGoBack={handleGoBack}
        onGoForward={handleGoForward}
        onReload={handleReload}
        onUrlChange={handleUrlChange}
        onUrlKeyDown={handleKeyDown}
        onOpenExternal={handleOpenExternal}
        onToggleSelector={handleToggleSelector}
        onScreenshot={handleScreenshot}
        onToggleMobileView={handleToggleMobileView}
        onClearCookies={handleClearCookies}
        onToggleDevtools={handleToggleDevtools}
      />

      {/* Stacked webview tabs */}
      <div
        ref={setTabHostEl}
        className={`relative min-h-0 flex-1 overflow-hidden ${activeTab?.isMobileView ? "bg-muted/30" : ""}`}
      >
        {showFocusOverlay && workspaceId && (
          <FocusModeOverlay anchorEl={tabHostEl} workspaceId={workspaceId} onExit={exitFocusMode} />
        )}
        {pendingInspection && pendingInspection.tabId === activeTabId && panelVisible && (
          <InspectPromptOverlay
            event={pendingInspection.event}
            webviewBounds={pendingInspectionBounds}
            onSubmit={handleInspectPromptSubmit}
            onDismiss={disableElementSelector}
          />
        )}
        <div className="grid h-full min-h-0 w-full min-w-0">
          {tabs.map((tab) => (
            <BrowserTab
              key={tab.id}
              ref={setTabRef(tab.id)}
              tab={tab}
              onUpdateTab={handleUpdateTab}
              onAddLog={handleAddLog}
              onElementSelected={handleElementSelected}
              visible={panelVisible && tab.id === activeTabId}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
