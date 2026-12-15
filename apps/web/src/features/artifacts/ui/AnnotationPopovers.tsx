import { ArrowDownLeft, Trash2, X } from "lucide-react";
import type { ArtifactComment } from "@shared/artifacts";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { DraftAnnotation } from "../lib/annotationState";

// Position against the viewport of the artifact, including after a resize.
// Long comments scroll inside the popover so the actions stay reachable.
function popoverPosition(x: number, y: number, height: number) {
  return {
    left: `clamp(8px, ${x}px, 100% - 18rem - 8px)`,
    top: `clamp(8px, ${y}px, 100% - ${height}rem - 8px)`,
    width: "min(18rem, 100% - 16px)",
    maxHeight: `min(${height}rem, 100% - 16px)`,
  };
}

interface AnnotationPinPopoverProps {
  destination: string | null;
  comment: ArtifactComment;
  x: number;
  y: number;
  isOpen: boolean;
  onToggle: () => void;
  onAttachAgain: () => void;
  onDelete: () => void;
  onClose: () => void;
}

export function AnnotationPinPopover({
  comment,
  destination,
  x,
  y,
  isOpen,
  onToggle,
  onAttachAgain,
  onDelete,
  onClose,
}: AnnotationPinPopoverProps) {
  const selectors = comment.mark.kind === "element" ? comment.mark.selectors : [];

  return (
    <>
      <button
        style={{ left: `clamp(0px, ${x - 11}px, 100% - 22px)`, top: y - 11 }}
        onPointerDown={(e) => e.stopPropagation()}
        type="button"
        onClick={onToggle}
        className="border-background bg-primary text-primary-foreground pointer-events-auto absolute flex h-5.5 w-5.5 items-center justify-center rounded-full border-2 text-[11px] font-semibold shadow-md transition-transform hover:scale-110"
        title={comment.comment ?? `Comment #${comment.number}`}
      >
        {comment.number}
      </button>
      {isOpen && (
        <div
          className="border-border bg-popover text-popover-foreground pointer-events-auto absolute z-40 overflow-y-auto rounded-xl border p-3 shadow-xl"
          style={popoverPosition(x - 11, y + 17, 12)}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-primary font-mono text-[11px] font-medium">
              Comment #{comment.number}
            </span>
            <div className="flex items-center gap-0.5">
              {destination && (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="pointer-coarse:size-11"
                  title={`Attach to ${destination} again`}
                  onClick={onAttachAgain}
                >
                  <ArrowDownLeft className="h-3 w-3" />
                </Button>
              )}
              <Button
                variant="ghost"
                size="icon-xs"
                className="text-muted-foreground hover:text-destructive pointer-coarse:size-11"
                title="Delete comment"
                onClick={onDelete}
              >
                <Trash2 className="h-3 w-3" />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                className="pointer-coarse:size-11"
                aria-label="Close comment"
                onClick={onClose}
              >
                <X className="h-3 w-3" />
              </Button>
            </div>
          </div>
          <p className="text-foreground text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap">
            {comment.comment}
          </p>
          {selectors.length > 0 && (
            <div className="text-muted-foreground mt-2 space-y-0.5 font-mono text-[10px]">
              {selectors.map((sel, idx) => (
                <div key={idx} className="truncate" title={sel}>
                  {sel}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}

interface AnnotationDraftPopoverProps {
  destination: string | null;
  draft: DraftAnnotation;
  text: string;
  submitting: boolean;
  onChangeText: (text: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}

export function AnnotationDraftPopover({
  draft,
  destination,
  text,
  submitting,
  onChangeText,
  onCancel,
  onSubmit,
}: AnnotationDraftPopoverProps) {
  const heading =
    draft.mark.kind === "element"
      ? draft.mark.selectors.length > 1
        ? `Comment on ${draft.mark.selectors.length} elements`
        : "Comment on element"
      : "Comment on sketch";

  return (
    <div
      className="border-border bg-popover text-popover-foreground pointer-events-auto absolute z-40 overflow-y-auto rounded-xl border p-3 shadow-xl"
      style={popoverPosition(draft.anchorX, draft.anchorY, 18)}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-foreground text-base font-medium">{heading}</span>
        <Button
          variant="ghost"
          size="icon-xs"
          className="pointer-coarse:size-11"
          aria-label="Cancel comment"
          onClick={onCancel}
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
      {draft.mark.kind === "element" && (draft.elementText || draft.mark.selectors.length > 0) && (
        <div className="bg-muted/60 mb-2 space-y-0.5 rounded px-2 py-1.5">
          {draft.elementText && (
            <div
              className="text-foreground/90 truncate text-[11px] font-medium"
              title={draft.elementText}
            >
              {draft.elementText}
            </div>
          )}
          {draft.mark.selectors.length > 0 && (
            <div className="text-muted-foreground/80 max-h-12 space-y-0.5 overflow-y-auto font-mono text-[10px]">
              {draft.mark.selectors.map((sel, idx) => (
                <div key={idx} className="truncate" title={sel}>
                  {sel}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <Textarea
        autoFocus
        rows={3}
        placeholder="Describe what to change…"
        aria-keyshortcuts="Meta+Enter Control+Enter"
        value={text}
        onChange={(e) => onChangeText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onSubmit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
        className="min-h-[68px] resize-none text-base pointer-coarse:text-[16px]"
      />
      <div className="mt-2 flex items-center justify-end gap-1.5">
        <Button size="xs" className="pointer-coarse:h-11" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          size="xs"
          disabled={!text.trim() || submitting}
          onClick={onSubmit}
          className="gap-1 pointer-coarse:h-11"
        >
          <ArrowDownLeft className="h-3 w-3" />
          <span>{destination ? `Attach to ${destination}` : "Save comment"}</span>
        </Button>
      </div>
    </div>
  );
}
