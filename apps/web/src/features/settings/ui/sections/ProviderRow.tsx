import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/shared/lib/utils";

export type ProviderTone = "ready" | "neutral" | "warn" | "error" | "accent";

const DOT_TONES: Record<ProviderTone, string> = {
  ready: "bg-accent-green",
  warn: "bg-warning",
  error: "bg-destructive",
  accent: "bg-accent-blue",
  neutral: "bg-muted-foreground/50",
};

const PILL_TONES: Record<ProviderTone, string> = {
  ready: "bg-accent-green/12 text-accent-green",
  warn: "bg-warning/15 text-warning",
  error: "bg-destructive-tint text-accent-red-muted",
  accent: "bg-accent-blue-surface text-accent-blue",
  neutral: "bg-bg-muted text-text-secondary",
};

export function MetaPill({
  children,
  tone = "neutral",
  dot = false,
  pill = false,
  className,
}: {
  children: ReactNode;
  tone?: ProviderTone;
  /** Show a leading status dot matching `tone`. */
  dot?: boolean;
  /** Use full pill rounding (e.g. tab count badges). */
  pill?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] leading-tight font-medium",
        pill ? "rounded-full leading-none" : "rounded-md",
        dot && tone === "ready" ? "bg-bg-muted/80 text-text-secondary" : PILL_TONES[tone],
        className
      )}
    >
      {dot && <span aria-hidden="true" className={cn("size-1.5 rounded-full", DOT_TONES[tone])} />}
      {children}
    </span>
  );
}

export function StatusDot({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: ProviderTone;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap",
        tone === "error" ? "text-accent-red-muted" : "text-text-secondary"
      )}
    >
      <span aria-hidden="true" className={cn("size-1.5 rounded-full", DOT_TONES[tone])} />
      {children}
    </span>
  );
}

export function ProviderRow({
  icon,
  name,
  badges,
  detail,
  status,
  action,
  disclosure,
  className,
}: {
  icon: ReactNode;
  name: ReactNode;
  badges?: ReactNode;
  detail?: ReactNode;
  status?: ReactNode;
  action?: ReactNode;
  disclosure?: { expanded: boolean; toggle: () => void };
  className?: string;
}) {
  const content = (
    <>
      <span className="text-text-secondary grid size-6 shrink-0 place-items-center">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-1.5">
          <span className="text-foreground text-sm font-medium break-words">{name}</span>
          {badges}
        </span>
        {detail && (
          <span className="text-text-secondary mt-0.5 block text-xs break-words">{detail}</span>
        )}
      </span>
      {status}
    </>
  );
  return (
    <div
      data-provider-row=""
      className={cn(
        "flex min-w-0 items-center gap-3",
        disclosure ? "px-2 py-2.5" : "px-4 py-3.5",
        className
      )}
    >
      {disclosure ? (
        <button
          type="button"
          aria-expanded={disclosure.expanded}
          onClick={disclosure.toggle}
          className="control-interaction flex min-w-0 flex-1 items-center gap-3 rounded-md text-left"
        >
          {content}
          <ChevronRight
            className={cn(
              "text-text-muted size-3.5 shrink-0 transition-transform",
              disclosure.expanded && "rotate-90"
            )}
          />
        </button>
      ) : (
        content
      )}
      {action}
    </div>
  );
}
