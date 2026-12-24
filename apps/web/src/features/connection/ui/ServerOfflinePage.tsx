/**
 * ServerOfflinePage — full-page state when the backend is unreachable.
 *
 * Two variants:
 *   "desktop" — "Desktop app not detected", primary retry + live waiting indicator
 *   "relay"   — "Your computer isn't connected", Cloud / Computers actions + integrated Retry
 */

import { Cloud, Monitor, MonitorOff, RefreshCw, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { GateCard, GateLink } from "@/shared/components/Gate";
import { servesCloudAtRoot } from "@/shared/config/webDirectMode";
import { navigateWebPath } from "@/shared/lib/appHistory";
import { limitTime } from "@/shared/lib/formatters";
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
  const showCloud = variant === "relay" && servesCloudAtRoot();
  const hostDisconnectedAt = useHostDisconnectedAt();
  const statusLabel =
    variant === "relay" && hostDisconnectedAt !== null
      ? `Offline since ${limitTime(hostDisconnectedAt)}`
      : "Waiting for connection…";

  return (
    <GateCard
      icon={variant === "relay" ? MonitorOff : WifiOff}
      away
      heading={copy.heading}
      body={copy.body}
      footer={
        <>
          <span className="text-text-tertiary inline-flex items-center gap-2 text-xs">
            <span className="relative flex size-2 shrink-0" aria-hidden>
              <span className="bg-warning/40 absolute inline-flex h-full w-full rounded-full motion-safe:animate-pulse" />
              <span className="bg-warning/90 relative inline-flex size-2 rounded-full" />
            </span>
            {statusLabel}
          </span>
          {variant === "relay" && (
            <GateLink icon={RefreshCw} className="ml-auto" onClick={onRetry}>
              Retry
            </GateLink>
          )}
        </>
      }
    >
      {showCloud && (
        <Button className="h-10 w-full gap-2" onClick={() => navigateWebPath("/")}>
          <Cloud className="size-4" />
          Open Deus Cloud
        </Button>
      )}
      {variant === "desktop" ? (
        <Button className="h-10 w-full gap-2" onClick={onRetry}>
          <RefreshCw className="size-4" />
          Try again
        </Button>
      ) : (
        <Button
          variant={showCloud ? "outline" : "default"}
          className="h-10 w-full gap-2"
          onClick={() => navigateWebPath("/connect")}
        >
          <Monitor className="size-4" />
          Your computers
        </Button>
      )}
    </GateCard>
  );
}
