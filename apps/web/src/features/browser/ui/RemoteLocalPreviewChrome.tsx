/**
 * Presentational picker and toolbar chrome for `RemoteLocalPreviewPanel`.
 * Pure components — all async tunnel state lives in `RemoteLocalPreviewPanel.tsx`.
 */

import type { FormEvent } from "react";
import {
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
import type { LocalServer } from "@shared/types";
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
import { LOCAL_PREVIEW_QUICK_PORTS, type PartitionedLocalServers } from "../lib/localPreview";

interface RemotePreviewPickerProps {
  workspaceId: string;
  compact: boolean;
  portDraft: string;
  onPortDraftChange: (value: string) => void;
  onSubmitPort: (event: FormEvent) => void;
  serversLoading: boolean;
  partitioned: PartitionedLocalServers;
  activePreviewByPort: ReadonlyMap<number, string>;
  onSelectPort: (port: number) => void;
}

export function RemotePreviewPicker({
  workspaceId,
  compact,
  portDraft,
  onPortDraftChange,
  onSubmitPort,
  serversLoading,
  partitioned,
  activePreviewByPort,
  onSelectPort,
}: RemotePreviewPickerProps) {
  const hasAnyServers = partitioned.workspace.length > 0 || partitioned.other.length > 0;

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
        <form onSubmit={onSubmitPort} className="mb-5">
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
              onChange={(e) => onPortDraftChange(e.target.value)}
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
                onClick={() => onSelectPort(quick)}
                className="control-interaction border-border-subtle/80 bg-bg-raised/60 text-text-secondary hover:text-text-primary hover:bg-bg-raised touch-manipulation rounded-md border px-2 py-0.5 font-mono text-[11px]"
              >
                :{quick}
              </button>
            ))}
          </div>
        </form>

        {serversLoading && !hasAnyServers ? (
          <div className="text-text-muted flex items-center justify-center gap-2 py-10 text-xs">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            <span>Looking for running servers on this computer…</span>
          </div>
        ) : hasAnyServers ? (
          <div className="flex flex-col gap-5">
            {partitioned.workspace.length > 0 && (
              <ServerGroup
                heading="Running in this workspace"
                servers={partitioned.workspace}
                activePreviewByPort={activePreviewByPort}
                onSelect={onSelectPort}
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
                onSelect={onSelectPort}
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

interface RemotePreviewToolbarProps {
  compact: boolean;
  selectedPort: number;
  displayAddress: string;
  serverTitle: string | null;
  iframeUrl: string | null;
  partitioned: PartitionedLocalServers;
  busy: boolean;
  hasError: boolean;
  closing: boolean;
  onSelectPort: (port: number) => void;
  onReload: () => void;
  onCopyLink: () => void;
  onRotateLink: () => void;
  onReturnToPicker: () => void;
  onStopSharing: () => void;
}

export function RemotePreviewToolbar({
  compact,
  selectedPort,
  displayAddress,
  serverTitle,
  iframeUrl,
  partitioned,
  busy,
  hasError,
  closing,
  onSelectPort,
  onReload,
  onCopyLink,
  onRotateLink,
  onReturnToPicker,
  onStopSharing,
}: RemotePreviewToolbarProps) {
  return (
    <div
      className={cn(
        "border-border-subtle bg-bg-surface/60 flex flex-shrink-0 items-center gap-1.5 border-b px-2",
        compact ? "h-11" : "h-10"
      )}
    >
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`Switch preview port (currently ${displayAddress})`}
            className="control-interaction border-border-subtle/80 bg-bg-elevated hover:bg-control-hover flex h-7 max-w-[60%] min-w-0 touch-manipulation items-center gap-1.5 rounded-lg border px-2 text-xs"
          >
            {busy ? (
              <Loader2
                className="text-text-muted h-3 w-3 shrink-0 animate-spin"
                aria-hidden="true"
              />
            ) : hasError ? (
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
          <ServerMenuSection
            label="This workspace"
            servers={partitioned.workspace}
            selectedPort={selectedPort}
            onSelect={onSelectPort}
          />
          <ServerMenuSection
            label="Other servers on this computer"
            servers={partitioned.other}
            selectedPort={selectedPort}
            onSelect={onSelectPort}
          />
          <DropdownMenuItem onClick={onReturnToPicker} className="gap-2 text-xs">
            <Globe className="h-3.5 w-3.5" aria-hidden="true" />
            <span>All servers &amp; custom port…</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {!compact && serverTitle && (
        <span className="text-text-muted min-w-0 truncate text-xs">{serverTitle}</span>
      )}

      <div className="min-w-0 flex-1" />

      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="xs"
            className="touch-manipulation px-2"
            onClick={onReload}
            disabled={busy}
            aria-label="Reload preview"
          >
            <RotateCw className={cn("h-3.5 w-3.5", busy && "animate-spin")} />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <p className="text-xs">Reload preview</p>
        </TooltipContent>
      </Tooltip>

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
          <DropdownMenuItem onClick={onCopyLink} disabled={!iframeUrl} className="gap-2 text-xs">
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Copy preview link</span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onRotateLink} disabled={busy} className="gap-2 text-xs">
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Rotate link</span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onReturnToPicker} className="gap-2 text-xs">
            <Globe className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Choose another port</span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onClick={onStopSharing}
            disabled={closing}
            className="gap-2 text-xs"
          >
            <Unplug className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Stop sharing :{selectedPort}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function ServerMenuSection({
  label,
  servers,
  selectedPort,
  onSelect,
}: {
  label: string;
  servers: LocalServer[];
  selectedPort: number;
  onSelect: (port: number) => void;
}) {
  if (servers.length === 0) return null;
  return (
    <>
      <DropdownMenuLabel className="text-text-muted text-[11px] font-medium">
        {label}
      </DropdownMenuLabel>
      {servers.map((server) => (
        <DropdownMenuItem
          key={server.port}
          onClick={() => onSelect(server.port)}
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
  );
}

function ServerGroup({
  heading,
  servers,
  activePreviewByPort,
  onSelect,
}: {
  heading: string;
  servers: LocalServer[];
  activePreviewByPort: ReadonlyMap<number, string>;
  onSelect: (port: number) => void;
}) {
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
