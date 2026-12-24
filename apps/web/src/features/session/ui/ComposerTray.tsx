import type { ReactNode } from "react";
import { AnimatePresence, m, useReducedMotion } from "framer-motion";
import { Loader2 } from "lucide-react";
import { Collapse } from "@/components/ui/collapse";
import { useAgentInstall } from "@/features/settings/api/settings.queries";
import { tempo } from "@/shared/lib/tempo";
import { cn } from "@/shared/lib/utils";

const surface =
  "bg-bg-muted dark:bg-bg-surface border-border-strong overflow-hidden rounded-t-2xl border";
const tint = "bg-control-hover";

export function ComposerTray({ children }: { children: ReactNode }) {
  const rise = useReducedMotion() ? 0 : 4;
  // The queue sets the first grid row's height. Both trays tuck another rem under the input.
  return (
    <m.div
      className={cn(
        surface,
        "absolute inset-x-2 bottom-0 row-[1/2] -mb-4 flex min-h-[calc(100%+1rem)] flex-col"
      )}
      onMouseDown={(event) => event.preventDefault()}
      initial={{ opacity: 0, y: rise }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: rise, transition: tempo.fast.exit }}
      transition={tempo.fast}
    >
      <div
        className={cn(tint, "box-content flex max-h-(--tray-cap) grow flex-col justify-end pb-4")}
      >
        {children}
      </div>
    </m.div>
  );
}

export function QueueTray({
  hasRows,
  workingHarness,
  children,
}: {
  hasRows: boolean;
  workingHarness: string | null;
  children: ReactNode;
}) {
  const install = useAgentInstall(workingHarness);
  return (
    <div className="relative isolate row-start-1 mx-2 flex max-h-[min(12rem,25dvh,var(--tray-cap))] flex-col">
      <AnimatePresence initial={false}>
        {(hasRows || install) && (
          <m.div
            key="surface"
            aria-hidden="true"
            className={cn(surface, "pointer-events-none absolute inset-x-0 top-0 -bottom-4 -z-10")}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: tempo.moderate.exit }}
            transition={tempo.moderate}
          >
            <div className={cn(tint, "size-full")} />
          </m.div>
        )}
        {install && (
          <Collapse key="install" className="relative isolate shrink-0 rounded-t-2xl">
            <div
              aria-hidden
              className="bg-primary/25 dark:bg-primary/20 tempo-moderate ease-move pointer-events-none absolute inset-0 -z-10 origin-left transition-transform"
              style={{ transform: `scaleX(${(install.percent ?? 0) / 100})` }}
            />
            <div className="text-text-secondary flex min-h-8 items-center gap-2 px-4 text-xs">
              <Loader2 aria-hidden className="size-3.5 shrink-0 animate-spin" />
              <span role="status" className="truncate">
                Installing {install.label}
              </span>
              {install.percent !== undefined && install.percent < 100 && (
                <span className="ml-auto shrink-0 tabular-nums">{install.percent}%</span>
              )}
            </div>
          </Collapse>
        )}
      </AnimatePresence>
      <div
        role="group"
        aria-label="Queued messages"
        {...(!hasRows && { inert: "" })}
        className="isolate overflow-y-auto px-2 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11"
      >
        {children}
      </div>
    </div>
  );
}
