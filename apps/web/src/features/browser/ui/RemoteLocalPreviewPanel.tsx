/**
 * RemoteLocalPreviewPanel — live localhost dev-server preview for a local
 * workspace viewed remotely (web browser or mobile browser via relay).
 *
 * Uses the computer's on-demand preview tunnel (`api.openLocalPreview`) to load
 * `localhost:<port>` inside a framed capability subdomain with full HMR
 * WebSocket support, plus a one-tap "Open" action for first-party Safari cookies.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import type { Workspace } from "@/shared/types";
import { getRuntimeClient } from "@/platform/ws";
import { Button } from "@/components/ui/button";
import { cn } from "@/shared/lib/utils";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";
import { LOCAL_PREVIEWS_KEY, useLocalPreviews, useLocalServers } from "../api/browser.queries";
import {
  formatLocalPreviewAddress,
  normalizePreviewPort,
  partitionLocalServers,
  readStoredLocalPreviewPort,
  resolveLocalPreviewUrl,
  shouldConsumePendingLocalPreview,
  shouldSyncRemotePreviewTabMeta,
  storeLocalPreviewPort,
} from "../lib/localPreview";
import { localPreviewActions, useLocalPreviewStore } from "../local/localPreviewStore";
import { RemotePreviewPicker, RemotePreviewToolbar } from "./RemoteLocalPreviewChrome";

interface RemoteLocalPreviewPanelProps {
  workspace: Workspace;
  visible: boolean;
  /** Compact mobile toolbar layout with a labeled "Open" button for first-party Safari access. */
  compact?: boolean;
  /** Desktop workspace browser tab ID, if mounted inside WorkspaceContentPane, to sync tab title. */
  tabId?: string | null;
}

export function RemoteLocalPreviewPanel({
  workspace,
  visible,
  compact = false,
  tabId = null,
}: RemoteLocalPreviewPanelProps) {
  const workspaceId = workspace.id;
  const queryClient = useQueryClient();
  const { data: serversSnapshot, isLoading: serversLoading } = useLocalServers(true);
  const { data: activePreviews } = useLocalPreviews(true);

  const servers = serversSnapshot.servers;
  const partitioned = useMemo(
    () => partitionLocalServers(servers, workspaceId),
    [servers, workspaceId]
  );

  const activePreviewByPort = useMemo(() => {
    const map = new Map<number, string>();
    for (const grant of activePreviews) {
      map.set(grant.port, grant.url);
    }
    return map;
  }, [activePreviews]);

  const pending = useLocalPreviewStore((s) => s.pendingByWorkspace[workspaceId] ?? null);
  const fromChat = useLocalPreviewStore((s) => s.fromChat[workspaceId] ?? null);

  const [selectedPort, setSelectedPort] = useState<number | null>(null);
  const [grantedUrl, setGrantedUrl] = useState<string | null>(null);
  const [appliedNav, setAppliedNav] = useState<{
    port: number;
    rest: string;
    title?: string;
  } | null>(() => (pending ? null : fromChat));
  const [busyMode, setBusyMode] = useState<"idle" | "opening" | "rotating" | "closing">("idle");
  const [error, setError] = useState<string | null>(null);
  const [portDraft, setPortDraft] = useState("");
  const [reloadGen, setReloadGen] = useState(0);
  const [dismissedAutoOpen, setDismissedAutoOpen] = useState(false);

  // Refs keep `openPort` referentially stable so live grant/server updates never re-trigger effects.
  const requestSeqRef = useRef(0);
  const lastNavRef = useRef<{ port: number; rest: string } | null>(null);
  const supersededUrlByPortRef = useRef<Map<number, string>>(new Map());
  const currentStateRef = useRef({ selectedPort, grantedUrl, activePreviewByPort });
  useEffect(() => {
    currentStateRef.current = { selectedPort, grantedUrl, activePreviewByPort };
  }, [selectedPort, grantedUrl, activePreviewByPort]);

  useEffect(() => {
    if (visible) localPreviewActions.markSeen(workspaceId);
  }, [visible, workspaceId]);

  const openPort = useCallback(
    async (
      port: number,
      options?: { rotate?: boolean; manual?: boolean; forceReload?: boolean }
    ) => {
      const seq = ++requestSeqRef.current;
      const runtime = getRuntimeClient();
      const snapshot = currentStateRef.current;

      setSelectedPort(port);
      setDismissedAutoOpen(false);
      if (!options?.rotate) setError(null);
      storeLocalPreviewPort(workspaceId, port);
      if (options?.manual) {
        setAppliedNav(null);
        localPreviewActions.portChosen(workspaceId);
      }

      const previousUrl =
        snapshot.selectedPort === port
          ? (snapshot.grantedUrl ?? snapshot.activePreviewByPort.get(port) ?? null)
          : (snapshot.activePreviewByPort.get(port) ?? null);
      const existingUrl = !options?.rotate ? previousUrl : null;
      if (options?.rotate) {
        setBusyMode("rotating");
      } else if (existingUrl) {
        setGrantedUrl(existingUrl);
        setBusyMode("idle");
      } else {
        setGrantedUrl(null);
        setBusyMode("opening");
      }

      try {
        const grant = await runtime.call(api.openLocalPreview, {
          port,
          ...(options?.rotate ? { rotate: true } : {}),
        });
        const state = runtime.getState();
        if (requestSeqRef.current !== seq || state === "disposed" || state === "revoked") {
          return;
        }
        if (options?.rotate && previousUrl && previousUrl !== grant.url) {
          // Ignore any pre-refetch cache entry still carrying the rotated-out URL.
          supersededUrlByPortRef.current.set(port, previousUrl);
        } else {
          supersededUrlByPortRef.current.delete(port);
        }
        setGrantedUrl(grant.url);
        setError(null);
        void queryClient.invalidateQueries({ queryKey: LOCAL_PREVIEWS_KEY });
        if (options?.rotate || options?.forceReload) {
          setReloadGen((g) => g + 1);
        }
        if (options?.rotate) {
          toast.success(`Preview link for :${port} rotated`);
        }
      } catch (err) {
        const state = runtime.getState();
        if (requestSeqRef.current !== seq || state === "disposed" || state === "revoked") {
          return;
        }
        const message = getErrorMessage(err);
        if (options?.rotate) {
          // Keep the existing preview visible if rotation failed transiently, and refresh
          // active previews so the UI reconciles immediately if the backend committed a new key.
          void queryClient.invalidateQueries({ queryKey: LOCAL_PREVIEWS_KEY });
          toast.error(message);
        } else {
          setError(message);
        }
      } finally {
        if (requestSeqRef.current === seq) {
          setBusyMode("idle");
        }
      }
    },
    [queryClient, workspaceId]
  );

  // Consume navigation requests from chat links, New Tab, or live BrowserShow.
  // Defer until visible so background BrowserShow events never open a tunnel
  // (or expose a localhost port) before the user actually opens the preview tab.
  useEffect(() => {
    if (!shouldConsumePendingLocalPreview(visible, pending !== null) || !pending) return;
    const prev = lastNavRef.current;
    const samePortNewPath =
      currentStateRef.current.selectedPort === pending.port &&
      currentStateRef.current.grantedUrl !== null &&
      prev?.port === pending.port &&
      prev.rest !== pending.rest;
    lastNavRef.current = { port: pending.port, rest: pending.rest };
    setAppliedNav({
      port: pending.port,
      rest: pending.rest,
      ...(pending.title ? { title: pending.title } : {}),
    });
    localPreviewActions.taken(workspaceId, pending.requestId);
    // Clear unseen immediately when a BrowserShow arrives while Preview is already visible.
    localPreviewActions.markSeen(workspaceId);
    // When switching paths on an already-loaded port, changing `appliedNav.rest` updates the
    // iframe `src` directly — skip `forceReload` to avoid double-loading the page.
    void openPort(pending.port, { forceReload: !samePortNewPath });
  }, [visible, pending, workspaceId, openPort]);

  // Zero-click auto-open: 1 running server in this workspace, or previously used port still live.
  useEffect(() => {
    if (!visible || selectedPort !== null || dismissedAutoOpen || pending) return;
    if (partitioned.workspace.length === 1) {
      void openPort(partitioned.workspace[0].port);
      return;
    }
    const stored = readStoredLocalPreviewPort(workspaceId);
    if (stored !== null) {
      const running =
        servers.some((server) => server.port === stored) || activePreviewByPort.has(stored);
      if (running) void openPort(stored);
    }
  }, [
    visible,
    selectedPort,
    dismissedAutoOpen,
    pending,
    partitioned.workspace,
    workspaceId,
    servers,
    activePreviewByPort,
    openPort,
  ]);

  // Sync iframe smoothly when another device rotates the currently open port's link.
  useEffect(() => {
    if (selectedPort === null || busyMode !== "idle") return;
    const liveUrl = activePreviewByPort.get(selectedPort);
    const superseded = supersededUrlByPortRef.current.get(selectedPort);
    if (superseded) {
      if (liveUrl === superseded) return;
      supersededUrlByPortRef.current.delete(selectedPort);
    }
    if (liveUrl && grantedUrl && liveUrl !== grantedUrl) {
      setGrantedUrl(liveUrl);
      setReloadGen((g) => g + 1);
    }
  }, [selectedPort, busyMode, activePreviewByPort, grantedUrl]);

  const activeServer = useMemo(
    () => (selectedPort !== null ? (servers.find((s) => s.port === selectedPort) ?? null) : null),
    [servers, selectedPort]
  );

  const chatMatch = appliedNav && appliedNav.port === selectedPort ? appliedNav : null;
  const chatRest = chatMatch?.rest;
  const resolvedTitle = activeServer?.title ?? chatMatch?.title ?? null;
  const iframeUrl = useMemo(
    () => resolveLocalPreviewUrl(grantedUrl, chatRest),
    [grantedUrl, chatRest]
  );

  // Keep desktop WorkspaceTabBar tab title synced to the active localhost server (and reset on picker).
  // Skip resetting to "Browser" while a background BrowserShow request is still queued.
  useEffect(() => {
    if (!tabId) return;
    if (!shouldSyncRemotePreviewTabMeta(selectedPort, pending !== null)) return;
    const nextTitle =
      selectedPort === null ? "Browser" : resolvedTitle || `localhost:${selectedPort}`;
    const nextUrl =
      selectedPort === null
        ? ""
        : `http://localhost:${selectedPort}${chatRest && chatRest !== "/" ? chatRest : ""}`;
    workspaceLayoutActions.updateWorkspaceTab(workspaceId, tabId, "browser", (tab) =>
      tab.title === nextTitle && tab.url === nextUrl
        ? tab
        : { ...tab, title: nextTitle, url: nextUrl }
    );
  }, [tabId, workspaceId, selectedPort, pending, resolvedTitle, chatRest]);

  const handleManualPortSubmit = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      const parsed = normalizePreviewPort(portDraft);
      if (parsed === null) {
        toast.error("Enter a valid port number (1–65535)");
        return;
      }
      setPortDraft("");
      void openPort(parsed, { manual: true });
    },
    [portDraft, openPort]
  );

  const handleStopSharing = useCallback(async () => {
    if (selectedPort === null || busyMode === "closing") return;
    const portToClose = selectedPort;
    const seq = ++requestSeqRef.current;
    const runtime = getRuntimeClient();
    setBusyMode("closing");
    try {
      await runtime.call(api.closeLocalPreview, { port: portToClose });
      const state = runtime.getState();
      if (state === "disposed" || state === "revoked") return;
      if (requestSeqRef.current === seq) {
        setSelectedPort(null);
        setGrantedUrl(null);
        setAppliedNav(null);
        setError(null);
        setDismissedAutoOpen(true);
      }
      void queryClient.invalidateQueries({ queryKey: LOCAL_PREVIEWS_KEY });
      toast(`Stopped sharing localhost:${portToClose}`);
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      if (requestSeqRef.current === seq) setBusyMode("idle");
    }
  }, [selectedPort, busyMode, queryClient]);

  const handleCopyLink = useCallback(async () => {
    if (!iframeUrl) return;
    try {
      await navigator.clipboard.writeText(iframeUrl);
      toast.success("Preview link copied");
    } catch {
      toast.error("Could not copy preview link");
    }
  }, [iframeUrl]);

  const handleReturnToPicker = useCallback(() => {
    requestSeqRef.current++;
    setSelectedPort(null);
    setGrantedUrl(null);
    setAppliedNav(null);
    setError(null);
    setBusyMode("idle");
    setDismissedAutoOpen(true);
  }, []);

  if (selectedPort === null) {
    return (
      <RemotePreviewPicker
        workspaceId={workspaceId}
        compact={compact}
        portDraft={portDraft}
        onPortDraftChange={setPortDraft}
        onSubmitPort={handleManualPortSubmit}
        serversLoading={serversLoading}
        partitioned={partitioned}
        activePreviewByPort={activePreviewByPort}
        onSelectPort={(port) => void openPort(port, { manual: true })}
      />
    );
  }

  const displayAddress = formatLocalPreviewAddress(selectedPort, chatRest);
  const busy = busyMode === "opening" || busyMode === "rotating";

  return (
    <div
      data-slot="remote-local-preview"
      className="bg-bg-base flex h-full w-full min-w-0 flex-col"
    >
      <RemotePreviewToolbar
        compact={compact}
        selectedPort={selectedPort}
        displayAddress={displayAddress}
        serverTitle={resolvedTitle}
        iframeUrl={iframeUrl}
        partitioned={partitioned}
        busy={busy}
        hasError={error !== null}
        closing={busyMode === "closing"}
        onSelectPort={(port) => {
          lastNavRef.current = { port, rest: "/" };
          void openPort(port, { manual: true });
        }}
        onReload={() => {
          if (error || !activePreviewByPort.has(selectedPort)) {
            void openPort(selectedPort, { forceReload: true });
          } else {
            setReloadGen((g) => g + 1);
          }
        }}
        onCopyLink={() => void handleCopyLink()}
        onRotateLink={() => void openPort(selectedPort, { rotate: true })}
        onReturnToPicker={handleReturnToPicker}
        onStopSharing={() => void handleStopSharing()}
      />

      <div className="relative min-h-0 flex-1">
        {error ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            <div className="bg-destructive/10 text-destructive flex h-10 w-10 items-center justify-center rounded-xl">
              <AlertCircle className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="max-w-sm space-y-1">
              <p className="text-text-primary text-sm font-medium">
                Couldn&apos;t connect to localhost:{selectedPort}
              </p>
              <p className="text-text-muted text-xs">{error}</p>
            </div>
            <div className="flex items-center gap-2 pt-1">
              <Button size="sm" onClick={() => void openPort(selectedPort)}>
                Try again
              </Button>
              <Button variant="outline" size="sm" onClick={handleReturnToPicker}>
                Choose port
              </Button>
            </div>
          </div>
        ) : iframeUrl ? (
          <iframe
            key={`${grantedUrl ?? ""}:${reloadGen}`}
            src={iframeUrl}
            title={`Preview of ${displayAddress}`}
            allow="clipboard-read; clipboard-write"
            className={cn("bg-bg-base h-full w-full border-0", !visible && "hidden")}
          />
        ) : (
          <div className="text-text-muted flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs">
            <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
            <span>Connecting to {displayAddress}…</span>
          </div>
        )}
      </div>
    </div>
  );
}
