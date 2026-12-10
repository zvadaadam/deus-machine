/**
 * RemoteLocalPreviewPanel — live localhost dev-server preview for a local
 * workspace viewed remotely (web browser or mobile browser via relay).
 *
 * Uses the Mac's on-demand preview tunnel (`api.openLocalPreview`) to load
 * `localhost:<port>` inside a framed capability subdomain with full HMR
 * WebSocket support, plus a one-tap "Open" action to launch first-party in
 * Safari/Chrome (essential on iOS Safari for SameSite=Lax cookies / auth).
 *
 * UX principles:
 * - Auto-detected workspace servers appear first; if exactly one server runs
 *   in this workspace, opening Preview connects to it automatically.
 * - Switching Chat ↔ Preview keeps the iframe mounted so scroll position,
 *   client state, and Vite/Next HMR survive tab switches.
 * - Rotate link and Stop sharing are one click away in the overflow menu.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Globe,
  Loader2,
  MoreHorizontal,
  RefreshCw,
  RotateCw,
  Unplug,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import type { LocalServer } from "@shared/types";
import type { Workspace } from "@/shared/types";
import { getRuntimeClient } from "@/platform/ws";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/shared/lib/utils";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";
import { LOCAL_PREVIEWS_KEY, useLocalPreviews, useLocalServers } from "../api/browser.queries";
import {
  formatLocalPreviewAddress,
  LOCAL_PREVIEW_QUICK_PORTS,
  normalizePreviewPort,
  partitionLocalServers,
  readStoredLocalPreviewPort,
  resolveLocalPreviewUrl,
  storeLocalPreviewPort,
} from "../lib/localPreview";
import { localPreviewActions, useLocalPreviewStore } from "../local/localPreviewStore";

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

  const pending = useLocalPreviewStore((s) =>
    s.pending?.workspaceId === workspaceId ? s.pending : null
  );
  const fromChat = useLocalPreviewStore((s) => s.fromChat[workspaceId] ?? null);

  const [selectedPort, setSelectedPort] = useState<number | null>(null);
  const [grantedUrl, setGrantedUrl] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [portDraft, setPortDraft] = useState("");
  const [reloadGen, setReloadGen] = useState(0);
  const [dismissedAutoOpen, setDismissedAutoOpen] = useState(false);

  // Monotonic sequence so stale in-flight open/rotate calls never overwrite a newer selection.
  const requestSeqRef = useRef(0);

  // Clear unseen dot whenever the preview panel is visible to the user.
  useEffect(() => {
    if (visible) {
      localPreviewActions.markSeen(workspaceId);
    }
  }, [visible, workspaceId]);

  const openPort = useCallback(
    async (
      port: number,
      options?: { rotate?: boolean; manual?: boolean; forceReload?: boolean }
    ) => {
      const seq = ++requestSeqRef.current;
      const runtime = getRuntimeClient();

      setSelectedPort(port);
      setDismissedAutoOpen(false);
      setError(null);
      storeLocalPreviewPort(workspaceId, port);
      if (options?.manual) {
        localPreviewActions.portChosen(workspaceId);
      }

      const existingUrl = !options?.rotate
        ? (activePreviewByPort.get(port) ?? (selectedPort === port ? grantedUrl : null))
        : null;
      if (existingUrl) {
        setGrantedUrl(existingUrl);
        setOpening(false);
      } else {
        if (!options?.rotate) setGrantedUrl(null);
        setOpening(true);
      }
      if (options?.rotate) setRotating(true);

      try {
        const grant = await runtime.call(api.openLocalPreview, {
          port,
          ...(options?.rotate ? { rotate: true } : {}),
        });
        const state = runtime.getState();
        if (requestSeqRef.current !== seq || state === "disposed" || state === "revoked") {
          return;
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
        setError(message);
        if (options?.rotate) {
          toast.error(message);
        }
      } finally {
        if (requestSeqRef.current === seq) {
          setOpening(false);
          setRotating(false);
        }
      }
    },
    [activePreviewByPort, grantedUrl, queryClient, selectedPort, workspaceId]
  );

  // Consume navigation requests from chat links, New Tab, or live BrowserShow.
  useEffect(() => {
    if (!pending) return;
    localPreviewActions.taken(pending.requestId);
    void openPort(pending.port, { forceReload: true });
  }, [pending, openPort]);

  // Zero-click auto-open when entering Preview with no port chosen yet:
  // 1) If exactly one dev server runs in THIS workspace, open it immediately.
  // 2) Else if the workspace's previously used port is running (or already shared), reopen it.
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
      if (running) {
        void openPort(stored);
      }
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

  // Keep the iframe synced if another device rotates the currently open port's link.
  useEffect(() => {
    if (selectedPort === null || opening || rotating) return;
    const liveUrl = activePreviewByPort.get(selectedPort);
    if (liveUrl && grantedUrl && liveUrl !== grantedUrl) {
      setGrantedUrl(liveUrl);
      setReloadGen((g) => g + 1);
    }
  }, [selectedPort, opening, rotating, activePreviewByPort, grantedUrl]);

  const activeServer = useMemo(
    () => (selectedPort !== null ? (servers.find((s) => s.port === selectedPort) ?? null) : null),
    [servers, selectedPort]
  );

  const chatRest = fromChat && fromChat.port === selectedPort ? fromChat.rest : undefined;
  const iframeUrl = useMemo(
    () => resolveLocalPreviewUrl(grantedUrl, chatRest),
    [grantedUrl, chatRest]
  );

  // Sync the desktop WorkspaceTabBar label when a port is active.
  useEffect(() => {
    if (!tabId || selectedPort === null) return;
    const nextTitle = activeServer?.title || `localhost:${selectedPort}`;
    const nextUrl = `http://localhost:${selectedPort}${chatRest && chatRest !== "/" ? chatRest : ""}`;
    workspaceLayoutActions.updateWorkspaceTab(workspaceId, tabId, "browser", (tab) =>
      tab.title === nextTitle && tab.url === nextUrl
        ? tab
        : { ...tab, title: nextTitle, url: nextUrl }
    );
  }, [tabId, workspaceId, selectedPort, activeServer?.title, chatRest]);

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
    if (selectedPort === null || closing) return;
    const portToClose = selectedPort;
    const seq = ++requestSeqRef.current;
    const runtime = getRuntimeClient();
    setClosing(true);
    try {
      await runtime.call(api.closeLocalPreview, { port: portToClose });
      const state = runtime.getState();
      if (state === "disposed" || state === "revoked") return;
      if (requestSeqRef.current === seq) {
        setSelectedPort(null);
        setGrantedUrl(null);
        setError(null);
        setDismissedAutoOpen(true);
      }
      void queryClient.invalidateQueries({ queryKey: LOCAL_PREVIEWS_KEY });
      toast(`Stopped sharing localhost:${portToClose}`);
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setClosing(false);
    }
  }, [selectedPort, closing, queryClient]);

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
    setError(null);
    setOpening(false);
    setDismissedAutoOpen(true);
  }, []);

  if (selectedPort === null) {
    return (
      <div
        data-slot="remote-local-preview-picker"
        className="bg-bg-base flex h-full w-full min-w-0 flex-col overflow-y-auto"
      >
        <div
          className={cn(
            "mx-auto flex w-full max-w-md flex-1 flex-col",
            compact ? "px-4 py-5" : "justify-center px-6 py-10"
          )}
        >
          {/* Manual port entry + quick ports */}
          <form onSubmit={handleManualPortSubmit} className="mb-5">
            <label
              htmlFor={`remote-preview-port-${workspaceId}`}
              className="text-text-muted mb-1.5 block text-xs font-medium"
            >
              Preview a localhost port on this computer
            </label>
            <div className="flex items-center gap-2">
              <Input
                id={`remote-preview-port-${workspaceId}`}
                value={portDraft}
                onChange={(e) => setPortDraft(e.target.value)}
                inputMode="numeric"
                placeholder="e.g. 5173"
                aria-label="Localhost port number"
                className={cn(
                  "flex-1 font-mono",
                  compact ? "h-10 text-base sm:text-sm" : "h-8 text-xs"
                )}
              />
              <Button
                type="submit"
                size={compact ? "default" : "sm"}
                className={cn("shrink-0 touch-manipulation", compact ? "h-10 px-4" : "h-8 px-3")}
              >
                Preview
              </Button>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="text-text-disabled text-[11px]">Quick ports:</span>
              {LOCAL_PREVIEW_QUICK_PORTS.map((quick) => (
                <button
                  key={quick}
                  type="button"
                  onClick={() => void openPort(quick, { manual: true })}
                  className="control-interaction border-border-subtle/80 bg-bg-raised/60 text-text-secondary hover:text-text-primary hover:bg-bg-raised touch-manipulation rounded-md border px-2 py-0.5 font-mono text-[11px]"
                >
                  :{quick}
                </button>
              ))}
            </div>
          </form>

          {/* Detected local dev servers — workspace-owned first */}
          {serversLoading && servers.length === 0 ? (
            <div className="text-text-muted flex items-center justify-center gap-2 py-10 text-xs">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              <span>Looking for running servers on this computer…</span>
            </div>
          ) : servers.length > 0 ? (
            <div className="flex flex-col gap-5">
              {partitioned.workspace.length > 0 && (
                <ServerGroup
                  heading="Running in this workspace"
                  servers={partitioned.workspace}
                  activePreviewByPort={activePreviewByPort}
                  onSelect={(port) => void openPort(port, { manual: true })}
                />
              )}
              {partitioned.other.length > 0 && (
                <ServerGroup
                  heading={
                    partitioned.workspace.length > 0
                      ? "Other servers on this computer"
                      : "Running on this computer"
                  }
                  servers={partitioned.other}
                  activePreviewByPort={activePreviewByPort}
                  onSelect={(port) => void openPort(port, { manual: true })}
                />
              )}
            </div>
          ) : (
            <div className="border-border-subtle/70 bg-bg-elevated/40 flex flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed px-5 py-10 text-center">
              <div className="bg-muted/50 flex h-10 w-10 items-center justify-center rounded-xl">
                <Globe className="text-muted-foreground/70 h-5 w-5" aria-hidden="true" />
              </div>
              <p className="text-text-primary text-sm font-medium">No dev servers detected yet</p>
              <p className="text-text-muted max-w-xs text-xs">
                Start a dev server in Terminal or ask the agent — it appears here automatically, or
                enter any port above.
              </p>
            </div>
          )}
        </div>
      </div>
    );
  }

  const displayAddress = formatLocalPreviewAddress(selectedPort, chatRest);

  return (
    <div
      data-slot="remote-local-preview"
      className="bg-bg-base flex h-full w-full min-w-0 flex-col"
    >
      {/* Compact toolbar */}
      <div
        className={cn(
          "border-border-subtle bg-bg-surface/60 flex flex-shrink-0 items-center gap-1.5 border-b px-2",
          compact ? "h-11" : "h-10"
        )}
      >
        {/* Port / server switcher */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`Switch preview port (currently ${displayAddress})`}
              className="control-interaction border-border-subtle/80 bg-bg-elevated hover:bg-control-hover flex h-7 max-w-[60%] min-w-0 touch-manipulation items-center gap-1.5 rounded-lg border px-2 text-xs"
            >
              {opening || rotating ? (
                <Loader2
                  className="text-text-muted h-3 w-3 shrink-0 animate-spin"
                  aria-hidden="true"
                />
              ) : error ? (
                <span className="bg-destructive h-2 w-2 shrink-0 rounded-full" aria-hidden="true" />
              ) : (
                <span className="bg-success h-2 w-2 shrink-0 rounded-full" aria-hidden="true" />
              )}
              <span className="text-text-primary truncate font-mono font-medium">
                {displayAddress}
              </span>
              <ChevronDown className="text-text-muted h-3 w-3 shrink-0" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-[240px]">
            {partitioned.workspace.length > 0 && (
              <>
                <DropdownMenuLabel className="text-text-muted text-[11px] font-medium">
                  This workspace
                </DropdownMenuLabel>
                {partitioned.workspace.map((server) => (
                  <DropdownMenuItem
                    key={server.port}
                    onClick={() => void openPort(server.port, { manual: true })}
                    className="gap-2 text-xs"
                  >
                    <span className="bg-success h-1.5 w-1.5 shrink-0 rounded-full" />
                    <span className="min-w-0 flex-1 truncate">
                      {server.title || `localhost:${server.port}`}
                    </span>
                    <span className="text-text-muted font-mono text-[11px]">:{server.port}</span>
                    {server.port === selectedPort && (
                      <Check className="text-primary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    )}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
              </>
            )}
            {partitioned.other.length > 0 && (
              <>
                <DropdownMenuLabel className="text-text-muted text-[11px] font-medium">
                  Other servers on this computer
                </DropdownMenuLabel>
                {partitioned.other.map((server) => (
                  <DropdownMenuItem
                    key={server.port}
                    onClick={() => void openPort(server.port, { manual: true })}
                    className="gap-2 text-xs"
                  >
                    <span className="bg-success h-1.5 w-1.5 shrink-0 rounded-full" />
                    <span className="min-w-0 flex-1 truncate">
                      {server.title || `localhost:${server.port}`}
                    </span>
                    <span className="text-text-muted font-mono text-[11px]">:{server.port}</span>
                    {server.port === selectedPort && (
                      <Check className="text-primary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    )}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuItem onClick={handleReturnToPicker} className="gap-2 text-xs">
              <Globe className="h-3.5 w-3.5" aria-hidden="true" />
              <span>All servers &amp; custom port…</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        {/* Server title (desktop only when room exists) */}
        {!compact && activeServer?.title && (
          <span className="text-text-muted min-w-0 truncate text-xs">{activeServer.title}</span>
        )}

        <div className="min-w-0 flex-1" />

        {/* Reload */}
        <Tooltip delayDuration={300}>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="xs"
              className="touch-manipulation px-2"
              onClick={() => {
                if (error) {
                  void openPort(selectedPort);
                } else {
                  setReloadGen((g) => g + 1);
                }
              }}
              disabled={opening}
              aria-label="Reload preview"
            >
              <RotateCw className={cn("h-3.5 w-3.5", opening && "animate-spin")} />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <p className="text-xs">Reload preview</p>
          </TooltipContent>
        </Tooltip>

        {/* Open in browser / Safari — prominent labeled pill on mobile for 1-tap first-party cookies */}
        {compact ? (
          <Button
            variant="secondary"
            size="xs"
            className="h-7 touch-manipulation gap-1 px-2.5 text-xs font-medium"
            onClick={() => iframeUrl && window.open(iframeUrl, "_blank", "noopener")}
            disabled={!iframeUrl}
            aria-label="Open preview in browser"
          >
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
            <span>Open</span>
          </Button>
        ) : (
          <Tooltip delayDuration={300}>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="xs"
                className="touch-manipulation px-2"
                onClick={() => iframeUrl && window.open(iframeUrl, "_blank", "noopener")}
                disabled={!iframeUrl}
                aria-label="Open preview in browser"
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <p className="text-xs">Open in new browser tab</p>
            </TooltipContent>
          </Tooltip>
        )}

        {/* Overflow menu: Copy, Rotate link, Stop sharing */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="xs"
              className="touch-manipulation px-2"
              aria-label="Preview options"
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-[200px]">
            <DropdownMenuItem
              onClick={() => void handleCopyLink()}
              disabled={!iframeUrl}
              className="gap-2 text-xs"
            >
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Copy preview link</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => void openPort(selectedPort, { rotate: true })}
              disabled={opening || rotating}
              className="gap-2 text-xs"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Rotate link</span>
            </DropdownMenuItem>
            <DropdownMenuItem onClick={handleReturnToPicker} className="gap-2 text-xs">
              <Globe className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Choose another port</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              onClick={() => void handleStopSharing()}
              disabled={closing}
              className="gap-2 text-xs"
            >
              <Unplug className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Stop sharing :{selectedPort}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Main preview viewport */}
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
            key={`${iframeUrl}:${reloadGen}`}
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

interface ServerGroupProps {
  heading: string;
  servers: LocalServer[];
  activePreviewByPort: Map<number, string>;
  onSelect: (port: number) => void;
}

function ServerGroup({ heading, servers, activePreviewByPort, onSelect }: ServerGroupProps) {
  return (
    <div>
      <h2 className="text-muted-foreground/70 mb-2 px-0.5 text-[11px] font-semibold tracking-wide uppercase">
        {heading}
      </h2>
      <ul className="flex flex-col gap-1.5">
        {servers.map((server) => {
          const title = server.title || `${server.host}:${server.port}`;
          const isShared = activePreviewByPort.has(server.port);
          return (
            <li key={`${server.host}:${server.port}`}>
              <button
                type="button"
                onClick={() => onSelect(server.port)}
                className="border-border-subtle bg-bg-elevated hover:bg-muted/40 focus-visible:ring-primary/40 flex w-full cursor-pointer touch-manipulation items-center gap-3 rounded-lg border p-2.5 text-left transition-colors focus:outline-none focus-visible:ring-2"
                aria-label={`Preview ${title} on port ${server.port}`}
              >
                {server.previewImageDataUrl ? (
                  <img
                    src={server.previewImageDataUrl}
                    alt=""
                    width={52}
                    height={34}
                    className="h-[34px] w-[52px] shrink-0 rounded-md object-cover"
                    draggable={false}
                  />
                ) : (
                  <div
                    className="bg-muted/50 text-muted-foreground/70 flex h-[34px] w-[52px] shrink-0 items-center justify-center rounded-md"
                    aria-hidden="true"
                  >
                    <Globe className="h-4 w-4" />
                  </div>
                )}

                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-foreground truncate text-sm font-medium">{title}</span>
                    {isShared && (
                      <span className="bg-success/15 text-success shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium">
                        Live
                      </span>
                    )}
                  </div>
                  <div className="text-muted-foreground flex items-center gap-1.5 truncate font-mono text-xs">
                    <span>localhost:{server.port}</span>
                    {server.processName && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="truncate font-sans">{server.processName}</span>
                      </>
                    )}
                  </div>
                </div>

                <span
                  className={cn(
                    "h-2 w-2 shrink-0 rounded-full",
                    server.status === "running" ? "bg-success" : "bg-muted-foreground/40"
                  )}
                  role="img"
                  aria-label={server.status === "running" ? "Running" : "Offline"}
                />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
