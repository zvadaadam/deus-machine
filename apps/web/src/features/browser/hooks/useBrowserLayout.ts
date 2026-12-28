/**
 * useBrowserLayout — measures the tab's placeholder container and computes the
 * page and docked-DevTools bounds (desktop fill vs centered mobile preview).
 */

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { webviewManager } from "../webview-manager";
import type { Bounds } from "../webview-placement";
import { MOBILE_PREVIEW_WIDTH } from "../types";

// Splitter guard: react-resizable-panels' ResizableHandle has a 6px hit zone
// extending into each adjacent panel. Reserve 6px on each horizontal edge so
// the position:fixed <webview> does not capture splitter pointer events.
const SPLITTER_GUARD = 6;
// DevTools docks into the bottom 40% of the panel — page shrinks to 60%.
const DEVTOOLS_SPLIT = 0.4;

export function useBrowserLayout(isMobileView: boolean, devtoolsOpen: boolean) {
  const panelContainerRef = useRef<HTMLDivElement | null>(null);
  const [panelRect, setPanelRect] = useState<Bounds | null>(null);

  useLayoutEffect(() => {
    const el = panelContainerRef.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      // Whole pixels, or a page's size would depend on where in the window it is.
      const [x, y, width, height] = [r.x, r.y, r.width, r.height].map(Math.round);
      setPanelRect({ x, y, width, height });
      webviewManager.setPaneSize({ width: width - SPLITTER_GUARD * 2, height });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, []);

  const { pageBounds, devtoolsBounds } = useMemo<{
    pageBounds: Bounds | null;
    devtoolsBounds: Bounds | null;
  }>(() => {
    if (!panelRect) return { pageBounds: null, devtoolsBounds: null };
    const available = Math.max(0, panelRect.width - SPLITTER_GUARD * 2);
    const w = isMobileView ? Math.min(MOBILE_PREVIEW_WIDTH, available) : available;
    const x = panelRect.x + (panelRect.width - w) / 2;
    if (!devtoolsOpen) {
      return {
        pageBounds: { x, y: panelRect.y, width: w, height: panelRect.height },
        devtoolsBounds: null,
      };
    }
    const dtHeight = Math.floor(panelRect.height * DEVTOOLS_SPLIT);
    const pageHeight = panelRect.height - dtHeight;
    return {
      // DevTools docks full-width regardless of whether the page is in mobile preview.
      pageBounds: { x, y: panelRect.y, width: w, height: pageHeight },
      devtoolsBounds: {
        x: panelRect.x + SPLITTER_GUARD,
        y: panelRect.y + pageHeight,
        width: Math.max(0, panelRect.width - SPLITTER_GUARD * 2),
        height: dtHeight,
      },
    };
  }, [panelRect, isMobileView, devtoolsOpen]);

  const pageBoundsRef = useRef<Bounds | null>(null);
  useLayoutEffect(() => {
    pageBoundsRef.current = pageBounds;
  }, [pageBounds]);

  const getWebviewBounds = useCallback((): Bounds | null => pageBoundsRef.current, []);

  return {
    panelContainerRef,
    pageBounds,
    devtoolsBounds,
    getWebviewBounds,
  };
}
