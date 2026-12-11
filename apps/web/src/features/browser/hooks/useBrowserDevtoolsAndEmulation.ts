/**
 * useBrowserDevtoolsAndEmulation — manages CDP mobile viewport emulation and
 * lazily allocated docked DevTools <webview> open/close for one BrowserTab.
 */

import { useCallback, useEffect, useRef } from "react";
import {
  clearEmulation,
  closeDevtools as closeDevtoolsMain,
  openDevtools as openDevtoolsMain,
  setEmulation,
} from "@/platform/native/browser-views";
import {
  MOBILE_PREVIEW_DPR,
  MOBILE_PREVIEW_HEIGHT,
  MOBILE_PREVIEW_WIDTH,
  type BrowserTabState,
  type ConsoleLog,
} from "../types";
import type { WebviewElement } from "../webview-manager";

const DEVTOOLS_ATTACH_TIMEOUT_MS = 2_000;

/** Wait for a freshly created companion DevTools <webview> to attach and expose its webContentsId. */
async function waitForWebContentsId(wv: WebviewElement): Promise<number | undefined> {
  try {
    return wv.getWebContentsId();
  } catch {
    // Guest not attached yet — wait briefly for its first dom-ready event.
  }

  return new Promise<number | undefined>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      wv.removeEventListener("dom-ready", onReady);
      try {
        resolve(wv.getWebContentsId());
      } catch {
        resolve(undefined);
      }
    };
    const onReady = () => finish();
    const timer = setTimeout(finish, DEVTOOLS_ATTACH_TIMEOUT_MS);
    wv.addEventListener("dom-ready", onReady, { once: true });
  });
}

interface UseBrowserDevtoolsAndEmulationOptions {
  tabId: string;
  isMobileView: boolean;
  hasLoaded: boolean;
  getWebview: () => WebviewElement | null;
  getDevtoolsWebview: () => WebviewElement | null;
  onUpdateTab: (tabId: string, updates: Partial<BrowserTabState>) => void;
  onAddLog: (tabId: string, level: ConsoleLog["level"], message: string) => void;
}

export function useBrowserDevtoolsAndEmulation({
  tabId,
  isMobileView,
  hasLoaded,
  getWebview,
  getDevtoolsWebview,
  onUpdateTab,
  onAddLog,
}: UseBrowserDevtoolsAndEmulationOptions) {
  // Incremented by each open/close request so a superseding close cancels any
  // pending open waiting for the lazily created DevTools <webview> to attach.
  const devtoolsRequestRef = useRef(0);
  // Desktop mode → no CDP override (responsive CSS sees natural panel width).
  // Mobile mode → CDP override at 390×852 with mobile UA, touch, DPR 3.
  useEffect(() => {
    if (!hasLoaded) return;
    const wv = getWebview();
    if (!wv) return;

    let cancelled = false;
    (async () => {
      let webContentsId: number;
      try {
        webContentsId = wv.getWebContentsId();
      } catch {
        return;
      }
      if (cancelled) return;

      if (!isMobileView) {
        await clearEmulation(webContentsId);
        return;
      }

      await setEmulation({
        webContentsId,
        width: MOBILE_PREVIEW_WIDTH,
        height: MOBILE_PREVIEW_HEIGHT,
        deviceScaleFactor: MOBILE_PREVIEW_DPR,
        mobile: true,
        scale: 1,
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [isMobileView, hasLoaded, getWebview]);

  const openDevtools = useCallback(async () => {
    const requestId = ++devtoolsRequestRef.current;
    const wv = getWebview();
    if (!wv) return;
    let webContentsId: number;
    try {
      webContentsId = wv.getWebContentsId();
    } catch {
      wv.openDevTools();
      onUpdateTab(tabId, { devtoolsOpen: true });
      return;
    }

    // Flip state first so the lazily created DevTools <webview> mounts and
    // sizes to full docked bounds before Electron loads the DevTools UI.
    onUpdateTab(tabId, { devtoolsOpen: true });
    let dtWv = getDevtoolsWebview();
    for (let attempt = 0; !dtWv && attempt < 20; attempt++) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 25);
        requestAnimationFrame(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (requestId !== devtoolsRequestRef.current) return;
      dtWv = getDevtoolsWebview();
    }
    const devtoolsWebContentsId = dtWv ? await waitForWebContentsId(dtWv) : undefined;
    if (requestId !== devtoolsRequestRef.current) return;
    const result = await openDevtoolsMain(webContentsId, { devtoolsWebContentsId });
    if (requestId !== devtoolsRequestRef.current) return;
    if (!result.success) {
      onAddLog(tabId, "error", `Open devtools failed: ${result.error ?? "unknown"}`);
      onUpdateTab(tabId, { devtoolsOpen: false });
    }
  }, [getWebview, getDevtoolsWebview, tabId, onUpdateTab, onAddLog]);

  const closeDevtools = useCallback(async () => {
    devtoolsRequestRef.current++;
    const wv = getWebview();
    if (!wv) {
      onUpdateTab(tabId, { devtoolsOpen: false });
      return;
    }
    let webContentsId: number;
    try {
      webContentsId = wv.getWebContentsId();
    } catch {
      wv.closeDevTools();
      onUpdateTab(tabId, { devtoolsOpen: false });
      return;
    }
    const result = await closeDevtoolsMain(webContentsId);
    if (!result.success) {
      onAddLog(tabId, "error", `Close devtools failed: ${result.error ?? "unknown"}`);
      return;
    }
    onUpdateTab(tabId, { devtoolsOpen: false });
  }, [getWebview, tabId, onUpdateTab, onAddLog]);

  return { openDevtools, closeDevtools };
}
