/**
 * useBrowserInspectBridge — lazily loads inspect-mode.js only when Inspect
 * Mode is activated, and receives selection events over Electron's push-based
 * `ipc-message` ("inspect") channel instead of polling with executeJavaScript.
 */

import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import { match } from "ts-pattern";
import {
  INSPECT_MODE_DISABLE,
  INSPECT_MODE_ENABLE,
  INSPECT_MODE_HIDE_OVERLAYS,
  INSPECT_MODE_SETUP,
  INSPECT_MODE_SHOW_OVERLAYS,
  INSPECT_MODE_VERIFY,
  buildInspectModeClearSelection,
} from "../inspect/inspect-mode";
import type { BrowserTabState, ElementSelectedEvent } from "../types";
import type { WebviewElement } from "../webview-manager";

interface UseBrowserInspectBridgeOptions {
  tabId: string;
  tabRef: MutableRefObject<BrowserTabState>;
  getWebview: () => WebviewElement | null;
  onUpdateTab: (tabId: string, updates: Partial<BrowserTabState>) => void;
  onElementSelected?: (tabId: string, event: ElementSelectedEvent) => void;
}

export function useBrowserInspectBridge({
  tabId,
  tabRef,
  getWebview,
  onUpdateTab,
  onElementSelected,
}: UseBrowserInspectBridgeOptions) {
  const inspectScriptLoadedRef = useRef(false);
  const onElementSelectedRef = useRef(onElementSelected);
  useEffect(() => {
    onElementSelectedRef.current = onElementSelected;
  }, [onElementSelected]);

  // The inspector's state ends with its document. A load that is cancelled leaves the old
  // document, and its inspector, in place; inspect-mode.js loads again only when asked for.
  useEffect(() => {
    const wv = getWebview();
    if (!wv) return;

    const onNavigate = () => {
      inspectScriptLoadedRef.current = false;
      onUpdateTab(tabId, {
        inspectScriptLoaded: false,
        inspectScriptFailed: false,
        selectorActive: false,
      });
    };

    const onIpcMessage = (event: Event) => {
      const e = event as unknown as { channel: string; args: unknown[] };
      if (e.channel !== "inspect" || !tabRef.current.selectorActive) return;
      const evt = e.args[0] as { type?: unknown; data?: Record<string, unknown> } | undefined;
      if (!evt || typeof evt.type !== "string" || !evt.data) return;
      const data = evt.data;

      match(evt.type)
        .with("element-event", () => {
          const kind = data.type;
          if (kind !== "element-selected" && kind !== "area-selected") return;
          const el = data.element as { rect?: Record<string, unknown> } | undefined;
          if (kind === "element-selected" || el !== undefined) {
            const rect = el?.rect;
            if (
              !rect ||
              typeof rect.left !== "number" ||
              typeof rect.top !== "number" ||
              typeof rect.width !== "number" ||
              typeof rect.height !== "number"
            ) {
              return;
            }
          }
          onElementSelectedRef.current?.(tabId, data as unknown as ElementSelectedEvent);
        })
        .with("selection-mode", () => {
          const modeData = data as { active: boolean };
          onUpdateTab(tabId, { selectorActive: Boolean(modeData.active) });
        })
        .otherwise(() => {});
    };

    wv.addEventListener("did-navigate", onNavigate);
    wv.addEventListener("ipc-message", onIpcMessage);
    return () => {
      wv.removeEventListener("did-navigate", onNavigate);
      wv.removeEventListener("ipc-message", onIpcMessage);
    };
  }, [getWebview, tabId, tabRef, onUpdateTab]);

  const loadInspectScript = useCallback(async (): Promise<boolean> => {
    const wv = getWebview();
    if (!wv) return false;
    if (inspectScriptLoadedRef.current) return true;
    try {
      await wv.executeJavaScript(INSPECT_MODE_SETUP);
      const rawStatus = await wv.executeJavaScript(INSPECT_MODE_VERIFY);
      const status =
        typeof rawStatus === "string" ? (JSON.parse(rawStatus) as Record<string, boolean>) : null;
      if (!status || !status.deusInspect || !status.hasControls) {
        onUpdateTab(tabId, { inspectScriptFailed: true });
        return false;
      }
      inspectScriptLoadedRef.current = true;
      onUpdateTab(tabId, { inspectScriptLoaded: true, inspectScriptFailed: false });
      return true;
    } catch {
      onUpdateTab(tabId, { inspectScriptFailed: true });
      return false;
    }
  }, [getWebview, tabId, onUpdateTab]);

  const setElementSelectorActive = useCallback(
    async (active: boolean) => {
      const wv = getWebview();
      if (!wv) return;
      if (active && !inspectScriptLoadedRef.current) {
        const ok = await loadInspectScript();
        if (!ok) return;
      }
      if (tabRef.current.selectorActive === active) return;
      try {
        await wv.executeJavaScript(active ? INSPECT_MODE_ENABLE : INSPECT_MODE_DISABLE);
        onUpdateTab(tabId, { selectorActive: active });
      } catch {
        // Best-effort during mid-nav transitions.
      }
    },
    [getWebview, tabId, tabRef, loadInspectScript, onUpdateTab]
  );

  const toggleElementSelector = useCallback(async () => {
    await setElementSelectorActive(!tabRef.current.selectorActive);
  }, [setElementSelectorActive, tabRef]);

  const setInspectOverlaysVisible = useCallback(
    async (visible: boolean): Promise<void> => {
      const wv = getWebview();
      if (!wv) return;
      try {
        await wv.executeJavaScript(
          visible ? INSPECT_MODE_SHOW_OVERLAYS : INSPECT_MODE_HIDE_OVERLAYS
        );
      } catch {
        // Best-effort during mid-nav transitions.
      }
    },
    [getWebview]
  );

  const clearInspectSelection = useCallback(
    async (expectedSelectionKey?: string): Promise<void> => {
      const wv = getWebview();
      if (!wv) return;
      try {
        await wv.executeJavaScript(buildInspectModeClearSelection(expectedSelectionKey));
      } catch {
        // Best-effort during mid-nav transitions.
      }
    },
    [getWebview]
  );

  return {
    loadInspectScript,
    setElementSelectorActive,
    toggleElementSelector,
    setInspectOverlaysVisible,
    clearInspectSelection,
  };
}
