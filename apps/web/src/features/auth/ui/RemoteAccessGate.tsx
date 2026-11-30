/**
 * Hosted web & relay auth gates: branded Deus sign-in before entering cloud or
 * remote computer workspaces, plus recovery actions when a computer is missing.
 */
import { useEffect } from "react";
import { ArrowRight, Cloud, LogOut, Monitor } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConnectionIllustration } from "@/features/connection/ui/ConnectionIllustration";
import { beginWebCloudLogin } from "@/features/session/cloud/webCloudDirectConfig";
import { servesCloudAtRoot } from "@/shared/config/webDirectMode";
import { navigateWebPath } from "@/shared/lib/appHistory";
import { native } from "@/platform";
import { stashPairCode } from "../lib/pairing-link";

function GateLayout({
  heading,
  body,
  children,
  footer,
}: {
  heading: string;
  body: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  return (
    <div className="bg-background flex min-h-dvh w-full items-center justify-center p-6">
      <div className="flex w-full max-w-[380px] flex-col items-center gap-6 text-center [--enter-y:12px]">
        <div className="enter-step">
          <ConnectionIllustration className="w-[240px] opacity-80" />
        </div>
        <div className="enter-step space-y-2 [--step:1]">
          <h1 className="text-foreground text-xl font-semibold tracking-tight">{heading}</h1>
          <p className="text-muted-foreground mx-auto max-w-[340px] text-sm leading-relaxed">
            {body}
          </p>
        </div>
        <div className="enter-step flex flex-wrap items-center justify-center gap-2 [--step:2]">
          {children}
        </div>
        {footer && (
          <div className="enter-step flex flex-wrap items-center justify-center gap-4 pt-1 [--step:3]">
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
    <div className="bg-background flex min-h-dvh w-full items-center justify-center p-6">
      <div className="border-border-subtle bg-bg-surface/80 flex w-full max-w-[400px] flex-col items-center gap-7 rounded-2xl border px-7 py-9 text-center shadow-sm [--enter-y:10px]">
        <div className="enter-step flex flex-col items-center gap-4 [--step:0]">
          <div className="bg-foreground flex size-11 items-center justify-center rounded-xl shadow-xs">
            <span className="text-background text-base font-bold tracking-tight">D</span>
          </div>
          <div className="space-y-2">
            <h1 className="text-foreground text-xl font-semibold tracking-tight">{heading}</h1>
            <p className="text-muted-foreground text-sm leading-relaxed">{body}</p>
          </div>
        </div>

        <div className="enter-step w-full space-y-3 [--step:1]">
          <Button className="h-10 w-full gap-2" onClick={() => beginWebCloudLogin(returnPath())}>
            Continue with Deus
            <ArrowRight className="size-4" />
          </Button>
          <p className="text-text-muted text-xs">
            Your session stays signed in across tabs in this browser.
          </p>
        </div>

        {isComputer && servesCloudAtRoot() && (
          <div className="enter-step border-border-subtle/70 flex w-full items-center justify-center gap-4 border-t pt-4 [--step:2]">
            <button
              type="button"
              onClick={() => navigateWebPath("/")}
              className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-xs transition-colors"
            >
              <Cloud className="size-3.5" />
              Deus Cloud
            </button>
          </div>
        )}
      </div>
    </div>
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
    <GateLayout
      heading="This computer isn't on your account"
      body="It may have been removed, or it is signed in to a different Deus account. Turn on Remote access in Deus on that computer, signed in to this account."
      footer={
        <>
          {servesCloudAtRoot() && (
            <button
              type="button"
              onClick={() => navigateWebPath("/")}
              className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-xs transition-colors"
            >
              <Cloud className="size-3.5" />
              Deus Cloud
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleSwitchAccount()}
            className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-xs transition-colors"
          >
            <LogOut className="size-3.5" />
            Switch account
          </button>
        </>
      }
    >
      <Button size="sm" onClick={() => navigateWebPath("/connect")}>
        <Monitor className="mr-1.5 size-3.5" />
        Your computers
      </Button>
      <Button variant="outline" size="sm" onClick={onRetry}>
        Try again
      </Button>
    </GateLayout>
  );
}
