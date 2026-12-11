import { useMemo, useState } from "react";
import { X } from "lucide-react";
import { m } from "framer-motion";
import {
  classifyPastedText,
  formatPastedTextStats,
  type PastedTextKind,
} from "@shared/pasted-text";
import { tempo } from "@/shared/lib/tempo";
import { cn } from "@/shared/lib/utils";
import { PASTE_KIND_BADGE_CLASS, PastedTextModal } from "./PastedTextModal";

interface PastedTextChipProps {
  kind: PastedTextKind;
  title: string;
  lines?: number;
  bytes?: number;
  onClick: () => void;
  onRemove?: () => void;
  variant?: "composer" | "sent" | "bubble";
  className?: string;
}

export function PastedTextChip({
  kind,
  title,
  lines,
  bytes,
  onClick,
  onRemove,
  variant = "composer",
  className,
}: PastedTextChipProps) {
  const stats = formatPastedTextStats(lines, bytes);
  const ariaLabel = `Open pasted ${kind}: ${title}${stats ? ` (${stats})` : ""}`;

  return (
    <div
      data-no-thread-open="true"
      className={cn(
        "group relative inline-flex max-w-[270px] min-w-0 shrink-0 items-center",
        variant !== "composer" && "max-w-[300px]",
        className
      )}
    >
      <button
        type="button"
        onClick={onClick}
        aria-label={ariaLabel}
        title={stats ? `${title} · ${stats}` : title}
        className={cn(
          "control-interaction flex min-h-9 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors pointer-coarse:min-h-11",
          variant === "bubble"
            ? "border-border-default bg-background/75 hover:border-border-strong hover:bg-background/95 dark:bg-background/45 dark:hover:bg-background/70"
            : "border-border-default bg-bg-surface hover:border-border-strong hover:bg-control-hover/70",
          onRemove && "pr-7 pointer-coarse:pr-9"
        )}
      >
        <span
          className={cn(
            "inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 font-mono text-[10px] leading-none font-semibold tracking-wide uppercase",
            PASTE_KIND_BADGE_CLASS[kind]
          )}
        >
          {kind}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-foreground truncate text-xs leading-tight font-medium">
            {title}
          </span>
          {stats && (
            <span className="text-text-muted truncate text-[10px] leading-tight tabular-nums">
              {stats}
            </span>
          )}
        </span>
      </button>

      {onRemove && (
        <button
          type="button"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onRemove();
          }}
          aria-label="Remove pasted text"
          title="Remove pasted text"
          className="control-interaction text-text-muted hover:text-foreground hover:bg-control-hover active:bg-control-pressed absolute right-1.5 flex size-5 items-center justify-center rounded-md opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:right-1 pointer-coarse:size-7 pointer-coarse:opacity-100"
        >
          <X className="size-3" aria-hidden />
        </button>
      )}
    </div>
  );
}

interface PastedTextCardProps {
  content: string;
  onRemove: () => void;
  onUpdate?: (nextContent: string) => void;
  onExpand?: () => void;
  expandDisabledReason?: string;
}

export function PastedTextCard({
  content,
  onRemove,
  onUpdate,
  onExpand,
  expandDisabledReason,
}: PastedTextCardProps) {
  const [open, setOpen] = useState(false);
  const meta = useMemo(() => classifyPastedText(content), [content]);

  return (
    <>
      <m.div
        layout
        initial={{ opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.96, transition: tempo.moderate.exit }}
        transition={tempo.moderate}
        className="shrink-0"
      >
        <PastedTextChip
          kind={meta.kind}
          title={meta.title}
          lines={meta.lines}
          bytes={meta.bytes}
          variant="composer"
          onClick={() => setOpen(true)}
          onRemove={onRemove}
        />
      </m.div>

      <PastedTextModal
        open={open}
        onOpenChange={setOpen}
        title={meta.title}
        kind={meta.kind}
        lines={meta.lines}
        bytes={meta.bytes}
        content={content}
        onSave={onUpdate}
        onExpand={onExpand}
        expandDisabledReason={expandDisabledReason}
        onRemove={onRemove}
      />
    </>
  );
}
