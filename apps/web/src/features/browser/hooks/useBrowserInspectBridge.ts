/**
 * useBrowserInspectBridge — lazily injects inspect-mode.js only when Inspect
 * Mode is activated, and receives selection events over Electron's push-based
 * `ipc-message` ("inspect") channel instead of polling with executeJavaScript.
 */

import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import { match } from "ts-pattern";
import { getErrorMessage } from "@shared/lib/errors";
import {
  INSPECT_MODE_DISABLE,
  INSPECT_MODE_ENABLE,
  INSPECT_MODE_HIDE_OVERLAYS,
  INSPECT_MODE_SETUP,
  INSPECT_MODE_SHOW_OVERLAYS,
  INSPECT_MODE_VERIFY,
  buildInspectModeClearSelection,
} from "../automation/inspect-mode";
import type { BrowserTabState, ConsoleLog, ElementSelectedEvent } from "../types";
import type { WebviewElement } from "../webview-manager";

interface UseBrowserInspectBridgeOptions {
  tabId: string;
  tabRef: MutableRefObject<BrowserTabState>;
  getWebview: () => WebviewElement | null;
  onUpdateTab: (tabId: string, updates: Partial<BrowserTabState>) => void;
  onAddLog: (tabId: string, level: ConsoleLog["level"], message: string) => void;
  onElementSelected?: (tabId: string, event: ElementSelectedEvent) => void;
}

export function useBrowserInspectBridge({
  tabId,
  tabRef,
  getWebview,
  onUpdateTab,
  onAddLog,
  onElementSelected,
}: UseBrowserInspectBridgeOptions) {
  const automationInjectedRef = useRef(false);
  const onElementSelectedRef = useRef(onElementSelected);
  useEffect(() => {
    onElementSelectedRef.current = onElementSelected;
  }, [onElementSelected]);

  // Reset injection flag whenever a new navigation starts; inspect-mode.js is
  // NOT re-injected automatically — it loads lazily if/when Inspect Mode is used.
  useEffect(() => {
    const wv = getWebview();
    if (!wv) return;

    const onStart = () => {
      automationInjectedRef.current = false;
      onUpdateTab(tabId, { injected: false, injectionFailed: false, selectorActive: false });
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

    wv.addEventListener("did-start-loading", onStart);
    wv.addEventListener("ipc-message", onIpcMessage);
    return () => {
      wv.removeEventListener("did-start-loading", onStart);
      wv.removeEventListener("ipc-message", onIpcMessage);
    };
  }, [getWebview, tabId, tabRef, onUpdateTab]);

  const injectAutomation = useCallback(async (): Promise<boolean> => {
    const wv = getWebview();
    if (!wv) return false;
    if (automationInjectedRef.current) return true;
    try {
      await wv.executeJavaScript(INSPECT_MODE_SETUP);
      const rawStatus = await wv.executeJavaScript(INSPECT_MODE_VERIFY);
      const status =
        typeof rawStatus === "string" ? (JSON.parse(rawStatus) as Record<string, boolean>) : null;
      if (!status || !status.deusInspect || !status.hasControls) {
        onAddLog(tabId, "error", `Inspect mode setup incomplete: ${JSON.stringify(status)}`);
        onUpdateTab(tabId, { injectionFailed: true });
        return false;
      }
      automationInjectedRef.current = true;
      onUpdateTab(tabId, { injected: true, injectionFailed: false });
      onAddLog(tabId, "info", "Inspect mode script injected");
      return true;
    } catch (err) {
      onAddLog(tabId, "error", `Injection failed: ${getErrorMessage(err)}`);
      onUpdateTab(tabId, { injectionFailed: true });
      return false;
    }
  }, [getWebview, tabId, onUpdateTab, onAddLog]);

  const setElementSelectorActive = useCallback(
    async (active: boolean) => {
      const wv = getWebview();
      if (!wv) return;
      if (active && !automationInjectedRef.current) {
        const ok = await injectAutomation();
        if (!ok) return;
      }
      if (tabRef.current.selectorActive === active) return;
      try {
        await wv.executeJavaScript(active ? INSPECT_MODE_ENABLE : INSPECT_MODE_DISABLE);
        onAddLog(tabId, "info", active ? "Inspect mode activated" : "Inspect mode deactivated");
        onUpdateTab(tabId, { selectorActive: active });
      } catch (err) {
        onAddLog(tabId, "error", `Inspect mode toggle failed: ${getErrorMessage(err)}`);
      }
    },
    [getWebview, tabId, tabRef, injectAutomation, onUpdateTab, onAddLog]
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
    injectAutomation,
    setElementSelectorActive,
    toggleElementSelector,
    setInspectOverlaysVisible,
    clearInspectSelection,
  };
}
