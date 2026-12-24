/**
 * Hosted web & relay auth gates: the sign-in page before cloud or remote computer
 * workspaces, plus recovery actions when a computer is missing.
 */
import { useEffect, useState } from "react";
import { LogOut, Monitor, MonitorOff, RefreshCw } from "lucide-react";
import boardDark from "@/assets/sign-in/board-dark.webp";
import boardLight from "@/assets/sign-in/board-light.webp";
import phoneDark from "@/assets/sign-in/phone-dark.webp";
import phoneLight from "@/assets/sign-in/phone-light.webp";
import { Button } from "@/components/ui/button";
import { beginWebCloudLogin } from "@/features/session/cloud/webCloudDirectConfig";
import { CloudLink, GateCard, GateLink, Wordmark } from "@/shared/components/Gate";
import { navigateWebPath } from "@/shared/lib/appHistory";
import { cn } from "@/shared/lib/utils";
import { useTheme } from "@/shared/theme/ThemeProvider";
import { native } from "@/platform";
import { stashPairCode } from "../lib/pairing-link";

const returnPath = () => `${window.location.pathname}${window.location.search}`;

/**
 * The sign-in page of the hosted web: the action, then the app. Beside it on a wide window,
 * below it on a narrow one, where a phone gets the app's phone layout. The picture shows once
 * it has arrived, and never larger than its capture stays sharp on a Retina screen.
 */
export function WebSignInGate({ serverId }: { serverId?: string }) {
  const dark = useTheme().actualTheme === "dark";
  const [pictured, setPictured] = useState(false);

  useEffect(() => {
    // Preserve any pairing link fragment across the sign-in redirect.
    if (serverId) stashPairCode(serverId);
  }, [serverId]);

  return (
    <main className="bg-background h-dvh overflow-x-hidden overflow-y-auto">
      <div className="flex h-full min-h-[600px] flex-col lg:grid lg:grid-cols-[1fr_min(58%,100%-460px,1000px)]">
        <div className="flex flex-col px-6 pt-8 sm:px-12 sm:pt-10 lg:items-center">
          <div className="flex w-full max-w-[340px] flex-1 flex-col">
            <Wordmark />
            <div className="enter-step flex flex-col items-start py-12 sm:py-20 lg:my-auto lg:pt-0 lg:pb-24">
              <h1 className="text-foreground text-3xl font-semibold text-balance">
                {serverId ? "Sign in to reach your computer" : "Sign in to Deus"}
              </h1>
              <p className="text-text-tertiary mt-3 mb-8 text-lg leading-normal text-balance">
                {serverId
                  ? "Use the Deus account that computer is signed in to."
                  : "Your cloud workspaces and your own computers, from this browser."}
              </p>
              <Button
                className="mb-5 h-11 w-full text-base font-medium"
                onClick={() => beginWebCloudLogin(returnPath())}
              >
                Continue with Deus
              </Button>
              {serverId && <CloudLink />}
            </div>
          </div>
        </div>
        <picture className="@container flex min-h-0 flex-1 items-center px-6 sm:pr-0 sm:pb-10 sm:pl-12 lg:pt-10 lg:pl-0">
          <source media="(width < 40rem)" srcSet={dark ? phoneDark : phoneLight} />
          <img
            src={dark ? boardDark : boardLight}
            alt="The Deus app: on a board, the coordinator reports what its agents finished and asks one question."
            width={2208}
            height={1817}
            onLoad={() => setPictured(true)}
            className={cn(
              "border-border-strong tempo-slow h-full w-full rounded-t-2xl border border-b-0 object-cover object-left-top shadow-lg transition-opacity sm:max-h-[min(908px,108cqw)] sm:rounded-l-2xl sm:rounded-r-none sm:border-r-0 sm:border-b",
              !pictured && "opacity-0"
            )}
          />
        </picture>
      </div>
    </main>
  );
}

export function SwitchAccountLink() {
  async function handleSwitchAccount() {
    await native.deusCloud.signOut();
    beginWebCloudLogin(returnPath());
  }
  return (
    <GateLink icon={LogOut} onClick={() => void handleSwitchAccount()}>
      Switch account
    </GateLink>
  );
}

/** Deus Cloud has no such computer for this account (removed, or another account's). */
export function MachineUnavailablePage({ onRetry }: { onRetry: () => void }) {
  return (
    <GateCard
      icon={MonitorOff}
      heading="This computer isn't on your account"
      body="It may have been removed, or it's signed in to a different Deus account. Turn on Remote access in Deus on that computer, signed in to this account."
      footer={
        <>
          <CloudLink />
          <SwitchAccountLink />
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
