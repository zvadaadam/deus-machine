/**
 * useBrowserInspection — manages element-inspect mode, keyboard shortcuts,
 * overlay bounds tracking, and submitting inspected elements + screenshots
 * to the active chat composer.
 */

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";
import {
  composerTarget,
  sessionComposerActions,
} from "@/features/session/store/sessionComposerStore";
import { attachScreenshotToComposer } from "../lib/attachScreenshotToComposer";
import {
  TOGGLE_INSPECT_MODE_EVENT,
  type BrowserTabHandle,
  type BrowserTabState,
  type ElementSelectedEvent,
} from "../types";
import type { Bounds } from "../webview-placement";

const INSPECT_SCREENSHOT_PADDING = 24;

interface PendingInspection {
  id: number;
  event: ElementSelectedEvent;
  tabId: string;
  boundsAtSelection: Bounds | null;
}

export function isInspectShortcut(
  e: Pick<KeyboardEvent, "repeat" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "key">
): boolean {
  return (
    !e.repeat && (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "d"
  );
}

export function serializeInspectionRecord(
  record: Record<string, string> | undefined,
  separator: string
): string | undefined {
  if (!record) return undefined;
  return Object.entries(record)
    .map(([key, value]) => `${key}${separator}${value}`)
    .join("; ");
}

export function getInspectionScreenshotRect(rect: {
  left: number;
  top: number;
  width: number;
  height: number;
}): { x: number; y: number; width: number; height: number } {
  return {
    x: Math.max(0, rect.left - INSPECT_SCREENSHOT_PADDING),
    y: Math.max(0, rect.top - INSPECT_SCREENSHOT_PADDING),
    width: rect.width + INSPECT_SCREENSHOT_PADDING * 2,
    height: rect.height + INSPECT_SCREENSHOT_PADDING * 2,
  };
}

export function areBoundsEqual(a: Bounds | null, b: Bounds | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

interface UseBrowserInspectionOptions {
  workspaceId: string | null;
  activeTab: BrowserTabState | null;
  activeTabId: string | null;
  panelVisible: boolean;
  tabHostEl: HTMLDivElement | null;
  tabRefs: MutableRefObject<Map<string, BrowserTabHandle>>;
  onToggleSelector: () => void;
}

export function useBrowserInspection({
  workspaceId,
  activeTab,
  activeTabId,
  panelVisible,
  tabHostEl,
  tabRefs,
  onToggleSelector,
}: UseBrowserInspectionOptions) {
  const activeSelectorActive = !!activeTab?.selectorActive;
  const [pendingInspection, setPendingInspection] = useState<PendingInspection | null>(null);
  const [pendingInspectionBounds, setPendingInspectionBounds] = useState<Bounds | null>(null);
  const nextInspectionIdRef = useRef(0);

  const handleElementSelected = useCallback(
    (tabId: string, event: ElementSelectedEvent) => {
      if (event.type !== "element-selected" || !event.element || !workspaceId) return;
      const boundsAtSelection = tabRefs.current.get(tabId)?.getWebviewBounds?.() ?? null;
      setPendingInspectionBounds(boundsAtSelection);
      setPendingInspection({
        id: ++nextInspectionIdRef.current,
        event,
        tabId,
        boundsAtSelection,
      });
    },
    [workspaceId, tabRefs]
  );

  const clearPendingInspection = useCallback(
    (inspection: PendingInspection | null) => {
      if (!inspection) return;
      setPendingInspection((current) => (current?.id === inspection.id ? null : current));
      void tabRefs.current
        .get(inspection.tabId)
        ?.clearInspectSelection?.(inspection.event.selectionKey);
    },
    [tabRefs]
  );

  const disableElementSelector = useCallback(() => {
    clearPendingInspection(pendingInspection);
    if (activeTabId) {
      void tabRefs.current.get(activeTabId)?.setElementSelectorActive(false);
    }
  }, [activeTabId, pendingInspection, clearPendingInspection, tabRefs]);

  const handleInspectPromptSubmit = useCallback(
    async (text: string) => {
      const inspection = pendingInspection;
      if (!inspection || !workspaceId) return;
      const sid = workspaceLayoutActions.getLayout(workspaceId).activeChatTabSessionId;
      const { event, tabId } = inspection;
      const element = event.element;
      if (!sid || !element) {
        clearPendingInspection(inspection);
        return;
      }

      try {
        sessionComposerActions.appendDraft(sid, text);
        sessionComposerActions.addInspectedElement(sid, {
          ref: event.ref ?? "",
          tagName: element.tagName,
          path: element.path,
          innerText: element.innerText,
          context: event.context,
          reactComponent: event.reactComponent?.name,
          file: event.reactComponent?.fileName ?? undefined,
          line: event.reactComponent?.lineNumber?.toString() ?? undefined,
          styles: serializeInspectionRecord(element.styles, ": "),
          props: serializeInspectionRecord(element.props, "="),
          attributes: serializeInspectionRecord(element.attributes, "="),
          innerHTML: element.innerHTML,
        });

        const handle = tabRefs.current.get(tabId);
        if (handle?.captureScreenshot) {
          const target = composerTarget(sid);
          try {
            await handle.setInspectOverlaysVisible?.(false);
            const dataUrl = await handle.captureScreenshot(
              getInspectionScreenshotRect(element.rect)
            );
            await attachScreenshotToComposer(target, dataUrl, `element-${event.ref ?? "region"}`);
          } finally {
            await handle.setInspectOverlaysVisible?.(true);
          }
        }
      } finally {
        clearPendingInspection(inspection);
      }
    },
    [pendingInspection, workspaceId, clearPendingInspection, tabRefs]
  );

  useEffect(() => {
    if (!pendingInspection) return;
    if (pendingInspection.tabId !== activeTabId || !activeSelectorActive) {
      clearPendingInspection(pendingInspection);
    }
  }, [pendingInspection, activeTabId, activeSelectorActive, clearPendingInspection]);

  useEffect(() => {
    if (!activeSelectorActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      disableElementSelector();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [activeSelectorActive, disableElementSelector]);

  useEffect(() => {
    if (!panelVisible || !activeTab) return;
    const onToggleInspect = () => onToggleSelector();
    const onKey = (e: KeyboardEvent) => {
      if (!isInspectShortcut(e)) return;
      e.preventDefault();
      e.stopPropagation();
      onToggleSelector();
    };
    window.addEventListener(TOGGLE_INSPECT_MODE_EVENT, onToggleInspect);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener(TOGGLE_INSPECT_MODE_EVENT, onToggleInspect);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [panelVisible, activeTab, onToggleSelector]);

  useEffect(() => {
    if (!pendingInspection) return;
    const handle = tabRefs.current.get(pendingInspection.tabId);
    if (!handle?.getWebviewBounds) return;

    const syncBounds = () => {
      const nextBounds = handle.getWebviewBounds?.() ?? null;
      setPendingInspectionBounds((current) =>
        areBoundsEqual(current, nextBounds) ? current : nextBounds
      );
      if (
        pendingInspection.boundsAtSelection &&
        nextBounds &&
        (nextBounds.width !== pendingInspection.boundsAtSelection.width ||
          nextBounds.height !== pendingInspection.boundsAtSelection.height)
      ) {
        clearPendingInspection(pendingInspection);
      }
    };

    const rafId = requestAnimationFrame(syncBounds);
    const ro = tabHostEl ? new ResizeObserver(syncBounds) : null;
    if (ro && tabHostEl) ro.observe(tabHostEl);
    return () => {
      cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [
    pendingInspection,
    tabHostEl,
    activeTab?.isMobileView,
    activeTab?.devtoolsOpen,
    clearPendingInspection,
    tabRefs,
  ]);

  return {
    pendingInspection,
    pendingInspectionBounds,
    handleElementSelected,
    handleInspectPromptSubmit,
    disableElementSelector,
  };
}
