/**
 * ServerOfflinePage — full-page state when the backend is unreachable.
 *
 * Shares the hosted-web gate card geometry, typography, and contrast polish
 * with WebSignInGate, MachineUnavailablePage, PairGatePage, and ConnectPage.
 *
 * Two variants:
 *   "desktop" — "Desktop app not detected", primary retry + live waiting indicator
 *   "relay"   — "Your computer isn't connected", Cloud / Computers actions + integrated Retry
 */

import { Cloud, Monitor, MonitorOff, RefreshCw, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { servesCloudAtRoot } from "@/shared/config/webDirectMode";
import { navigateWebPath } from "@/shared/lib/appHistory";
import { limitTime } from "@/shared/lib/formatters";
import { cn } from "@/shared/lib/utils";
import { useHostDisconnectedAt } from "../hooks/useHostDisconnectedAt";

interface ServerOfflinePageProps {
  onRetry: () => void;
  variant: "desktop" | "relay";
}

const COPY = {
  desktop: {
    heading: "Desktop app not detected",
    body: "Open the Deus desktop app to connect this browser session to your agents and workspaces.",
  },
  relay: {
    heading: "Your computer isn't connected",
    body: "Make sure the Deus desktop app is running on your computer. This page reconnects automatically once it's back online.",
  },
} as const;

export function ServerOfflinePage({ onRetry, variant }: ServerOfflinePageProps) {
  const copy = COPY[variant];
  const StatusIcon = variant === "relay" ? MonitorOff : WifiOff;
  const showCloud = variant === "relay" && servesCloudAtRoot();
  const hostDisconnectedAt = useHostDisconnectedAt();
  const statusLabel =
    variant === "relay" && hostDisconnectedAt !== null
      ? `Offline since ${limitTime(hostDisconnectedAt)}`
      : "Waiting for connection…";

  return (
    <div className="bg-background flex min-h-dvh w-full items-center justify-center p-4 sm:p-6">
      <div className="border-border-subtle bg-bg-surface/90 flex w-full max-w-[392px] flex-col items-center gap-6 rounded-2xl border px-6 py-8 text-center shadow-sm [--enter-y:10px] sm:px-7">
        <div className="enter-step flex flex-col items-center gap-4 [--step:0]">
          <div className="border-border-subtle bg-muted/70 relative flex size-12 items-center justify-center rounded-xl border shadow-xs">
            <StatusIcon className="text-foreground/85 size-5" />
            <span
              aria-hidden
              className="ring-bg-surface absolute -right-1 -bottom-1 size-3 rounded-full bg-amber-500 ring-2"
            />
          </div>
          <div className="space-y-2">
            <h1 className="text-foreground text-xl font-semibold tracking-tight">{copy.heading}</h1>
            <p className="text-muted-foreground mx-auto max-w-[316px] text-sm leading-relaxed">
              {copy.body}
            </p>
          </div>
        </div>

        <div className="enter-step flex w-full flex-col gap-2 [--step:1]">
          {variant === "desktop" ? (
            <Button className="h-10 w-full gap-2" onClick={onRetry}>
              <RefreshCw className="size-4" />
              Try again
            </Button>
          ) : (
            <>
              {showCloud && (
                <Button className="h-10 w-full gap-2" onClick={() => navigateWebPath("/")}>
                  <Cloud className="size-4" />
                  Open Deus Cloud
                </Button>
              )}
              <Button
                variant={showCloud ? "outline" : "default"}
                className="h-10 w-full gap-2"
                onClick={() => navigateWebPath("/connect")}
              >
                <Monitor className="size-4" />
                Your computers
              </Button>
            </>
          )}
        </div>

        <div
          className={cn(
            "enter-step border-border-subtle/70 flex w-full items-center gap-3 border-t pt-4 [--step:2]",
            variant === "relay" ? "justify-between" : "justify-center"
          )}
        >
          <span className="text-muted-foreground inline-flex items-center gap-2 text-xs">
            <span className="relative flex size-2 shrink-0" aria-hidden>
              <span className="absolute inline-flex h-full w-full rounded-full bg-amber-500/40 motion-safe:animate-pulse" />
              <span className="relative inline-flex size-2 rounded-full bg-amber-500/90" />
            </span>
            {statusLabel}
          </span>
          {variant === "relay" && (
            <button
              type="button"
              onClick={onRetry}
              className="text-muted-foreground hover:bg-muted/70 hover:text-foreground inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors"
            >
              <RefreshCw className="size-3" />
              Retry
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
