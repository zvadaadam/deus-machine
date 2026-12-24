/**
 * What the pages shown in place of the app share: signing in, approving this device, a computer
 * that is away, the account's computers.
 */
import type { ComponentProps, ReactNode } from "react";
import { Cloud, type LucideIcon } from "lucide-react";
import { servesCloudAtRoot } from "@/shared/config/webDirectMode";
import { navigateWebPath } from "@/shared/lib/appHistory";
import { cn } from "@/shared/lib/utils";

/** The logo: DEUS, then MACHINE in its capsule, as the landing page draws it (`parts.tsx`). */
export function Wordmark() {
  return (
    <span className="text-foreground flex items-center gap-[0.35em] text-[17px] leading-none font-semibold tracking-[-0.01em]">
      DEUS
      <span className="inline-flex items-center rounded-full border-[1.5px] border-current px-[0.6em] py-[0.2em] font-mono text-[0.72em] leading-none font-medium tracking-[0.02em] uppercase">
        Machine
      </span>
    </span>
  );
}

/** A card under the logo. It scrolls by itself: the document never does. */
export function GatePage({ children }: { children: ReactNode }) {
  return (
    <main className="bg-background flex h-dvh w-full overflow-y-auto p-4 sm:p-6">
      <div className="m-auto flex w-full max-w-[392px] flex-col items-center gap-6">
        <Wordmark />
        <div className="border-border-subtle bg-bg-surface/90 flex w-full flex-col items-center gap-6 rounded-2xl border px-6 py-8 shadow-sm [--enter-y:10px] sm:px-7">
          {children}
        </div>
      </div>
    </main>
  );
}

export function GateCard({
  icon: Icon,
  away,
  heading,
  body,
  children,
  footer,
}: {
  icon: LucideIcon;
  /** Marks the icon: what this page waits for is not there now. */
  away?: boolean;
  heading: string;
  body: string;
  children: ReactNode;
  footer: ReactNode;
}) {
  return (
    <GatePage>
      <div className="enter-step flex flex-col items-center gap-4 text-center [--step:0]">
        <div className="border-border-subtle bg-muted/70 relative flex size-12 items-center justify-center rounded-xl border shadow-xs">
          <Icon className="text-foreground/85 size-5" />
          {away && (
            <span
              aria-hidden
              className="ring-bg-surface bg-warning absolute -right-1 -bottom-1 size-3 rounded-full ring-2"
            />
          )}
        </div>
        <div className="space-y-2">
          <h1 className="text-foreground text-xl font-semibold tracking-tight">{heading}</h1>
          <p className="text-text-tertiary mx-auto max-w-[316px] text-sm leading-relaxed">{body}</p>
        </div>
      </div>
      <div className="enter-step flex w-full flex-col gap-2 [--step:1]">{children}</div>
      <GateFooter>{footer}</GateFooter>
    </GatePage>
  );
}

export function GateFooter({ children }: { children: ReactNode }) {
  return (
    <div className="enter-step border-border-subtle/70 flex w-full flex-wrap items-center justify-center gap-x-5 gap-y-2 border-t pt-4 [--step:2]">
      {children}
    </div>
  );
}

/** A quiet way out, under the page's main action. */
export function GateLink({
  icon: Icon,
  className,
  children,
  ...props
}: ComponentProps<"button"> & { icon: LucideIcon }) {
  return (
    <button
      type="button"
      className={cn(
        "control-interaction text-text-tertiary hover:text-foreground inline-flex items-center gap-1.5 rounded-md text-xs font-medium",
        className
      )}
      {...props}
    >
      <Icon className="size-3.5" />
      {children}
    </button>
  );
}

/** To the cloud app at `/`, where this build serves it. */
export function CloudLink() {
  if (!servesCloudAtRoot()) return null;
  return (
    <GateLink icon={Cloud} onClick={() => navigateWebPath("/")}>
      Deus Cloud
    </GateLink>
  );
}
