// How much of a plan is used: one line per window. The ink runs up to the value and melts
// into its own faint remainder, and only a window that is all used ends solid.
import { NEARLY_USED, type KnownLimit, type Subscription } from "@shared/subscriptions";
import { cn } from "@/shared/lib/utils";
import { resetTime } from "@/shared/lib/formatters";

const FAINT = 0.18;
/** Smoothstep, so the melt has no visible edge. */
const MELT = [
  [0, 1],
  [0.25, 0.84],
  [0.5, 0.5],
  [0.75, 0.16],
  [1, 0],
] as const;

const ink = (share: number) =>
  `color-mix(in oklab, currentColor ${((FAINT + (1 - FAINT) * share) * 100).toFixed(1)}%, transparent)`;

/** The melt is centred on the value, and shortens near both ends so 3% is not 0% and 94% is not full. */
export function usageFill(usedPercent: number, melt: number): string {
  const used = Math.max(0, Math.min(100, usedPercent));
  if (used === 0) return ink(0);
  if (used === 100) return "currentColor";
  const length = `max(4px, min(${melt}px, ${2 * Math.min(used, 100 - used)}%))`;
  const from = `min(max(0px, ${used}% - ${length} / 2), 100% - ${length})`;
  const stops = MELT.map(([at, share]) => `${ink(share)} calc(${from} + ${length} * ${at})`);
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}

const tone = (usedPercent: number) =>
  usedPercent >= NEARLY_USED ? "text-warning" : "text-text-secondary";

export function UsageLine({ used, className }: { used: number; className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-usage={used}
      className={cn("block h-[3px] shrink-0 rounded-full", tone(used), className)}
      style={{ background: usageFill(used, 14) }}
    />
  );
}

/** Every window the provider reported, each with its line and its own reset. */
export function UsageColumns({
  subscription,
  now,
  roomy = false,
  className,
}: {
  subscription: Subscription;
  now: number;
  /** Wide enough on a desktop to say what the time is for. */
  roomy?: boolean;
  className?: string;
}) {
  if (!subscription.limits.length)
    return <span className={cn("text-text-muted text-xs", className)}>Usage not reported yet</span>;
  return (
    <span className={cn("grid auto-cols-fr grid-flow-col gap-3.5 text-xs tabular-nums", className)}>
      {subscription.limits.map((limit) => {
        const reset = limit.resetsAt !== undefined && limit.resetsAt <= now;
        const used = reset ? undefined : limit.usedPercent;
        return (
          <span key={limit.id} className="grid min-w-0 gap-1">
            <span className="flex justify-between gap-1.5">
              <span className="text-text-tertiary truncate">{limit.label}</span>
              <span className={used === undefined ? "text-text-muted" : tone(used)}>
                {used === undefined ? "–" : `${Math.round(used)}%`}
              </span>
            </span>
            <UsageLine used={used ?? 0} />
            <span className="text-text-muted truncate text-[10px] leading-3.5">
              {roomy && !reset && limit.resetsAt !== undefined && (
                <span className="max-sm:hidden">Resets </span>
              )}
              {reset
                ? "Reset"
                : limit.resetsAt === undefined
                  ? "\u00a0"
                  : resetTime(limit.resetsAt, now)}
            </span>
          </span>
        );
      })}
    </span>
  );
}

/** "5h 38% used, resets in 35m", for a tooltip and a screen reader. */
export function usageWords(limit: KnownLimit, now: number): string {
  const words = `${limit.label} ${Math.round(limit.usedPercent)}% used`;
  return limit.resetsAt === undefined
    ? words
    : `${words}, resets ${resetTime(limit.resetsAt, now)}`;
}
