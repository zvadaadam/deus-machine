import { Send, Trash2, X } from "lucide-react";
import type { ArtifactComment } from "@shared/artifacts";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { DraftAnnotation } from "../lib/annotationState";

interface AnnotationPinPopoverProps {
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
    <div
      className="pointer-events-auto absolute"
      style={{ left: Math.max(8, x - 11), top: Math.max(8, y - 11) }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={onToggle}
        className="flex h-5.5 w-5.5 items-center justify-center rounded-full border-2 border-white bg-orange-500 text-[11px] font-semibold text-white shadow-md transition-transform hover:scale-110"
        title={comment.comment ?? `Comment #${comment.number}`}
      >
        {comment.number}
      </button>
      {isOpen && (
        <div className="border-border bg-popover text-popover-foreground absolute top-7 left-0 z-30 w-68 rounded-lg border p-3 shadow-xl">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="font-mono text-[11px] font-medium text-orange-500">
              Comment #{comment.number}
            </span>
            <div className="flex items-center gap-0.5">
              <Button
                variant="ghost"
                size="icon-xs"
                title="Attach to chat again"
                onClick={onAttachAgain}
              >
                <Send className="h-3 w-3" />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                className="text-muted-foreground hover:text-destructive"
                title="Delete comment"
                onClick={onDelete}
              >
                <Trash2 className="h-3 w-3" />
              </Button>
              <Button variant="ghost" size="icon-xs" onClick={onClose}>
                <X className="h-3 w-3" />
              </Button>
            </div>
          </div>
          <p className="text-foreground text-xs leading-relaxed whitespace-pre-wrap">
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
    </div>
  );
}

interface AnnotationDraftPopoverProps {
  draft: DraftAnnotation;
  text: string;
  submitting: boolean;
  onChangeText: (text: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}

export function AnnotationDraftPopover({
  draft,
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
      className="border-border bg-popover text-popover-foreground pointer-events-auto absolute z-30 w-72 rounded-xl border p-3 shadow-2xl"
      style={{
        left: Math.max(12, draft.anchorX),
        top: Math.max(12, draft.anchorY),
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-foreground text-xs font-medium">{heading}</span>
        <Button variant="ghost" size="icon-xs" onClick={onCancel}>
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
        placeholder="Describe what to change… (⌘Enter to attach to chat)"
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
        className="min-h-[68px] resize-none text-xs"
      />
      <div className="mt-2 flex items-center justify-end gap-1.5">
        <Button size="xs" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          size="xs"
          disabled={!text.trim() || submitting}
          onClick={onSubmit}
          className="gap-1"
        >
          <Send className="h-3 w-3" />
          <span>Attach to chat</span>
        </Button>
      </div>
    </div>
  );
}
