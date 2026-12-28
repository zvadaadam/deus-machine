/**
 * useWebview — declaratively sync a <webview> instance to React-owned state.
 *
 * Caller computes the target bounds from its own layout (ResizeObserver on
 * a panel container, viewport emulation math, etc.) and passes them in.
 * When `enabled` is false (e.g. an unopened docked DevTools host), no
 * <webview> element is created in document.body until `enabled` flips true.
 */
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { type WebviewElement, type WebviewInstance, webviewManager } from "../webview-manager";
import type { Bounds } from "../webview-placement";

interface UseWebviewOptions {
  /** Stable id — usually the tab id. Reused across re-renders. */
  id: string;
  /** URL used on first instantiation only. Later navigation goes through
   *  the returned webview element's imperative API (loadURL, goBack, …). */
  initialUrl: string;
  /** Target bounds for the <webview> container, or null while the caller
   *  has no layout yet (e.g. before first ResizeObserver fire). */
  bounds: Bounds | null;
  /** Whether the panel hosting this tab is currently visible. */
  isVisible: boolean;
  /** Lazily defer <webview> creation until true (default: true). */
  enabled?: boolean;
}

interface UseWebviewResult {
  /** Imperative access to the <webview> element. Stable across re-renders. */
  getWebview: () => WebviewElement | null;
}

export function useWebview({
  id,
  initialUrl,
  bounds,
  isVisible,
  enabled = true,
}: UseWebviewOptions): UseWebviewResult {
  const instanceRef = useRef<WebviewInstance | null>(null);
  const initialRef = useRef({ id, initialUrl });

  // Lazily instantiate on commit once enabled, then sync bounds/visibility
  // synchronously before paint.
  useLayoutEffect(() => {
    if (enabled && instanceRef.current === null) {
      const init = initialRef.current;
      instanceRef.current = webviewManager.getOrCreate(init.id, init.initialUrl);
    }
    instanceRef.current?.sync({ bounds, isVisible });
  }, [enabled, bounds, isVisible]);

  // Detach on unmount. The instance stays alive in the manager so tab switches
  // don't tear down the guest page; explicit disposal happens via
  // `disposeBrowserTab(id)` from close-tab handlers.
  useEffect(() => {
    return () => instanceRef.current?.detach();
  }, []);

  const getWebview = useCallback<() => WebviewElement | null>(
    () => instanceRef.current?.webview ?? null,
    []
  );

  return { getWebview };
}
