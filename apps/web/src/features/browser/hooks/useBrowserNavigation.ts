/**
 * useBrowserNavigation — binds <webview> navigation/title/console/shortcut DOM
 * listeners and exposes imperative navigation controls for a single BrowserTab.
 */

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { webviewManager, type WebviewElement } from "../webview-manager";
import {
  computeNavigatedTabUpdate,
  deriveTitleFromUrl,
  isBlankUrl,
  FOCUS_URL_BAR_EVENT,
  TOGGLE_INSPECT_MODE_EVENT,
  type BrowserTabState,
  type ConsoleLog,
} from "../types";

/** Electron webview console-message event levels (0=verbose, 1=info, 2=warning, 3=error). */
function levelFromWebviewEvent(level: number): ConsoleLog["level"] {
  if (level >= 3) return "error";
  if (level === 2) return "warn";
  if (level === 0) return "debug";
  return "info";
}

interface UseBrowserNavigationOptions {
  tabId: string;
  tabRef: MutableRefObject<BrowserTabState>;
  getWebview: () => WebviewElement | null;
  onUpdateTab: (tabId: string, updates: Partial<BrowserTabState>) => void;
  onAddLog: (tabId: string, level: ConsoleLog["level"], message: string) => void;
}

export function useBrowserNavigation({
  tabId,
  tabRef,
  getWebview,
  onUpdateTab,
  onAddLog,
}: UseBrowserNavigationOptions) {
  // Start false even for hydrated tabs — wait for `did-stop-loading` so the
  // guest is guaranteed attached before CDP emulation runs getWebContentsId().
  const [hasLoaded, setHasLoaded] = useState(false);
  const [completingLoad, setCompletingLoad] = useState(false);
  const completingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Suppress history push when navigation was triggered by back/forward.
  const suppressHistoryPushRef = useRef(false);
  const historyNavDeltaRef = useRef<-1 | 0 | 1>(0);

  useEffect(() => {
    const wv = getWebview();
    if (!wv) return;

    let didFailForCurrentNav = false;
    // Suppress loading indicators for the initial internal `about:blank` attach.
    let sawInitialBlank = false;

    const onStartLoading = () => {
      didFailForCurrentNav = false;
      if (completingTimerRef.current) clearTimeout(completingTimerRef.current);
      setCompletingLoad(false);
      if (!sawInitialBlank && isBlankUrl(tabRef.current.currentUrl)) return;
      onUpdateTab(tabId, { loading: true });
    };

    const onStopLoading = () => {
      if (didFailForCurrentNav) return;
      const url = wv.getURL();
      if (isBlankUrl(url)) {
        sawInitialBlank = true;
        onUpdateTab(tabId, { loading: false });
        return;
      }
      sawInitialBlank = true;
      setHasLoaded(true);
      setCompletingLoad(true);
      completingTimerRef.current = setTimeout(() => setCompletingLoad(false), 500);
      onUpdateTab(tabId, { loading: false, currentUrl: url, error: null });
      onAddLog(tabId, "info", `Page loaded: ${url}`);
    };

    const onFailLoad = (event: Event) => {
      const e = event as unknown as {
        errorCode: number;
        errorDescription: string;
        validatedURL: string;
        isMainFrame: boolean;
      };
      // Ignore subframe errors and user-aborted navigations (-3 = ABORTED)
      if (!e.isMainFrame || e.errorCode === -3) return;
      didFailForCurrentNav = true;
      if (completingTimerRef.current) clearTimeout(completingTimerRef.current);
      setCompletingLoad(false);
      setHasLoaded(true);
      const desc = e.errorDescription || "Page failed to load";
      onUpdateTab(tabId, {
        loading: false,
        error: desc,
        ...(e.validatedURL ? { url: e.validatedURL, currentUrl: e.validatedURL } : {}),
      });
      onAddLog(tabId, "error", `Page failed to load: ${desc}`);
    };

    const handleNavigated = (url: string) => {
      if (isBlankUrl(url)) return;
      if (suppressHistoryPushRef.current) {
        suppressHistoryPushRef.current = false;
        const current = tabRef.current;
        const delta = historyNavDeltaRef.current;
        historyNavDeltaRef.current = 0;
        const nextIndex = Math.max(
          0,
          Math.min(current.history.length - 1, current.historyIndex + delta)
        );
        onUpdateTab(tabId, {
          url,
          currentUrl: url,
          title: deriveTitleFromUrl(url),
          historyIndex: nextIndex,
        });
        return;
      }
      onUpdateTab(tabId, computeNavigatedTabUpdate(tabRef.current, url));
    };

    const onDidNavigate = (event: Event) => {
      handleNavigated((event as unknown as { url: string }).url);
    };
    const onDidNavigateInPage = (event: Event) => {
      const e = event as unknown as { url: string; isMainFrame: boolean };
      if (!e.isMainFrame) return;
      handleNavigated(e.url);
    };

    const onTitleUpdated = (event: Event) => {
      const e = event as unknown as { title: string };
      if (isBlankUrl(e.title)) return;
      onUpdateTab(tabId, { title: e.title });
    };

    const onConsoleMessage = (event: Event) => {
      const e = event as unknown as { level: number; message: string };
      onAddLog(tabId, levelFromWebviewEvent(e.level), e.message);
    };

    const onIpcMessage = (event: Event) => {
      const e = event as unknown as { channel: string; args: unknown[] };
      if (e.channel !== "shortcut") return;
      const shortcut = e.args[0];
      if (shortcut === "reload") {
        wv.reload();
      } else if (shortcut === "focus-url-bar") {
        window.dispatchEvent(new CustomEvent(FOCUS_URL_BAR_EVENT));
      } else if (shortcut === "toggle-inspect-mode") {
        window.dispatchEvent(new CustomEvent(TOGGLE_INSPECT_MODE_EVENT));
      }
    };

    wv.addEventListener("did-start-loading", onStartLoading);
    wv.addEventListener("did-stop-loading", onStopLoading);
    wv.addEventListener("did-fail-load", onFailLoad);
    wv.addEventListener("did-navigate", onDidNavigate);
    wv.addEventListener("did-navigate-in-page", onDidNavigateInPage);
    wv.addEventListener("page-title-updated", onTitleUpdated);
    wv.addEventListener("console-message", onConsoleMessage);
    wv.addEventListener("ipc-message", onIpcMessage);

    let cancelled = false;
    // Reconcile a retained guest's live loading/URL state when reattaching
    // after a workspace switch (events fired while unmounted were missed).
    try {
      const liveUrl = wv.getURL();
      const liveLoading = typeof wv.isLoading === "function" ? wv.isLoading() : undefined;
      const current = tabRef.current;
      const recordedHistoryUrl = current.history[current.historyIndex];
      const updates: Partial<BrowserTabState> = {};

      if (liveUrl && !isBlankUrl(liveUrl)) {
        sawInitialBlank = true;
        if (liveUrl !== current.currentUrl || liveUrl !== recordedHistoryUrl) {
          Object.assign(updates, computeNavigatedTabUpdate(current, liveUrl));
          const liveTitle = wv.getTitle();
          if (liveTitle && !isBlankUrl(liveTitle)) updates.title = liveTitle;
        }
        if (liveLoading === false) {
          queueMicrotask(() => {
            if (!cancelled) setHasLoaded(true);
          });
        }
      }
      if (liveLoading === false && current.loading) {
        updates.loading = false;
      } else if (liveLoading === true && !current.loading && liveUrl && !isBlankUrl(liveUrl)) {
        updates.loading = true;
      }
      if (Object.keys(updates).length > 0) {
        onUpdateTab(tabId, updates);
      }
    } catch {
      // Guest has not attached yet; normal lifecycle events will update state.
    }

    return () => {
      cancelled = true;
      wv.removeEventListener("did-start-loading", onStartLoading);
      wv.removeEventListener("did-stop-loading", onStopLoading);
      wv.removeEventListener("did-fail-load", onFailLoad);
      wv.removeEventListener("did-navigate", onDidNavigate);
      wv.removeEventListener("did-navigate-in-page", onDidNavigateInPage);
      wv.removeEventListener("page-title-updated", onTitleUpdated);
      wv.removeEventListener("console-message", onConsoleMessage);
      wv.removeEventListener("ipc-message", onIpcMessage);
    };
  }, [tabId, tabRef, onUpdateTab, onAddLog, getWebview]);

  useEffect(() => {
    return () => {
      if (completingTimerRef.current) clearTimeout(completingTimerRef.current);
    };
  }, []);

  const navigateToUrl = useCallback(
    (url: string) => {
      const wv = getWebview();
      if (!wv) return;
      // Explicit user navigation relinquishes agent ownership so future BrowserShow
      // calls will not overwrite the page the person navigated to manually.
      onUpdateTab(tabId, { loopbackLocked: false, agentShown: false });
      void webviewManager.clearAutoHandoffLock(tabId).then(() => {
        wv.loadURL(url).catch((err: unknown) => {
          onAddLog(tabId, "error", `Navigation failed: ${String(err)}`);
        });
      });
    },
    [getWebview, tabId, onAddLog, onUpdateTab]
  );

  const goBack = useCallback(() => {
    const wv = getWebview();
    if (!wv || !wv.canGoBack()) return;
    onUpdateTab(tabId, { loopbackLocked: false, agentShown: false });
    void webviewManager.clearAutoHandoffLock(tabId).then(() => {
      suppressHistoryPushRef.current = true;
      historyNavDeltaRef.current = -1;
      wv.goBack();
    });
  }, [getWebview, tabId, onUpdateTab]);

  const goForward = useCallback(() => {
    const wv = getWebview();
    if (!wv || !wv.canGoForward()) return;
    onUpdateTab(tabId, { loopbackLocked: false, agentShown: false });
    void webviewManager.clearAutoHandoffLock(tabId).then(() => {
      suppressHistoryPushRef.current = true;
      historyNavDeltaRef.current = 1;
      wv.goForward();
    });
  }, [getWebview, tabId, onUpdateTab]);

  const reload = useCallback(() => {
    getWebview()?.reload();
  }, [getWebview]);

  return {
    hasLoaded,
    completingLoad,
    navigateToUrl,
    goBack,
    goForward,
    reload,
  };
}
