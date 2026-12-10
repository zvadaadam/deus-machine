/**
 * CloudPreviewPanel — the Browser tab on a cloud computer.
 *
 * A local workspace's Browser previews `localhost:PORT`; a cloud computer's
 * ports live inside the sandbox. agnt publishes the sandbox's host template,
 * so the preview is the same webview pointed at `https://{port}-<id>.e2b.app`.
 * The user names the port (their dev server must bind 0.0.0.0 — E2B's edge
 * routes to the sandbox's network interface, not its loopback).
 *
 * One BrowserTab per URL: changing the port remounts the tab, which is the
 * simplest correct way to get a fresh navigation without reaching into the
 * webview's history model. See lib/cloudPreview.ts for the v1 posture.
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ExternalLink, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/shared/lib/utils";
import type { Workspace } from "@/shared/types";
import { native } from "@/platform";
import { capabilities } from "@/platform/capabilities";
import { BROWSER_NEW_TAB_REQUESTED } from "@shared/events";
import { BrowserTab, disposeBrowserTab } from "./BrowserTab";
import { createBrowserTab, type BrowserTabState } from "../types";
import { webviewManager } from "../webview-manager";
import {
  CLOUD_PREVIEW_QUICK_PORTS,
  cloudPreviewAddress,
  normalizePreviewPort,
  readStoredPreviewPort,
  storePreviewPort,
} from "../lib/cloudPreview";
import { cloudPreviewActions, useCloudPreviewStore } from "../cloud/cloudPreviewStore";

interface CloudPreviewPanelProps {
  workspace: Workspace;
  /** The computer's host template (`{{port}}` placeholder) — from the cloud
   *  preview store, never from the row. */
  template: string;
  visible: boolean;
  toolbarAction?: ReactNode;
}

function previewTab(workspaceId: string, url: string): BrowserTabState {
  const tab = createBrowserTab(workspaceId);
  return { ...tab, title: "Preview", url, currentUrl: url, history: [url], historyIndex: 0 };
}

export function CloudPreviewPanel({
  workspace,
  template,
  visible,
  toolbarAction,
}: CloudPreviewPanelProps) {
  const [port, setPort] = useState(() => {
    const initialPending = useCloudPreviewStore.getState().pending;
    if (initialPending?.workspaceId === workspace.id) {
      return initialPending.port;
    }
    return readStoredPreviewPort(workspace.id);
  });
  const [draft, setDraft] = useState(String(port));
  const [generation, setGeneration] = useState(0);

  // An address opened from the chat names a path too; choosing a port drops it.
  // Only the path is kept, in the store so it outlives this panel (which unmounts
  // while the computer is replaced): the host is always the current template's.
  const address = useCloudPreviewStore((s) => s.fromChat[workspace.id] ?? null);
  const url = useMemo(
    () => cloudPreviewAddress(template, port, address),
    [address, template, port]
  );

  // A localhost address from this workspace's chat (rule 2, features/workspace/lib/reach.ts).
  useEffect(() => {
    const initial = useCloudPreviewStore.getState().pending;
    if (initial?.workspaceId === workspace.id) {
      cloudPreviewActions.taken(initial.requestId);
      storePreviewPort(workspace.id, initial.port);
    }
    return useCloudPreviewStore.subscribe((state, prev) => {
      const pending = state.pending?.workspaceId === workspace.id ? state.pending : null;
      if (!pending || pending.requestId === prev.pending?.requestId) return;
      cloudPreviewActions.taken(pending.requestId);
      storePreviewPort(workspace.id, pending.port);
      setPort(pending.port);
      setDraft(String(pending.port));
      setGeneration((g) => g + 1);
    });
  }, [workspace.id]);

  // A tab per (url, generation): the port field and Reload both remount.
  const baseTab = useMemo<BrowserTabState | null>(() => {
    void generation;
    return url ? previewTab(workspace.id, url) : null;
  }, [workspace.id, url, generation]);
  const [tabOverride, setTabOverride] = useState<{
    id: string;
    patch: Partial<BrowserTabState>;
  } | null>(null);
  const tab = useMemo<BrowserTabState | null>(() => {
    if (!baseTab) return null;
    return tabOverride?.id === baseTab.id ? { ...baseTab, ...tabOverride.patch } : baseTab;
  }, [baseTab, tabOverride]);
  useEffect(() => {
    if (!baseTab) return;
    // Both managed instances: BrowserTab also creates `${id}__devtools`.
    return () => disposeBrowserTab(baseTab.id);
  }, [baseTab]);

  // Popups from the previewed app (window.open, target="_blank"): the main
  // process denies the window and broadcasts the request to every panel.
  // Ours go to the user's browser — a dev-server preview is not an OAuth flow
  // that has to stay in-app, and the local Browser panels' tab lists are not
  // where a cloud computer's links belong (they ignore foreign sources).
  const tabId = tab?.id;
  useEffect(() => {
    if (!tabId) return;
    return native.events.on(BROWSER_NEW_TAB_REQUESTED, (data) => {
      if (data.sourceWebContentsId === undefined) return;
      if (webviewManager.webContentsIdOf(tabId) !== data.sourceWebContentsId) return;
      window.open(data.url, "_blank", "noopener");
    });
  }, [tabId]);

  const applyPort = useCallback(
    (value: string | number) => {
      const next = normalizePreviewPort(value);
      if (next === null) {
        setDraft(String(port));
        return;
      }
      setDraft(String(next));
      storePreviewPort(workspace.id, next);
      cloudPreviewActions.portChosen(workspace.id);
      setPort(next);
    },
    [port, workspace.id]
  );

  const onUpdateTab = useCallback((id: string, updates: Partial<BrowserTabState>) => {
    setTabOverride((prev) =>
      prev?.id === id ? { id, patch: { ...prev.patch, ...updates } } : { id, patch: updates }
    );
  }, []);

  return (
    <div className="bg-bg-base flex h-full w-full min-w-0 flex-col">
      <div className="border-border-subtle flex h-10 flex-shrink-0 items-center gap-2 border-b px-2">
        <span className="text-text-muted text-xs">Port</span>
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => applyPort(draft)}
          onKeyDown={(e) => {
            if (e.key === "Enter") applyPort(draft);
          }}
          inputMode="numeric"
          aria-label="Dev server port inside the cloud computer"
          className="h-7 w-20 text-xs"
        />
        <div className="flex items-center gap-1">
          {CLOUD_PREVIEW_QUICK_PORTS.map((quick) => (
            <button
              key={quick}
              type="button"
              onClick={() => applyPort(quick)}
              className={cn(
                "control-interaction rounded-lg px-1.5 py-0.5 text-[11px]",
                quick === port
                  ? "bg-bg-muted text-text-primary"
                  : "text-text-muted hover:text-text-secondary hover:bg-bg-muted/50"
              )}
            >
              {quick}
            </button>
          ))}
        </div>
        <span className="text-text-disabled min-w-0 flex-1 truncate font-mono text-[11px]">
          {url ?? "waiting for the computer's address…"}
        </span>
        <Button
          variant="ghost"
          size="xs"
          className="px-2"
          onClick={() => setGeneration((g) => g + 1)}
          disabled={!url}
          aria-label="Reload preview"
        >
          <RotateCw className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          className="px-2"
          onClick={() => url && window.open(url, "_blank", "noopener")}
          disabled={!url}
          aria-label="Open preview in your browser"
        >
          <ExternalLink className="h-3.5 w-3.5" />
        </Button>
        {toolbarAction}
      </div>
      <div className="relative min-h-0 flex-1">
        {tab && !capabilities.nativeBrowser ? (
          // A browser has no webview: the preview is a frame of the public address.
          <iframe
            key={tab.id}
            src={tab.url}
            title="Cloud computer preview"
            className={cn("bg-bg-base h-full w-full border-0", !visible && "hidden")}
          />
        ) : tab ? (
          <BrowserTab
            key={tab.id}
            tab={tab}
            onUpdateTab={onUpdateTab}
            onAddLog={() => {}}
            visible={visible}
          />
        ) : (
          <div className="text-text-muted flex h-full items-center justify-center px-6 text-center text-xs">
            The computer hasn't reported its address yet — it appears once the sandbox is running.
          </div>
        )}
      </div>
      <p className="text-text-disabled border-border-subtle border-t px-3 py-1.5 text-[11px]">
        Your dev server must listen on <span className="font-mono">0.0.0.0</span>, not localhost —
        the cloud computer's edge routes to its network interface.
      </p>
    </div>
  );
}
