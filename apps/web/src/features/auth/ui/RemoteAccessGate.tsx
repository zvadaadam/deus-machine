/**
 * Hosted web & relay auth gates: branded Deus sign-in before entering cloud or
 * remote computer workspaces, plus recovery actions when a computer is missing.
 */
import { useEffect } from "react";
import { ArrowRight, Cloud, LogOut, Monitor, MonitorOff, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { beginWebCloudLogin } from "@/features/session/cloud/webCloudDirectConfig";
import { servesCloudAtRoot } from "@/shared/config/webDirectMode";
import { navigateWebPath } from "@/shared/lib/appHistory";
import { native } from "@/platform";
import { stashPairCode } from "../lib/pairing-link";

function GateCard({
  icon,
  heading,
  body,
  children,
  footer,
}: {
  icon: React.ReactNode;
  heading: string;
  body: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  return (
    <div className="bg-background flex min-h-dvh w-full items-center justify-center p-4 sm:p-6">
      <div className="border-border-subtle bg-bg-surface/90 flex w-full max-w-[392px] flex-col items-center gap-6 rounded-2xl border px-6 py-8 text-center shadow-sm [--enter-y:10px] sm:px-7">
        <div className="enter-step flex flex-col items-center gap-4 [--step:0]">
          {icon}
          <div className="space-y-2">
            <h1 className="text-foreground text-xl font-semibold tracking-tight">{heading}</h1>
            <p className="text-muted-foreground mx-auto max-w-[316px] text-sm leading-relaxed">
              {body}
            </p>
          </div>
        </div>
        <div className="enter-step flex w-full flex-col gap-2 [--step:1]">{children}</div>
        {footer && (
          <div className="enter-step border-border-subtle/70 flex w-full flex-wrap items-center justify-center gap-x-5 gap-y-2 border-t pt-4 [--step:2]">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

const returnPath = () => `${window.location.pathname}${window.location.search}`;

/**
 * Branded sign-in gate for hosted web (`web-direct` and `relay` routes).
 * Replaces abrupt pre-mount redirects to raw AuthKit with a clear, intentional
 * entry screen.
 */
export function WebSignInGate({ serverId }: { serverId?: string }) {
  useEffect(() => {
    // Preserve any pairing link fragment across the sign-in redirect.
    if (serverId) stashPairCode(serverId);
  }, [serverId]);

  const isComputer = Boolean(serverId);
  const heading = isComputer ? "Sign in to reach your computer" : "Sign in to Deus";
  const body = isComputer
    ? "Sign in with the Deus account running on your computer to pick up right where you left off."
    : "Access your cloud workspaces and connected computers from any browser.";

  return (
    <GateCard
      icon={
        <div className="bg-foreground flex size-11 items-center justify-center rounded-xl shadow-xs">
          <span className="text-background text-base font-bold tracking-tight">D</span>
        </div>
      }
      heading={heading}
      body={body}
      footer={
        isComputer && servesCloudAtRoot() ? (
          <button
            type="button"
            onClick={() => navigateWebPath("/")}
            className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-xs font-medium transition-colors"
          >
            <Cloud className="size-3.5" />
            Deus Cloud
          </button>
        ) : undefined
      }
    >
      <Button className="h-10 w-full gap-2" onClick={() => beginWebCloudLogin(returnPath())}>
        Continue with Deus
        <ArrowRight className="size-4" />
      </Button>
      <p className="text-text-muted pt-1 text-xs">
        Your session stays signed in across tabs in this browser.
      </p>
    </GateCard>
  );
}

/** The relay serves a computer only to its own account: sign in first. */
export function RelaySignInPage({ serverId }: { serverId: string }) {
  return <WebSignInGate serverId={serverId} />;
}

/** Deus Cloud has no such computer for this account (removed, or another account's). */
export function MachineUnavailablePage({ onRetry }: { onRetry: () => void }) {
  async function handleSwitchAccount() {
    await native.deusCloud.signOut();
    beginWebCloudLogin(returnPath());
  }

  return (
    <GateCard
      icon={
        <div className="border-border-subtle bg-muted/70 flex size-12 items-center justify-center rounded-xl border shadow-xs">
          <MonitorOff className="text-foreground/85 size-5" />
        </div>
      }
      heading="This computer isn't on your account"
      body="It may have been removed, or it's signed in to a different Deus account. Turn on Remote access in Deus on that computer, signed in to this account."
      footer={
        <>
          {servesCloudAtRoot() && (
            <button
              type="button"
              onClick={() => navigateWebPath("/")}
              className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-xs font-medium transition-colors"
            >
              <Cloud className="size-3.5" />
              Deus Cloud
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleSwitchAccount()}
            className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-xs font-medium transition-colors"
          >
            <LogOut className="size-3.5" />
            Switch account
          </button>
        </>
      }
    >
      <Button className="h-10 w-full gap-2" onClick={() => navigateWebPath("/connect")}>
        <Monitor className="size-4" />
        Your computers
      </Button>
      <Button variant="outline" className="h-10 w-full gap-2" onClick={onRetry}>
        <RefreshCw className="size-4" />
        Try again
      </Button>
    </GateCard>
  );
}
