import { useEffect, useRef, useState, type RefObject } from "react";
import {
  Check,
  Eraser,
  Eye,
  EyeOff,
  GripVertical,
  MousePointer2,
  Pause,
  Pencil,
  Play,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/shared/lib/utils";
import type { AnnotationTool } from "../lib/annotationState";

interface AnnotationToolbarProps {
  containerRef: RefObject<HTMLDivElement | null>;
  tool: AnnotationTool;
  paused: boolean;
  showMarks: boolean;
  selectedCount: number;
  commentsCount: number;
  onSelectTool: (tool: AnnotationTool) => void;
  onCommentSelection: () => void;
  onClearSelection: () => void;
  onTogglePause: () => void;
  onToggleMarks: () => void;
  onClearAll: () => void;
  onExit: () => void;
}

function clampOffset(
  offset: { x: number; y: number },
  container: HTMLDivElement,
  toolbar: HTMLDivElement
) {
  const maxX = Math.max(0, (container.clientWidth - toolbar.offsetWidth) / 2 - 8);
  const maxUp = Math.max(0, container.clientHeight - toolbar.offsetHeight - 24);
  const x = Math.round(Math.max(-maxX, Math.min(maxX, offset.x)));
  const y = Math.round(Math.max(-maxUp, Math.min(0, offset.y)));
  return x === offset.x && y === offset.y ? offset : { x, y };
}

/** Draggable floating Comment Mode pill toolbar. */
export function AnnotationToolbar({
  containerRef,
  tool,
  paused,
  showMarks,
  selectedCount,
  commentsCount,
  onSelectTool,
  onCommentSelection,
  onClearSelection,
  onTogglePause,
  onToggleMarks,
  onClearAll,
  onExit,
}: AnnotationToolbarProps) {
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  // Selecting elements can wrap the controls onto another row after a drag.
  useEffect(() => {
    const toolbar = toolbarRef.current;
    const container = containerRef.current;
    if (!toolbar || !container) return;
    const observer = new ResizeObserver(() => {
      setOffset((current) => clampOffset(current, container, toolbar));
    });
    observer.observe(toolbar);
    observer.observe(container);
    return () => observer.disconnect();
  }, [containerRef]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if ((e.target as HTMLElement).closest("button")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: offset.x,
      origY: offset.y,
    };
    setDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const container = containerRef.current;
    if (!container) return;
    setOffset(
      clampOffset(
        {
          x: drag.origX + e.clientX - drag.startX,
          y: drag.origY + e.clientY - drag.startY,
        },
        container,
        e.currentTarget
      )
    );
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    dragRef.current = null;
    setDragging(false);
  };

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label="Add comments"
      className={cn(
        "pointer-events-auto absolute bottom-4 left-1/2 z-30 w-max max-w-[calc(100%-1rem)] touch-none select-none",
        dragging ? "cursor-grabbing" : "cursor-grab"
      )}
      style={{
        transform: `translate(calc(-50% + ${offset.x}px), ${offset.y}px)`,
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
    >
      <div className="border-border bg-popover flex flex-wrap items-center justify-center gap-1 rounded-2xl border px-1.5 py-1 shadow-lg">
        <GripVertical className="text-muted-foreground/60 ml-0.5 hidden h-3.5 w-3.5 shrink-0 sm:block" />

        <Button
          size="xs"
          variant={tool === "select" && !paused ? "secondary" : "ghost"}
          className="h-7 gap-1.5 rounded-lg px-2.5 text-sm pointer-coarse:min-h-11"
          onClick={() => onSelectTool("select")}
          title="Click element to comment · Shift+click to select multiple · ↑/↓ walks hierarchy"
        >
          <MousePointer2 className="h-3.5 w-3.5" />
          <span className="max-sm:sr-only">Select</span>
        </Button>
        <Button
          size="xs"
          variant={tool === "draw" && !paused ? "secondary" : "ghost"}
          className="h-7 gap-1.5 rounded-lg px-2.5 text-sm pointer-coarse:min-h-11"
          onClick={() => onSelectTool("draw")}
          title="Draw freehand highlight"
        >
          <Pencil className="h-3.5 w-3.5" />
          <span className="max-sm:sr-only">Draw</span>
        </Button>

        {selectedCount > 0 && (
          <>
            <div className="bg-border mx-1 h-4 w-px" />
            <Button
              size="xs"
              variant="secondary"
              className="text-primary h-7 gap-1.5 rounded-lg px-2.5 text-sm pointer-coarse:min-h-11"
              onClick={onCommentSelection}
              title="Comment on selected elements (Enter)"
            >
              <span>Comment ({selectedCount})</span>
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              className="size-7 rounded-lg pointer-coarse:size-11"
              onClick={onClearSelection}
              title="Clear element selection (Esc)"
              aria-label="Clear element selection"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </>
        )}

        <div className="bg-border mx-1 h-4 w-px" />

        <Button
          size="icon-xs"
          variant={paused ? "secondary" : "ghost"}
          className="size-7 rounded-lg pointer-coarse:size-11"
          onClick={onTogglePause}
          title={paused ? "Resume annotating (P)" : "Interact with page (P)"}
        >
          {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          className="size-7 rounded-lg pointer-coarse:size-11"
          onClick={onToggleMarks}
          title={showMarks ? "Hide markers (H)" : "Show markers (H)"}
        >
          {showMarks ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          className="size-7 rounded-lg pointer-coarse:size-11"
          disabled={commentsCount === 0}
          onClick={onClearAll}
          title="Clear all markers (X)"
          aria-label="Clear all markers"
        >
          <Eraser className="h-3.5 w-3.5" />
        </Button>

        <div className="bg-border mx-1 h-4 w-px" />

        <Button
          size="xs"
          variant="default"
          className="h-7 gap-1 rounded-lg px-3 text-sm pointer-coarse:min-h-11"
          onClick={onExit}
        >
          <Check className="h-3.5 w-3.5" />
          <span className="max-sm:sr-only">Done</span>
        </Button>
      </div>
    </div>
  );
}
