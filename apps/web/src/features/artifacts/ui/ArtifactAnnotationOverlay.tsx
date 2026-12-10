import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  Send,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import type { ArtifactComment, ArtifactCommentMark, ArtifactCommentPoint } from "@shared/artifacts";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { native } from "@/platform/native";
import { cn } from "@/shared/lib/utils";
import {
  attachImageFiles,
  sessionComposerActions,
} from "@/features/session/store/sessionComposerStore";
import {
  ArtifactAnnotationBridge,
  buildAnnotatedScreenshotFile,
  type AnnotationRect,
  type AnnotationSnapshot,
  type SnapshotElement,
} from "../lib/annotationBridge";

type ToolMode = "select" | "draw";

interface PendingDraftAnnotation {
  mark: ArtifactCommentMark;
  /** Viewport-space bounds at creation time (for PNG crop + highlight). */
  targetRects: AnnotationRect[];
  elementText?: string;
  anchorX: number;
  anchorY: number;
}

interface ArtifactAnnotationOverlayProps {
  artifactId: string;
  artifactTitle: string;
  artifactDirectory: string;
  version: number;
  targetSessionId: string | null;
  iframeEl: HTMLIFrameElement | null;
  comments: ArtifactComment[];
  active: boolean;
  onExit: () => void;
  onSaveComments: (comments: ArtifactComment[]) => Promise<void>;
  onDeleteComment: (commentId: string) => Promise<void>;
}

function pointInRect(x: number, y: number, rect: AnnotationRect): boolean {
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
}

function strokeBounds(points: ArtifactCommentPoint[]): AnnotationRect {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return {
    x,
    y,
    width: Math.max(1, Math.max(...xs) - x),
    height: Math.max(1, Math.max(...ys) - y),
  };
}

function pointsToSvgPath(points: ArtifactCommentPoint[], scrollX = 0, scrollY = 0): string {
  if (points.length === 0) return "";
  if (points.length === 1) {
    const x = points[0].x - scrollX;
    const y = points[0].y - scrollY;
    return `M ${x.toFixed(1)} ${y.toFixed(1)} L ${(x + 0.5).toFixed(1)} ${(y + 0.5).toFixed(1)}`;
  }
  return points
    .map(
      (p, idx) =>
        `${idx === 0 ? "M" : "L"} ${(p.x - scrollX).toFixed(1)} ${(p.y - scrollY).toFixed(1)}`
    )
    .join(" ");
}

function pickTopElementAt(
  elements: SnapshotElement[],
  x: number,
  y: number
): SnapshotElement | null {
  let best: SnapshotElement | null = null;
  for (const el of elements) {
    if (!pointInRect(x, y, el.visibleBounds)) continue;
    if (!best) {
      best = el;
      continue;
    }
    const bestArea = best.visibleBounds.width * best.visibleBounds.height;
    const elArea = el.visibleBounds.width * el.visibleBounds.height;
    if (
      el.paintOrder > best.paintOrder ||
      (el.paintOrder === best.paintOrder && elArea < bestArea)
    ) {
      best = el;
    }
  }
  return best;
}

export function ArtifactAnnotationOverlay({
  artifactId,
  artifactTitle,
  artifactDirectory,
  version,
  targetSessionId,
  iframeEl,
  comments,
  active,
  onExit,
  onSaveComments,
  onDeleteComment,
}: ArtifactAnnotationOverlayProps) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const bridgeRef = useRef<ArtifactAnnotationBridge | null>(null);
  const observeIdRef = useRef<number | null>(null);
  const [tool, setTool] = useState<ToolMode>("select");
  const [paused, setPaused] = useState(false);
  const [showMarks, setShowMarks] = useState(true);
  const [snapshot, setSnapshot] = useState<AnnotationSnapshot | null>(null);
  const [scrollOffset, setScrollOffset] = useState({ x: 0, y: 0 });
  const [hoveredId, setHoveredId] = useState<number | null>(null);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [drawingPoints, setDrawingPoints] = useState<ArtifactCommentPoint[] | null>(null);
  const [pendingDraft, setPendingDraft] = useState<PendingDraftAnnotation | null>(null);
  const [draftText, setDraftText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [openCommentId, setOpenCommentId] = useState<string | null>(null);
  const [resolvedRects, setResolvedRects] = useState<Record<string, AnnotationRect | null>>({});

  // Draggable floating toolbar offset (px relative to bottom-center anchor).
  const [toolbarOffset, setToolbarOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);
  const [draggingToolbar, setDraggingToolbar] = useState(false);

  const elementById = useMemo(() => {
    const map = new Map<number, SnapshotElement>();
    for (const el of snapshot?.elements ?? []) map.set(el.id, el);
    return map;
  }, [snapshot]);

  const hoveredElement = hoveredId !== null ? (elementById.get(hoveredId) ?? null) : null;
  const selectedElements = useMemo(
    () =>
      selectedIds
        .map((id) => elementById.get(id))
        .filter((el): el is SnapshotElement => el !== undefined),
    [elementById, selectedIds]
  );

  const refreshSnapshot = useCallback(async () => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    try {
      const snap = await bridge.snapshot();
      setSnapshot(snap);
      setScrollOffset({ x: snap.viewport.scrollX, y: snap.viewport.scrollY });
    } catch {
      // Frame may still be booting.
    }
  }, []);

  const refreshResolvedPositions = useCallback(async () => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    if (observeIdRef.current !== null) {
      bridge.unobserve(observeIdRef.current);
      observeIdRef.current = null;
    }

    const selectors = Array.from(
      new Set(
        comments
          .flatMap((c) => (c.mark.kind === "element" ? c.mark.selectors : []))
          .filter((s) => s.length > 0)
      )
    );
    const hasStrokes = comments.some((c) => c.mark.kind === "stroke");

    if (selectors.length === 0 && !hasStrokes) {
      setResolvedRects({});
      return;
    }

    try {
      const idToSelectors = new Map<number, string[]>();
      const next: Record<string, AnnotationRect | null> = {};

      if (selectors.length > 0) {
        const matches = await bridge.resolve(selectors);
        selectors.forEach((selector, index) => {
          const el = matches[index]?.element;
          next[selector] = el ? el.visibleBounds : null;
          if (el) {
            const list = idToSelectors.get(el.id) ?? [];
            list.push(selector);
            idToSelectors.set(el.id, list);
          }
        });
      }
      setResolvedRects(next);

      const observedIds = Array.from(idToSelectors.keys());
      // Always observe viewport scroll updates when comments exist so both pins & strokes track scrolling.
      observeIdRef.current = bridge.observe(observedIds, (update) => {
        if (update.viewport) {
          setScrollOffset({ x: update.viewport.scrollX, y: update.viewport.scrollY });
        }
        if (observedIds.length > 0) {
          setResolvedRects((prev) => {
            const updated = { ...prev };
            for (const item of update.elements) {
              const sels = idToSelectors.get(item.id) ?? [];
              for (const sel of sels) {
                updated[sel] = item.visibleBounds;
              }
            }
            return updated;
          });
        }
      });
    } catch {
      // Ignore transient errors before iframe load settles.
    }
  }, [comments]);

  useEffect(() => {
    if (!iframeEl) return;
    const bridge = new ArtifactAnnotationBridge(iframeEl);
    bridgeRef.current = bridge;
    void refreshResolvedPositions();
    if (active) void refreshSnapshot();

    return () => {
      if (observeIdRef.current !== null) {
        bridge.unobserve(observeIdRef.current);
        observeIdRef.current = null;
      }
      bridge.dispose();
      bridgeRef.current = null;
    };
  }, [iframeEl, active, refreshResolvedPositions, refreshSnapshot]);

  useEffect(() => {
    void refreshResolvedPositions();
  }, [comments, refreshResolvedPositions]);

  // Re-snapshot when entering comment mode OR resuming from Pause (so scrolled/switched DOM is fresh).
  useEffect(() => {
    if (!active) {
      setPendingDraft(null);
      setDrawingPoints(null);
      setHoveredId(null);
      setSelectedIds([]);
      setPaused(false);
    } else if (!paused) {
      void refreshSnapshot();
    }
  }, [active, paused, refreshSnapshot]);

  const openDraftForElements = useCallback(
    async (targets: SnapshotElement[], clickPt?: ArtifactCommentPoint) => {
      if (targets.length === 0) return;
      const described = await bridgeRef.current?.describe(targets.map((t) => t.id)).catch(() => []);
      const selectorById = new Map((described ?? []).map((item) => [item.id, item.selector]));
      const selectors = targets.map((t) => selectorById.get(t.id) || t.tag);
      const rects = targets.map((t) => t.visibleBounds);
      const lastRect = rects[rects.length - 1];
      const pt = clickPt ?? {
        x: lastRect.x + lastRect.width / 2,
        y: lastRect.y + lastRect.height / 2,
      };
      const mark: ArtifactCommentMark = {
        kind: "element",
        selectors,
        clickedAt: {
          targetIndex: targets.length - 1,
          relativeX: lastRect.width > 0 ? (pt.x - lastRect.x) / lastRect.width : 0.5,
          relativeY: lastRect.height > 0 ? (pt.y - lastRect.y) / lastRect.height : 0.5,
        },
      };
      const combinedText = targets
        .map((t) => t.text.trim())
        .filter(Boolean)
        .join(" · ")
        .slice(0, 140);
      setSelectedIds([]);
      setPendingDraft({
        mark,
        targetRects: rects,
        elementText: combinedText || undefined,
        anchorX: Math.min(
          lastRect.x + lastRect.width,
          (overlayRef.current?.clientWidth ?? 600) - 290
        ),
        anchorY: Math.min(
          lastRect.y + lastRect.height + 8,
          (overlayRef.current?.clientHeight ?? 500) - 180
        ),
      });
      setDraftText("");
    },
    []
  );

  const handleClearAll = useCallback(async () => {
    if (comments.length === 0) return;
    try {
      await onSaveComments([]);
      setOpenCommentId(null);
      toast.success("Cleared all comments on this version");
    } catch (error) {
      toast.error(
        `Could not clear comments: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }, [comments.length, onSaveComments]);

  // Keyboard shortcuts while comment mode is active: ↑/↓ hierarchy walk, P pause, H hide marks, X clear.
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable);
      if (inInput) return;

      if (event.key === "Escape") {
        event.preventDefault();
        if (pendingDraft) {
          setPendingDraft(null);
          setDraftText("");
        } else if (selectedIds.length > 0) {
          setSelectedIds([]);
        } else {
          onExit();
        }
        return;
      }
      if (
        event.key === "Enter" &&
        tool === "select" &&
        !pendingDraft &&
        selectedElements.length > 0
      ) {
        event.preventDefault();
        void openDraftForElements(selectedElements);
        return;
      }
      if (event.key === "p" || event.key === "P") {
        event.preventDefault();
        setPaused((prev) => !prev);
        return;
      }
      if (event.key === "h" || event.key === "H") {
        event.preventDefault();
        setShowMarks((prev) => !prev);
        return;
      }
      if ((event.key === "x" || event.key === "X") && !event.metaKey && !event.ctrlKey) {
        if (comments.length > 0) {
          event.preventDefault();
          void handleClearAll();
        }
        return;
      }
      if (tool === "select" && hoveredElement && snapshot) {
        if (event.key === "ArrowUp" && hoveredElement.parentId !== undefined) {
          event.preventDefault();
          setHoveredId(hoveredElement.parentId);
        } else if (event.key === "ArrowDown") {
          const child = snapshot.elements.find((el) => el.parentId === hoveredElement.id);
          if (child) {
            event.preventDefault();
            setHoveredId(child.id);
          }
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    active,
    comments.length,
    handleClearAll,
    hoveredElement,
    onExit,
    openDraftForElements,
    pendingDraft,
    selectedElements,
    selectedIds.length,
    snapshot,
    tool,
  ]);

  const toLocalPoint = useCallback((clientX: number, clientY: number): ArtifactCommentPoint => {
    const rect = overlayRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(rect.width, clientX - rect.left)),
      y: Math.max(0, Math.min(rect.height, clientY - rect.top)),
    };
  }, []);

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!active || paused || pendingDraft) return;
      const pt = toLocalPoint(event.clientX, event.clientY);

      if (tool === "draw") {
        if (drawingPoints) {
          const last = drawingPoints[drawingPoints.length - 1];
          if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 3) {
            setDrawingPoints((prev) => (prev ? [...prev, pt] : [pt]));
          }
        }
        return;
      }

      if (snapshot) {
        const hit = pickTopElementAt(snapshot.elements, pt.x, pt.y);
        setHoveredId(hit?.id ?? null);
      }
    },
    [active, drawingPoints, paused, pendingDraft, snapshot, toLocalPoint, tool]
  );

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!active || paused || pendingDraft || event.button !== 0) return;
      const pt = toLocalPoint(event.clientX, event.clientY);

      if (tool === "draw") {
        event.currentTarget.setPointerCapture(event.pointerId);
        setDrawingPoints([pt]);
        return;
      }

      if (tool === "select") {
        const target =
          hoveredElement ?? (snapshot ? pickTopElementAt(snapshot.elements, pt.x, pt.y) : null);
        if (!target) return;

        if (event.shiftKey) {
          setSelectedIds((prev) =>
            prev.includes(target.id) ? prev.filter((id) => id !== target.id) : [...prev, target.id]
          );
          return;
        }

        const targets = selectedElements.some((el) => el.id === target.id)
          ? selectedElements
          : [...selectedElements, target];
        void openDraftForElements(targets, pt);
      }
    },
    [
      active,
      hoveredElement,
      openDraftForElements,
      paused,
      pendingDraft,
      selectedElements,
      snapshot,
      toLocalPoint,
      tool,
    ]
  );

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (tool !== "draw" || !drawingPoints) return;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      if (drawingPoints.length < 2) {
        setDrawingPoints(null);
        return;
      }

      const viewportBounds = strokeBounds(drawingPoints);
      const last = drawingPoints[drawingPoints.length - 1];
      // Store document-relative page points so strokes stay anchored when scrolling.
      const pagePoints = drawingPoints.map((p) => ({
        x: p.x + scrollOffset.x,
        y: p.y + scrollOffset.y,
      }));
      const mark: ArtifactCommentMark = {
        kind: "stroke",
        pagePoints,
      };
      setDrawingPoints(null);
      setPendingDraft({
        mark,
        targetRects: [viewportBounds],
        anchorX: Math.min(Math.max(12, last.x), (overlayRef.current?.clientWidth ?? 600) - 290),
        anchorY: Math.min(
          Math.max(12, last.y + 8),
          (overlayRef.current?.clientHeight ?? 500) - 180
        ),
      });
      setDraftText("");
    },
    [drawingPoints, scrollOffset.x, scrollOffset.y, tool]
  );

  const sendCommentToComposer = useCallback(
    async (input: {
      comment: ArtifactComment;
      targetRects: AnnotationRect[];
      elementText?: string;
    }) => {
      if (!targetSessionId) {
        toast.info("Comment saved on artifact (no active chat open to attach to)");
        return;
      }

      const iframeRect = iframeEl?.getBoundingClientRect();
      if (iframeRect && iframeRect.width > 10 && iframeRect.height > 10) {
        const captured = await native.artifacts.captureRegion({
          x: iframeRect.left,
          y: iframeRect.top,
          width: iframeRect.width,
          height: iframeRect.height,
        });
        if (captured?.dataUrl) {
          // Translate page-coordinate strokes back into current viewport coordinates for cropping.
          const viewportMark: ArtifactCommentMark =
            input.comment.mark.kind === "stroke"
              ? {
                  kind: "stroke",
                  pagePoints: input.comment.mark.pagePoints.map((p) => ({
                    x: p.x - scrollOffset.x,
                    y: p.y - scrollOffset.y,
                  })),
                }
              : input.comment.mark;
          const file = await buildAnnotatedScreenshotFile({
            captureDataUrl: captured.dataUrl,
            viewportWidth: iframeRect.width,
            viewportHeight: iframeRect.height,
            mark: viewportMark,
            targetRects: input.targetRects,
            pinNumber: input.comment.number,
            artifactTitle,
          });
          if (file) {
            await attachImageFiles(targetSessionId, [file]);
          }
        }
      }

      sessionComposerActions.addArtifactComment(targetSessionId, {
        artifactId,
        directory: artifactDirectory,
        title: artifactTitle,
        version,
        number: input.comment.number,
        kind: input.comment.mark.kind,
        selectors: input.comment.mark.kind === "element" ? input.comment.mark.selectors : [],
        elementText: input.elementText,
        text: input.comment.comment ?? "",
      });
      toast.success(`Feedback #${input.comment.number} attached to chat`);
    },
    [
      artifactDirectory,
      artifactId,
      artifactTitle,
      iframeEl,
      scrollOffset.x,
      scrollOffset.y,
      targetSessionId,
      version,
    ]
  );

  const handleSubmitDraft = useCallback(async () => {
    if (!pendingDraft || !draftText.trim() || submitting) return;
    setSubmitting(true);
    try {
      const nextNumber = comments.reduce((max, c) => Math.max(max, c.number), 0) + 1;
      const nextComment: ArtifactComment = {
        id: crypto.randomUUID(),
        version,
        number: nextNumber,
        comment: draftText.trim(),
        createdAtMs: Date.now(),
        mark: pendingDraft.mark,
      };
      const updated = [...comments, nextComment];
      await onSaveComments(updated);
      await sendCommentToComposer({
        comment: nextComment,
        targetRects: pendingDraft.targetRects,
        elementText: pendingDraft.elementText,
      });
      setPendingDraft(null);
      setDraftText("");
    } catch (error) {
      toast.error(
        `Could not save comment: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      setSubmitting(false);
    }
  }, [
    comments,
    draftText,
    onSaveComments,
    pendingDraft,
    sendCommentToComposer,
    submitting,
    version,
  ]);

  const pinPositionFor = useCallback(
    (comment: ArtifactComment): { x: number; y: number; rects: AnnotationRect[] } | null => {
      if (comment.mark.kind === "stroke" && comment.mark.pagePoints.length > 0) {
        const first = comment.mark.pagePoints[0];
        const vx = first.x - scrollOffset.x;
        const vy = first.y - scrollOffset.y;
        const raw = strokeBounds(comment.mark.pagePoints);
        return {
          x: vx,
          y: vy,
          rects: [
            {
              x: raw.x - scrollOffset.x,
              y: raw.y - scrollOffset.y,
              width: raw.width,
              height: raw.height,
            },
          ],
        };
      }
      if (comment.mark.kind === "element") {
        const rects = comment.mark.selectors
          .map((sel) => resolvedRects[sel])
          .filter((r): r is AnnotationRect => Boolean(r));
        const primary = rects[0];
        if (!primary) return null;
        return {
          x: primary.x + primary.width - 4,
          y: primary.y + 4,
          rects,
        };
      }
      return null;
    },
    [resolvedRects, scrollOffset.x, scrollOffset.y]
  );

  const handleToolbarPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if ((e.target as HTMLElement).closest("button")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: toolbarOffset.x,
      origY: toolbarOffset.y,
    };
    setDraggingToolbar(true);
  };

  const handleToolbarPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const container = overlayRef.current?.getBoundingClientRect();
    const maxX = container ? Math.max(80, container.width / 2 - 140) : 400;
    const maxUp = container ? Math.max(80, container.height - 80) : 500;
    const nextX = Math.max(-maxX, Math.min(maxX, drag.origX + (e.clientX - drag.startX)));
    const nextY = Math.max(-maxUp, Math.min(0, drag.origY + (e.clientY - drag.startY)));
    setToolbarOffset({ x: Math.round(nextX), y: Math.round(nextY) });
  };

  const handleToolbarPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === e.pointerId) {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      dragRef.current = null;
      setDraggingToolbar(false);
    }
  };

  return (
    <div
      ref={overlayRef}
      className={cn(
        "pointer-events-none absolute inset-0 z-20 overflow-hidden",
        active && !paused && !pendingDraft && "pointer-events-auto cursor-crosshair"
      )}
      onPointerMove={handlePointerMove}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
    >
      {/* Hover element highlight in Select mode */}
      {active && !paused && tool === "select" && hoveredElement && !pendingDraft && (
        <div
          className="tempo-fast pointer-events-none absolute rounded-md border-2 border-orange-500 bg-orange-500/10 transition-[left,top,width,height]"
          style={{
            left: hoveredElement.visibleBounds.x,
            top: hoveredElement.visibleBounds.y,
            width: hoveredElement.visibleBounds.width,
            height: hoveredElement.visibleBounds.height,
          }}
        >
          <span className="absolute -top-5 left-0 rounded bg-orange-500 px-1.5 py-0.5 font-mono text-[10px] leading-none text-white shadow-sm">
            &lt;{hoveredElement.tag}&gt;
          </span>
        </div>
      )}

      {/* Multi-selected elements (Shift+click) */}
      {active &&
        !paused &&
        tool === "select" &&
        !pendingDraft &&
        selectedElements.map((el, index) => (
          <div
            key={el.id}
            className="pointer-events-none absolute rounded-md border-2 border-orange-500 bg-orange-500/15"
            style={{
              left: el.visibleBounds.x,
              top: el.visibleBounds.y,
              width: el.visibleBounds.width,
              height: el.visibleBounds.height,
            }}
          >
            <span className="absolute -top-2.5 -right-2.5 flex h-4.5 w-4.5 items-center justify-center rounded-full border border-white bg-orange-500 font-mono text-[10px] font-semibold text-white shadow-sm">
              {index + 1}
            </span>
          </div>
        ))}

      {/* Pending draft element box(es) */}
      {pendingDraft?.mark.kind === "element" &&
        pendingDraft.targetRects.map((rect, idx) => (
          <div
            key={idx}
            className="pointer-events-none absolute rounded-md border-2 border-orange-500 bg-orange-500/15"
            style={{
              left: rect.x,
              top: rect.y,
              width: rect.width,
              height: rect.height,
            }}
          />
        ))}

      {/* Highlight boxes for the currently open saved comment */}
      {showMarks &&
        openCommentId &&
        (() => {
          const openComment = comments.find((c) => c.id === openCommentId);
          if (!openComment || openComment.mark.kind !== "element") return null;
          const pos = pinPositionFor(openComment);
          if (!pos) return null;
          return pos.rects.map((rect, idx) => (
            <div
              key={`open-${idx}`}
              className="pointer-events-none absolute rounded-md border-2 border-orange-500/80 bg-orange-500/10"
              style={{
                left: rect.x,
                top: rect.y,
                width: rect.width,
                height: rect.height,
              }}
            />
          ));
        })()}

      {/* SVG layer for live freehand stroke & scroll-tracked saved stroke marks */}
      <svg className="pointer-events-none absolute inset-0 h-full w-full">
        {showMarks &&
          comments.map((comment) =>
            comment.mark.kind === "stroke" ? (
              <path
                key={comment.id}
                d={pointsToSvgPath(comment.mark.pagePoints, scrollOffset.x, scrollOffset.y)}
                fill="none"
                stroke="#f97316"
                strokeWidth={3}
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity={0.9}
              />
            ) : null
          )}
        {pendingDraft?.mark.kind === "stroke" && (
          <path
            d={pointsToSvgPath(pendingDraft.mark.pagePoints, scrollOffset.x, scrollOffset.y)}
            fill="none"
            stroke="#f97316"
            strokeWidth={3.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {drawingPoints && drawingPoints.length > 1 && (
          <path
            d={pointsToSvgPath(drawingPoints, 0, 0)}
            fill="none"
            stroke="#f97316"
            strokeWidth={3.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
      </svg>

      {/* Saved numbered comment pins */}
      {showMarks &&
        comments.map((comment) => {
          const pos = pinPositionFor(comment);
          if (!pos) return null;
          const isOpen = openCommentId === comment.id;
          const selectors = comment.mark.kind === "element" ? comment.mark.selectors : [];
          return (
            <div
              key={comment.id}
              className="pointer-events-auto absolute"
              style={{ left: Math.max(8, pos.x - 11), top: Math.max(8, pos.y - 11) }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                onClick={() => setOpenCommentId(isOpen ? null : comment.id)}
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
                        onClick={() =>
                          void sendCommentToComposer({
                            comment,
                            targetRects: pos.rects,
                          })
                        }
                      >
                        <Send className="h-3 w-3" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="text-muted-foreground hover:text-destructive"
                        title="Delete comment"
                        onClick={() => {
                          setOpenCommentId(null);
                          void onDeleteComment(comment.id);
                        }}
                      >
                        <Trash2 className="h-3 w-3" />
                      </Button>
                      <Button variant="ghost" size="icon-xs" onClick={() => setOpenCommentId(null)}>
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
        })}

      {/* Inline floating composer for the newly clicked/drawn annotation */}
      {pendingDraft && (
        <div
          className="border-border bg-popover text-popover-foreground pointer-events-auto absolute z-30 w-72 rounded-xl border p-3 shadow-2xl"
          style={{
            left: Math.max(12, pendingDraft.anchorX),
            top: Math.max(12, pendingDraft.anchorY),
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-foreground text-xs font-medium">
              {pendingDraft.mark.kind === "element"
                ? pendingDraft.mark.selectors.length > 1
                  ? `Comment on ${pendingDraft.mark.selectors.length} elements`
                  : "Comment on element"
                : "Comment on sketch"}
            </span>
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => {
                setPendingDraft(null);
                setDraftText("");
              }}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
          {pendingDraft.mark.kind === "element" && pendingDraft.mark.selectors.length > 0 && (
            <div className="bg-muted/60 text-muted-foreground mb-2 max-h-16 space-y-0.5 overflow-y-auto rounded px-2 py-1 font-mono text-[10px]">
              {pendingDraft.mark.selectors.map((sel, idx) => (
                <div key={idx} className="truncate" title={sel}>
                  {sel}
                </div>
              ))}
            </div>
          )}
          <Textarea
            autoFocus
            rows={3}
            placeholder="Describe what to change… (⌘Enter to attach to chat)"
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void handleSubmitDraft();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setPendingDraft(null);
                setDraftText("");
              }
            }}
            className="min-h-[68px] resize-none text-xs"
          />
          <div className="mt-2 flex items-center justify-end gap-1.5">
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                setPendingDraft(null);
                setDraftText("");
              }}
            >
              Cancel
            </Button>
            <Button
              size="xs"
              disabled={!draftText.trim() || submitting}
              onClick={() => void handleSubmitDraft()}
              className="gap-1"
            >
              <Send className="h-3 w-3" />
              <span>Attach to chat</span>
            </Button>
          </div>
        </div>
      )}

      {/* Draggable floating Conductor-style Comment Mode pill toolbar */}
      {active && (
        <div
          role="toolbar"
          aria-label="Add comments"
          className={cn(
            "pointer-events-auto absolute bottom-4 left-1/2 z-30 select-none",
            draggingToolbar ? "cursor-grabbing" : "cursor-grab"
          )}
          style={{
            transform: `translate(calc(-50% + ${toolbarOffset.x}px), ${toolbarOffset.y}px)`,
          }}
          onPointerDown={handleToolbarPointerDown}
          onPointerMove={handleToolbarPointerMove}
          onPointerUp={handleToolbarPointerUp}
          onPointerCancel={handleToolbarPointerUp}
        >
          <div className="border-border bg-popover/95 flex items-center gap-1 rounded-full border px-2 py-1.5 shadow-xl backdrop-blur-md">
            <GripVertical className="text-muted-foreground/60 ml-0.5 h-3.5 w-3.5 shrink-0" />

            <Button
              size="xs"
              variant={tool === "select" && !paused ? "secondary" : "ghost"}
              className="h-7 gap-1.5 rounded-full px-2.5 text-xs"
              onClick={() => {
                setTool("select");
                setPaused(false);
              }}
              title="Click element to comment · Shift+click to select multiple · ↑/↓ walks hierarchy"
            >
              <MousePointer2 className="h-3.5 w-3.5" />
              <span>Select</span>
            </Button>
            <Button
              size="xs"
              variant={tool === "draw" && !paused ? "secondary" : "ghost"}
              className="h-7 gap-1.5 rounded-full px-2.5 text-xs"
              onClick={() => {
                setTool("draw");
                setSelectedIds([]);
                setPaused(false);
              }}
              title="Draw freehand highlight"
            >
              <Pencil className="h-3.5 w-3.5" />
              <span>Draw</span>
            </Button>

            {selectedElements.length > 0 && !pendingDraft && (
              <>
                <div className="bg-border mx-1 h-4 w-px" />
                <Button
                  size="xs"
                  variant="secondary"
                  className="h-7 gap-1.5 rounded-full px-2.5 text-xs text-orange-500"
                  onClick={() => void openDraftForElements(selectedElements)}
                  title="Comment on selected elements (Enter)"
                >
                  <span>Comment ({selectedElements.length})</span>
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  className="h-7 w-7 rounded-full"
                  onClick={() => setSelectedIds([])}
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
              onClick={() => setPaused((p) => !p)}
              title={paused ? "Resume annotating (P)" : "Interact with page (P)"}
            >
              {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              className="h-7 w-7 rounded-full"
              onClick={() => setShowMarks((s) => !s)}
              title={showMarks ? "Hide markers (H)" : "Show markers (H)"}
            >
              {showMarks ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              className="h-7 w-7 rounded-full"
              disabled={comments.length === 0}
              onClick={() => void handleClearAll()}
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
      )}
    </div>
  );
}
