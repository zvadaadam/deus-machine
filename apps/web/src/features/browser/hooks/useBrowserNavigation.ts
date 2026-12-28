/**
 * useBrowserNavigation — binds <webview> navigation/title/shortcut DOM
 * listeners and exposes imperative navigation controls for a single BrowserTab.
 */

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { webviewManager, type WebviewElement } from "../webview-manager";
import {
  computeNavigatedTabUpdate,
  BLANK_URL,
  isBlankUrl,
  FOCUS_URL_BAR_EVENT,
  TOGGLE_INSPECT_MODE_EVENT,
  type BrowserTabState,
} from "../types";

function readHistoryFlags(wv: WebviewElement): { canGoBack: boolean; canGoForward: boolean } {
  try {
    return {
      canGoBack: typeof wv.canGoBack === "function" ? wv.canGoBack() : false,
      canGoForward: typeof wv.canGoForward === "function" ? wv.canGoForward() : false,
    };
  } catch {
    return { canGoBack: false, canGoForward: false };
  }
}

interface UseBrowserNavigationOptions {
  tabId: string;
  tabRef: MutableRefObject<BrowserTabState>;
  getWebview: () => WebviewElement | null;
  onUpdateTab: (tabId: string, updates: Partial<BrowserTabState>) => void;
}

export function useBrowserNavigation({
  tabId,
  tabRef,
  getWebview,
  onUpdateTab,
}: UseBrowserNavigationOptions) {
  // Start false even for hydrated tabs — wait for `did-stop-loading` so the
  // guest is guaranteed attached before CDP emulation runs getWebContentsId().
  const [hasLoaded, setHasLoaded] = useState(false);
  const [completingLoad, setCompletingLoad] = useState(false);
  const completingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const wv = getWebview();
    if (!wv) return;

    let didFailForCurrentNav = false;
    // Suppress loading indicators for the initial internal `about:blank` attach.
    let sawInitialBlank = false;

    // Leave a fresh tab's draft alone. Returning to blank replaces the previous site.
    const blankUpdate = (url: string) =>
      url === BLANK_URL && !isBlankUrl(tabRef.current.currentUrl)
        ? { ...computeNavigatedTabUpdate(tabRef.current, ""), ...readHistoryFlags(wv), error: null }
        : null;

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
        onUpdateTab(tabId, { loading: false, ...blankUpdate(url) });
        return;
      }
      sawInitialBlank = true;
      setHasLoaded(true);
      setCompletingLoad(true);
      completingTimerRef.current = setTimeout(() => setCompletingLoad(false), 500);
      onUpdateTab(tabId, { loading: false, currentUrl: url, error: null });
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
    };

    const handleNavigated = (url: string, sameDocument = false) => {
      const updates = isBlankUrl(url)
        ? blankUpdate(url)
        : {
            ...computeNavigatedTabUpdate(tabRef.current, url, sameDocument),
            ...readHistoryFlags(wv),
          };
      if (updates) onUpdateTab(tabId, updates);
    };

    const onDidNavigate = (event: Event) => {
      handleNavigated((event as unknown as { url: string }).url);
    };
    const onDidNavigateInPage = (event: Event) => {
      const e = event as unknown as { url: string; isMainFrame: boolean };
      if (!e.isMainFrame) return;
      handleNavigated(e.url, true);
    };

    const onTitleUpdated = (event: Event) => {
      const e = event as unknown as { title: string };
      if (isBlankUrl(e.title)) return;
      onUpdateTab(tabId, { title: e.title });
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
    wv.addEventListener("ipc-message", onIpcMessage);

    let cancelled = false;
    // Reconcile a retained guest's live loading/URL/history state when reattaching
    // after a workspace switch (events fired while unmounted were missed).
    try {
      const liveUrl = wv.getURL();
      const liveLoading = typeof wv.isLoading === "function" ? wv.isLoading() : undefined;
      const current = tabRef.current;
      const updates: Partial<BrowserTabState> = blankUpdate(liveUrl) ?? {};

      if (liveUrl && liveLoading === false) sawInitialBlank = true;
      if (liveUrl && !isBlankUrl(liveUrl)) {
        sawInitialBlank = true;
        if (liveUrl !== current.currentUrl) {
          Object.assign(updates, computeNavigatedTabUpdate(current, liveUrl));
          const liveTitle = wv.getTitle();
          if (liveTitle && !isBlankUrl(liveTitle)) updates.title = liveTitle;
        }
        const historyFlags = readHistoryFlags(wv);
        if (historyFlags.canGoBack !== current.canGoBack) {
          updates.canGoBack = historyFlags.canGoBack;
        }
        if (historyFlags.canGoForward !== current.canGoForward) {
          updates.canGoForward = historyFlags.canGoForward;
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
      wv.removeEventListener("ipc-message", onIpcMessage);
    };
  }, [tabId, tabRef, onUpdateTab, getWebview]);

  useEffect(() => {
    return () => {
      if (completingTimerRef.current) clearTimeout(completingTimerRef.current);
    };
  }, []);

  const navigateToUrl = useCallback(
    (url: string) => {
      // Explicit user navigation relinquishes agent ownership so future BrowserShow
      // calls will not overwrite the page the person navigated to manually.
      onUpdateTab(tabId, { agentShown: false });
      webviewManager.navigate(tabId, url);
    },
    [tabId, onUpdateTab]
  );

  const goBack = useCallback(() => {
    const wv = getWebview();
    if (!wv || !wv.canGoBack()) return;
    onUpdateTab(tabId, { agentShown: false });
    wv.goBack();
  }, [getWebview, tabId, onUpdateTab]);

  const goForward = useCallback(() => {
    const wv = getWebview();
    if (!wv || !wv.canGoForward()) return;
    onUpdateTab(tabId, { agentShown: false });
    wv.goForward();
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
