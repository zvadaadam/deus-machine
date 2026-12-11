/**
 * BrowserTab — single tab rendered via Electron's <webview> HTML element.
 *
 * The <webview> lives in document.body (WebviewManager) and is positioned over
 * a placeholder <div> measured by useBrowserLayout + useWebview. Navigation,
 * DevTools/emulation, and lazy inspect-mode messaging are delegated to focused
 * hooks so this component owns composition and overlay rendering only.
 */

import { forwardRef, useCallback, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { AlertCircle, Loader2 } from "lucide-react";
import { cn } from "@/shared/lib/utils";
import { Button } from "@/components/ui/button";
import { getErrorMessage } from "@shared/lib/errors";
import { useWebview } from "../hooks/useWebview";
import { useBrowserLayout } from "../hooks/useBrowserLayout";
import { useBrowserNavigation } from "../hooks/useBrowserNavigation";
import { useBrowserDevtoolsAndEmulation } from "../hooks/useBrowserDevtoolsAndEmulation";
import { useBrowserInspectBridge } from "../hooks/useBrowserInspectBridge";
import { devtoolsWebviewId, disposeBrowserTab } from "../browserTabLifecycle";
import {
  BLANK_URL,
  isBlankUrl,
  type BrowserTabHandle,
  type BrowserTabState,
  type ConsoleLog,
  type ElementSelectedEvent,
} from "../types";
import { BrowserEmptyState } from "./BrowserEmptyState";

export { disposeBrowserTab };

interface BrowserTabProps {
  tab: BrowserTabState;
  workspaceId?: string;
  onUpdateTab: (tabId: string, updates: Partial<BrowserTabState>) => void;
  onAddLog: (tabId: string, level: ConsoleLog["level"], message: string) => void;
  visible: boolean;
  onElementSelected?: (tabId: string, event: ElementSelectedEvent) => void;
}

export const BrowserTab = forwardRef<BrowserTabHandle, BrowserTabProps>(function BrowserTab(
  { tab, workspaceId, onUpdateTab, onAddLog, visible, onElementSelected },
  ref
) {
  const tabId = tab.id;
  const initialUrl = tab.currentUrl || BLANK_URL;
  const devtoolsOpen = !!tab.devtoolsOpen;

  const { panelContainerRef, pageBounds, devtoolsBounds, getWebviewBounds } = useBrowserLayout(
    tab.isMobileView,
    devtoolsOpen
  );

  const handleAutoHandoffUnlock = useCallback(() => {
    onUpdateTab(tabId, { loopbackLocked: false });
  }, [onUpdateTab, tabId]);

  const isOnEmptyState = isBlankUrl(tab.currentUrl) && !tab.loading && !tab.error;
  const { getWebview } = useWebview({
    id: tabId,
    initialUrl,
    bounds: pageBounds,
    isVisible: visible && !isOnEmptyState,
    autoHandoffLocked: !!tab.loopbackLocked,
    onAutoHandoffUnlock: handleAutoHandoffUnlock,
  });

  // Companion <webview> for docked DevTools — lazily allocated ONLY once
  // DevTools is opened so normal tabs and CloudPreviewPanel never spawn a
  // second hidden guest in document.body.
  const { getWebview: getDevtoolsWebview } = useWebview({
    id: devtoolsWebviewId(tabId),
    initialUrl: BLANK_URL,
    bounds: devtoolsBounds,
    isVisible: visible && devtoolsOpen,
    enabled: devtoolsOpen,
  });

  const tabRef = useRef(tab);
  useLayoutEffect(() => {
    tabRef.current = tab;
  }, [tab]);

  const { hasLoaded, completingLoad, navigateToUrl, goBack, goForward, reload } =
    useBrowserNavigation({
      tabId,
      tabRef,
      getWebview,
      onUpdateTab,
      onAddLog,
    });

  const { openDevtools, closeDevtools } = useBrowserDevtoolsAndEmulation({
    tabId,
    isMobileView: tab.isMobileView,
    hasLoaded,
    getWebview,
    getDevtoolsWebview,
    onUpdateTab,
    onAddLog,
  });

  const {
    injectAutomation,
    setElementSelectorActive,
    toggleElementSelector,
    setInspectOverlaysVisible,
    clearInspectSelection,
  } = useBrowserInspectBridge({
    tabId,
    tabRef,
    getWebview,
    onUpdateTab,
    onAddLog,
    onElementSelected,
  });

  const captureScreenshot = useCallback(
    async (rect?: {
      x: number;
      y: number;
      width: number;
      height: number;
    }): Promise<string | null> => {
      const wv = getWebview();
      if (!wv) return null;
      try {
        const image = rect ? await wv.capturePage(rect) : await wv.capturePage();
        return image.toDataURL();
      } catch (err) {
        onAddLog(tabId, "error", `Screenshot failed: ${getErrorMessage(err)}`);
        return null;
      }
    },
    [getWebview, tabId, onAddLog]
  );

  useImperativeHandle(
    ref,
    () => ({
      navigateToUrl,
      goBack,
      goForward,
      reload,
      injectAutomation,
      toggleElementSelector,
      setElementSelectorActive,
      captureScreenshot,
      setInspectOverlaysVisible,
      clearInspectSelection,
      getWebviewBounds,
      openDevtools,
      closeDevtools,
    }),
    [
      navigateToUrl,
      goBack,
      goForward,
      reload,
      injectAutomation,
      toggleElementSelector,
      setElementSelectorActive,
      captureScreenshot,
      setInspectOverlaysVisible,
      clearInspectSelection,
      getWebviewBounds,
      openDevtools,
      closeDevtools,
    ]
  );

  return (
    <div
      ref={panelContainerRef}
      className="relative h-full min-h-0 w-full min-w-0 overflow-hidden [grid-area:1/1]"
    >
      {/* Top loading bar */}
      {visible && (tab.loading || completingLoad) && (
        <div
          className={cn(
            "bg-primary pointer-events-none absolute inset-x-0 top-0 z-20 h-[2px] origin-left",
            tab.loading
              ? "motion-safe:animate-[browser-loading_8s_cubic-bezier(.19,1,.22,1)_forwards]"
              : "motion-safe:animate-[browser-loading-complete_0.4s_ease-out_forwards] motion-reduce:animate-[fadeOut_var(--tempo-fast-exit)_var(--tempo-ease)_forwards]"
          )}
        />
      )}

      {/* Empty state — shown whenever the tab has no real URL loaded. */}
      {visible && isOnEmptyState && (
        <BrowserEmptyState onOpen={navigateToUrl} workspaceId={workspaceId} />
      )}

      {/* Loading overlay during first page load */}
      {visible && tab.loading && !hasLoaded && (
        <div className="vibrancy-bg pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
          <Loader2 className="text-primary h-8 w-8 animate-spin" />
        </div>
      )}

      {/* Error overlay */}
      {visible && tab.error && (
        <div className="vibrancy-bg absolute inset-0 z-10 flex items-center justify-center">
          <div className="max-w-sm p-8 text-center">
            <div className="bg-destructive/10 mx-auto mb-4 flex h-10 w-10 items-center justify-center rounded-xl">
              <AlertCircle className="text-destructive h-5 w-5" />
            </div>
            <h3 className="mb-1 text-sm font-semibold">Unable to Load Page</h3>
            <p className="text-muted-foreground mb-4 text-xs">{tab.error}</p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                onUpdateTab(tabId, { error: null });
                if (tab.currentUrl) navigateToUrl(tab.currentUrl);
              }}
            >
              Try Again
            </Button>
          </div>
        </div>
      )}
    </div>
  );
});
