import { Check, Loader2 } from "lucide-react";
import { cn } from "@/shared/lib/utils";
import { parseGitProgress, type ParsedGitProgress } from "../lib/gitProgress";

interface GitProgressCardProps {
  /** Pre-parsed git progress (takes precedence over raw `line` / `statusMessage`). */
  progress?: ParsedGitProgress;
  /** Latest raw git progress line received from the stream. */
  line?: string | null;
  /** High-level status override (e.g. "Adding repository..."). */
  statusMessage?: string | null;
  /** Phase label shown before any progress line arrives. */
  fallbackPhase?: string;
  className?: string;
}

export function GitProgressCard({
  progress: preParsed,
  line,
  statusMessage,
  fallbackPhase = "Connecting",
  className,
}: GitProgressCardProps) {
  const progress = preParsed ?? parseGitProgress(line, { statusMessage, fallbackPhase });
  const isComplete = progress.percent === 100 && progress.phase === "Clone complete";

  return (
    <div
      data-slot="git-progress-card"
      className={cn(
        "border-border-default bg-bg-surface flex min-w-0 flex-col gap-2 overflow-hidden rounded-xl border px-3.5 py-3",
        className
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          {isComplete ? (
            <Check className="text-success size-3.5 shrink-0" />
          ) : (
            <Loader2 className="text-text-tertiary size-3.5 shrink-0 animate-spin" />
          )}
          <span className="text-text-primary min-w-0 truncate text-xs font-medium">
            {progress.phase}
          </span>
        </div>
        {progress.percent !== null && (
          <span className="text-text-secondary shrink-0 font-mono text-[11px] font-medium tabular-nums">
            {progress.percent}%
          </span>
        )}
      </div>

      <div
        role="progressbar"
        aria-label={progress.phase}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress.percent ?? undefined}
        className="bg-bg-muted relative h-1.5 w-full overflow-hidden rounded-full"
      >
        {progress.percent !== null ? (
          <div
            className="bg-primary tempo-moderate h-full rounded-full transition-[width]"
            style={{ width: `${progress.percent}%` }}
          />
        ) : (
          <div className="bg-primary/60 animate-shimmer h-full w-full rounded-full" />
        )}
      </div>

      {progress.detail && (
        <p
          className="text-text-muted min-w-0 truncate font-mono text-[11px] tabular-nums"
          title={progress.detail}
        >
          {progress.detail}
        </p>
      )}
    </div>
  );
}
