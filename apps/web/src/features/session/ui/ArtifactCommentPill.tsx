import { useState } from "react";
import { MessageSquare } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { ArtifactViewerModal } from "@/features/artifacts";
import type { ArtifactCommentReference } from "../lib/parseArtifactCommentTags";

interface ArtifactCommentPillProps {
  comment: ArtifactCommentReference;
}

export function ArtifactCommentPill({ comment }: ArtifactCommentPillProps) {
  const [viewerOpen, setViewerOpen] = useState(false);
  const label = comment.text.trim() || "Artifact feedback";
  const targetLabel =
    comment.kind === "stroke"
      ? "Freehand sketch"
      : comment.selectors.length > 1
        ? `${comment.selectors.length} elements`
        : comment.selectors[0] || "Element";
  const canOpen = Boolean(comment.artifactId);

  return (
    <span className="inline min-w-0 align-baseline">
      <TooltipProvider delayDuration={200}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              disabled={!canOpen}
              onClick={() => {
                if (canOpen) setViewerOpen(true);
              }}
              className="bg-primary/12 border-primary/20 text-foreground hover:bg-primary/18 inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0.5 align-baseline text-xs leading-tight font-medium shadow-[inset_0_1px_0_color-mix(in_oklch,var(--background)_50%,transparent)] transition-colors disabled:cursor-default"
            >
              <MessageSquare className="text-primary inline-block h-3 w-3 shrink-0" />
              <span className="text-foreground/60 text-2xs shrink-0 font-mono">
                {comment.title} #{comment.number}
              </span>
              <span className="truncate text-left">{label}</span>
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-sm">
            <div className="flex flex-col gap-1.5">
              <p className="text-2xs font-mono break-all">
                .context/artifacts/{comment.directory}/index.html · v{comment.version}
              </p>
              <p className="text-muted-foreground text-2xs font-mono break-all">
                {comment.kind === "element" && comment.selectors.length > 0
                  ? comment.selectors.join(", ")
                  : targetLabel}
              </p>
              {comment.text && (
                <p className="text-foreground text-xs whitespace-pre-wrap">{comment.text}</p>
              )}
              {canOpen && (
                <p className="text-muted-foreground text-[10px]">
                  Click to open in artifact viewer
                </p>
              )}
            </div>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>

      {viewerOpen && canOpen && (
        <ArtifactViewerModal
          artifactId={comment.artifactId}
          initialVersion={comment.version}
          initialCommentMode
          initialCommentNumber={comment.number}
          open={viewerOpen}
          onOpenChange={setViewerOpen}
        />
      )}
    </span>
  );
}
