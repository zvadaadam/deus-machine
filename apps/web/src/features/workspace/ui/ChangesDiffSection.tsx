/**
 * ChangesDiffSection — Memoized per-file section for the changes diff view.
 *
 * Files start collapsed by default so the Changes tab reads as a clean,
 * scannable index. Uses a 600px IntersectionObserver plus `!collapsed` to
 * gate `useFileDiff` via `enabled`, preventing 100+ concurrent git calls on
 * "Expand all" while keeping cached data visible during the close transition.
 *
 * Motion follows Fluid Functionalism and design/motion.md:
 * - Pure CSS row hover crossfades the file-type glyph to a chevron via IconSwap.
 * - Chevron smoothly rotates 90° (`rotate` CSS property) when open.
 * - Diff body expands/collapses through `<Collapse tier="moderate">`.
 */

import { useState, useRef, useEffect, useCallback, useMemo, memo } from "react";
import { AnimatePresence } from "framer-motion";
import { ChevronRight, UnfoldVertical, FoldVertical } from "lucide-react";
import { Collapse } from "@/components/ui/collapse";
import { CopyIcon } from "@/components/ui/copy-icon";
import { IconSwap } from "@/components/ui/icon-swap";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { cn } from "@/shared/lib/utils";
import { fileChangeLabel, renameOriginLabel } from "../lib/workspace.utils";
import { canExpandDiff, parseFileDiff } from "../lib/parseFileDiff";
import { DiffViewer } from "./DiffViewer";
import { useFileDiff } from "../api/workspace.queries";
import { PierreFileIcon } from "@/features/file-browser/lib/pierreIcons";
import type { FileChange } from "@/shared/types";

interface ChangesDiffSectionProps {
  workspaceId: string;
  fileChange: FileChange;
  collapsed: boolean;
  isActive: boolean;
  scrollRoot: HTMLDivElement | null;
  onToggle: (filePath: string) => void;
  sectionRef: (filePath: string, el: HTMLDivElement | null) => void;
}

function ChangesDiffSectionInner({
  workspaceId,
  fileChange,
  collapsed,
  isActive,
  scrollRoot,
  onToggle,
  sectionRef,
}: ChangesDiffSectionProps) {
  const filePath = fileChange.file;
  const lastSlash = filePath.lastIndexOf("/");
  const dirPath = lastSlash >= 0 ? filePath.slice(0, lastSlash + 1) : "";
  const fileName = lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const { copy, copied } = useCopyToClipboard();
  const [expandUnchanged, setExpandUnchanged] = useState(false);
  const [isNearVisible, setIsNearVisible] = useState(false);

  // Register ref for scroll-to-file and parent scroll-spy
  const refCallback = useCallback(
    (el: HTMLDivElement | null) => {
      containerRef.current = el;
      sectionRef(filePath, el);
    },
    [filePath, sectionRef]
  );

  // IntersectionObserver rooted on the Changes scroll container (600px vertical
  // margin): tracks both enter and exit so scrolling a collapsed list then clicking
  // "Expand all" only fetches files currently near the viewport.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        setIsNearVisible(entry.isIntersecting);
      },
      { root: scrollRoot, rootMargin: "600px 0px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollRoot]);

  // Keep the query key fixed so cached diff data remains visible during the
  // 120ms close transition (and when scrolled past 600px) instead of flashing "No changes".
  // Defer parseFileDiff while collapsed so mounting hundreds of cached files does zero diff parsing.
  const shouldFetch = !collapsed && isNearVisible;
  const { data, isLoading, error } = useFileDiff(workspaceId, filePath, { enabled: shouldFetch });
  const fileDiff = useMemo(
    () => (collapsed ? null : parseFileDiff(fileChange, data)),
    [collapsed, fileChange, data]
  );
  const canExpand = canExpandDiff(fileDiff);

  const handleToggle = useCallback(() => {
    onToggle(filePath);
  }, [filePath, onToggle]);

  const hasLineStats = fileChange.additions > 0 || fileChange.deletions > 0;
  const zeroDiffBadge =
    !hasLineStats &&
    (fileChange.status === "added"
      ? "new"
      : fileChange.status === "deleted"
        ? "deleted"
        : fileChange.status === "renamed"
          ? "renamed"
          : null);
  const label = fileChangeLabel(fileChange);

  return (
    <div
      ref={refCallback}
      data-diff-path={filePath}
      className={cn(
        "overflow-clip rounded-lg transition-colors",
        !collapsed && "ring-border/40 bg-background my-1 ring-1 ring-inset"
      )}
    >
      {/* Row header: true 44px mobile toggle hit target, compact 36px desktop; cohesive per-row hover */}
      <div
        className={cn(
          "group/row flex w-full items-center gap-2 rounded-lg px-2.5 transition-colors",
          collapsed
            ? "hover:bg-foreground/[0.045] bg-transparent"
            : "bg-bg-elevated/95 hover:bg-bg-raised/90 border-border/30 sticky top-0 z-[5] rounded-b-none border-b backdrop-blur-sm",
          !collapsed && isActive && "bg-bg-raised/95"
        )}
      >
        <button
          type="button"
          title={label}
          aria-label={label}
          aria-expanded={!collapsed}
          onClick={handleToggle}
          className="focus-visible:ring-primary/60 flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 text-left outline-none focus-visible:ring-2 md:min-h-9 md:py-1"
        >
          <IconSwap
            a={<PierreFileIcon fileName={fileName} size={14} className="text-text-muted" />}
            b={
              <ChevronRight
                className={cn(
                  "text-text-secondary h-3.5 w-3.5 transition-[opacity,scale,filter,transform,rotate]",
                  !collapsed && "rotate-90"
                )}
              />
            }
            showB={!collapsed}
            showBOnRowHover
            className="size-3.5"
          />

          {/* File path — directory yields space first, then long basenames truncate cleanly */}
          <span
            className={cn(
              "flex min-w-0 flex-1 items-baseline overflow-hidden text-sm transition-colors",
              fileChange.status === "deleted" && "line-through opacity-60"
            )}
          >
            {dirPath && (
              <span
                className={cn(
                  "min-w-0 truncate font-normal transition-colors",
                  collapsed
                    ? "text-text-muted group-hover/row:text-text-tertiary"
                    : "text-text-muted"
                )}
              >
                {dirPath}
              </span>
            )}
            <span
              className={cn(
                "max-w-full min-w-0 shrink-0 truncate font-medium transition-colors",
                collapsed
                  ? "text-text-secondary group-hover/row:text-foreground"
                  : "text-foreground"
              )}
            >
              {fileName}
            </span>
            {fileChange.previous_path && (
              <span className="text-text-muted min-w-0 truncate font-normal">
                {` (${renameOriginLabel(fileChange.previous_path)})`}
              </span>
            )}
          </span>

          {/* +N / -N mono stats (or subtle status badge) inside the toggle button hit area */}
          <span
            className={cn(
              "flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums transition-opacity",
              collapsed ? "opacity-85 group-hover/row:opacity-100" : "opacity-100"
            )}
          >
            {fileChange.additions > 0 && (
              <span className="text-success">+{fileChange.additions}</span>
            )}
            {fileChange.deletions > 0 && (
              <span className="text-destructive">-{fileChange.deletions}</span>
            )}
            {zeroDiffBadge && <span className="text-text-muted text-[10px]">{zeroDiffBadge}</span>}
          </span>
        </button>

        {/* Contextual row actions — revealed when expanded so collapsed rows stay clean */}
        {!collapsed && (
          <div className="flex shrink-0 items-center gap-0.5">
            {canExpand && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setExpandUnchanged((prev) => !prev);
                }}
                aria-pressed={expandUnchanged}
                aria-label={expandUnchanged ? "Show changed hunks only" : "Show full file"}
                title={expandUnchanged ? "Show changed hunks only" : "Show full file"}
                className={cn(
                  "control-interaction flex h-6 w-6 items-center justify-center rounded-md",
                  expandUnchanged
                    ? "bg-control-pressed text-foreground"
                    : "text-text-muted hover:text-text-secondary hover:bg-control-hover active:bg-control-pressed"
                )}
              >
                {expandUnchanged ? (
                  <FoldVertical className="h-3.5 w-3.5" />
                ) : (
                  <UnfoldVertical className="h-3.5 w-3.5" />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void copy(filePath);
              }}
              aria-label={copied ? "Path copied" : "Copy file path"}
              title={copied ? "Copied" : "Copy path"}
              className="control-interaction text-text-muted hover:text-text-secondary hover:bg-control-hover active:bg-control-pressed flex h-6 w-6 items-center justify-center rounded-md"
            >
              <CopyIcon copied={copied} className="size-3" />
            </button>
          </div>
        )}
      </div>

      {/* Animated diff body — Collapse uses tempo.spring.moderate on enter and tempo.moderate.exit */}
      <AnimatePresence initial={false}>
        {!collapsed && (
          <Collapse key="diff-body" tier="moderate">
            <DiffViewer
              fileChange={fileChange}
              data={data}
              fileDiff={fileDiff}
              isLoading={!data && !error && (!isNearVisible || isLoading)}
              error={error?.message}
              workspaceId={workspaceId}
              expandUnchanged={expandUnchanged}
            />
          </Collapse>
        )}
      </AnimatePresence>
    </div>
  );
}

export const ChangesDiffSection = memo(ChangesDiffSectionInner);
