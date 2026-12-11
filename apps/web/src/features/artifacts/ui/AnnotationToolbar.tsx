import { useRef, useState, type RefObject } from "react";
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
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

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
    const container = containerRef.current?.getBoundingClientRect();
    const maxX = container ? Math.max(80, container.width / 2 - 140) : 400;
    const maxUp = container ? Math.max(80, container.height - 80) : 500;
    const nextX = Math.max(-maxX, Math.min(maxX, drag.origX + (e.clientX - drag.startX)));
    const nextY = Math.max(-maxUp, Math.min(0, drag.origY + (e.clientY - drag.startY)));
    setOffset({ x: Math.round(nextX), y: Math.round(nextY) });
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
      role="toolbar"
      aria-label="Add comments"
      className={cn(
        "pointer-events-auto absolute bottom-4 left-1/2 z-30 select-none",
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
      <div className="border-border bg-popover/95 flex items-center gap-1 rounded-full border px-2 py-1.5 shadow-xl backdrop-blur-md">
        <GripVertical className="text-muted-foreground/60 ml-0.5 h-3.5 w-3.5 shrink-0" />

        <Button
          size="xs"
          variant={tool === "select" && !paused ? "secondary" : "ghost"}
          className="h-7 gap-1.5 rounded-full px-2.5 text-xs"
          onClick={() => onSelectTool("select")}
          title="Click element to comment · Shift+click to select multiple · ↑/↓ walks hierarchy"
        >
          <MousePointer2 className="h-3.5 w-3.5" />
          <span>Select</span>
        </Button>
        <Button
          size="xs"
          variant={tool === "draw" && !paused ? "secondary" : "ghost"}
          className="h-7 gap-1.5 rounded-full px-2.5 text-xs"
          onClick={() => onSelectTool("draw")}
          title="Draw freehand highlight"
        >
          <Pencil className="h-3.5 w-3.5" />
          <span>Draw</span>
        </Button>

        {selectedCount > 0 && (
          <>
            <div className="bg-border mx-1 h-4 w-px" />
            <Button
              size="xs"
              variant="secondary"
              className="h-7 gap-1.5 rounded-full px-2.5 text-xs text-orange-500"
              onClick={onCommentSelection}
              title="Comment on selected elements (Enter)"
            >
              <span>Comment ({selectedCount})</span>
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              className="h-7 w-7 rounded-full"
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
          className="h-7 w-7 rounded-full"
          onClick={onTogglePause}
          title={paused ? "Resume annotating (P)" : "Interact with page (P)"}
        >
          {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          className="h-7 w-7 rounded-full"
          onClick={onToggleMarks}
          title={showMarks ? "Hide markers (H)" : "Show markers (H)"}
        >
          {showMarks ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          className="h-7 w-7 rounded-full"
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
          className="h-7 gap-1 rounded-full px-3 text-xs"
          onClick={onExit}
        >
          <Check className="h-3.5 w-3.5" />
          <span>Done</span>
        </Button>
      </div>
    </div>
  );
}
