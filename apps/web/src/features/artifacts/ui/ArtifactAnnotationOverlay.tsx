import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { toast } from "sonner";
import { match } from "ts-pattern";
import type { ArtifactComment, ArtifactCommentMark, ArtifactCommentPoint } from "@shared/artifacts";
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
import {
  annotationReducer,
  initialAnnotationState,
  pickTopElementAt,
  pointsToSvgPath,
  strokeBounds,
} from "../lib/annotationState";
import { AnnotationDraftPopover, AnnotationPinPopover } from "./AnnotationPopovers";
import { AnnotationToolbar } from "./AnnotationToolbar";

interface ArtifactAnnotationOverlayProps {
  artifactId: string;
  artifactTitle: string;
  artifactDirectory: string;
  version: number;
  targetSessionId: string | null;
  iframeEl: HTMLIFrameElement | null;
  comments: ArtifactComment[];
  active: boolean;
  initialCommentNumber?: number;
  onExit: () => void;
  onAddComment: (input: { comment: string; mark: ArtifactCommentMark }) => Promise<ArtifactComment>;
  onClearComments: () => Promise<void>;
  onDeleteComment: (commentId: string) => Promise<void>;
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
  initialCommentNumber,
  onExit,
  onAddComment,
  onClearComments,
  onDeleteComment,
}: ArtifactAnnotationOverlayProps) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const bridgeRef = useRef<ArtifactAnnotationBridge | null>(null);
  const observeIdRef = useRef<number | null>(null);
  const snapshotSeqRef = useRef(0);
  const keyboardHoverRef = useRef(false);
  const lastPointerPointRef = useRef<ArtifactCommentPoint | null>(null);

  const [state, dispatch] = useReducer(annotationReducer, undefined, initialAnnotationState);
  const [snapshot, setSnapshot] = useState<AnnotationSnapshot | null>(null);
  const [scrollOffset, setScrollOffset] = useState({ x: 0, y: 0 });
  const [resolvedRects, setResolvedRects] = useState<Record<string, AnnotationRect | null>>({});
  const focusedInitialCommentRef = useRef(false);

  const { tool, phase, showMarks, openCommentId } = state;

  const elementById = useMemo(() => {
    const map = new Map<number, SnapshotElement>();
    for (const el of snapshot?.elements ?? []) map.set(el.id, el);
    return map;
  }, [snapshot]);

  const hoveredElement =
    phase.kind === "selecting" && phase.hoveredId !== null
      ? (elementById.get(phase.hoveredId) ?? null)
      : null;

  const selectedElements = useMemo(
    () =>
      phase.kind === "selecting"
        ? phase.selectedIds
            .map((id) => elementById.get(id))
            .filter((el): el is SnapshotElement => el !== undefined)
        : [],
    [elementById, phase]
  );

  const refreshSnapshot = useCallback(async () => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    const seq = ++snapshotSeqRef.current;
    try {
      const snap = await bridge.snapshot();
      if (seq !== snapshotSeqRef.current) return;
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

    return () => {
      if (observeIdRef.current !== null) {
        bridge.unobserve(observeIdRef.current);
        observeIdRef.current = null;
      }
      bridge.dispose();
      bridgeRef.current = null;
    };
  }, [iframeEl]);

  useEffect(() => {
    if (!iframeEl) return;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void refreshResolvedPositions();
    });
    return () => {
      cancelled = true;
    };
  }, [iframeEl, comments, refreshResolvedPositions]);

  // When opened from a chat feedback pill, scroll the target element or stroke into view and open its pin.
  useEffect(() => {
    if (initialCommentNumber === undefined || focusedInitialCommentRef.current || !iframeEl) return;
    const bridge = bridgeRef.current;
    const target = comments.find((c) => c.number === initialCommentNumber);
    if (!bridge || !target) return;
    let cancelled = false;

    void (async () => {
      try {
        let scrolled = false;
        if (target.mark.kind === "stroke" && target.mark.pagePoints.length > 0) {
          await bridge.scrollTo({ pagePoint: target.mark.pagePoints[0] });
          scrolled = true;
        } else if (target.mark.kind === "element" && target.mark.selectors.length > 0) {
          const matches = await bridge.resolve([target.mark.selectors[0]]);
          const el = matches[0]?.element;
          if (el && !cancelled) {
            await bridge.scrollTo({ elementId: el.id });
            scrolled = true;
          }
        }
        if (scrolled && !cancelled) {
          await Promise.all([
            refreshResolvedPositions(),
            active ? refreshSnapshot() : Promise.resolve(),
          ]);
        }
      } catch {
        // Best-effort scroll; still open the pin below.
      }
      if (!cancelled) {
        focusedInitialCommentRef.current = true;
        dispatch({ type: "setOpenComment", commentId: target.id });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [active, comments, iframeEl, initialCommentNumber, refreshResolvedPositions, refreshSnapshot]);

  // Reset phase when leaving Comment Mode; re-snapshot whenever unpaused or frame reloads.
  const isPaused = phase.kind === "paused";
  useEffect(() => {
    if (!active) {
      dispatch({ type: "deactivate" });
    } else if (!isPaused && iframeEl) {
      void refreshSnapshot();
    }
  }, [active, isPaused, iframeEl, refreshSnapshot]);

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
      dispatch({
        type: "openDraft",
        draft: {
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
        },
      });
    },
    []
  );

  const handleClearAll = useCallback(async () => {
    if (comments.length === 0) return;
    try {
      await onClearComments();
      dispatch({ type: "setOpenComment", commentId: null });
      toast.success("Cleared all comments on this version");
    } catch (error) {
      toast.error(
        `Could not clear comments: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }, [comments.length, onClearComments]);

  // Keyboard shortcuts while Comment Mode is active: Escape, Enter, P, H, X, ↑/↓.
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
        match(phase)
          .with({ kind: "composing" }, () => dispatch({ type: "closeDraft" }))
          .with({ kind: "drawing" }, () => dispatch({ type: "cancelStroke" }))
          .with({ kind: "selecting" }, (p) => {
            if (p.selectedIds.length > 0) {
              dispatch({ type: "clearSelection" });
            } else {
              onExit();
            }
          })
          .with({ kind: "paused" }, { kind: "readyToDraw" }, () => onExit())
          .exhaustive();
        return;
      }
      if (event.key === "Enter" && phase.kind === "selecting" && selectedElements.length > 0) {
        event.preventDefault();
        void openDraftForElements(selectedElements);
        return;
      }
      if (event.key === "p" || event.key === "P") {
        event.preventDefault();
        dispatch({ type: "togglePause" });
        return;
      }
      if (event.key === "h" || event.key === "H") {
        event.preventDefault();
        dispatch({ type: "toggleMarks" });
        return;
      }
      if ((event.key === "x" || event.key === "X") && !event.metaKey && !event.ctrlKey) {
        if (comments.length > 0) {
          event.preventDefault();
          void handleClearAll();
        }
        return;
      }
      if (phase.kind === "selecting" && hoveredElement && snapshot) {
        if (event.key === "ArrowUp" && hoveredElement.parentId !== undefined) {
          event.preventDefault();
          keyboardHoverRef.current = true;
          dispatch({ type: "hover", elementId: hoveredElement.parentId });
        } else if (event.key === "ArrowDown") {
          const child = snapshot.elements.find((el) => el.parentId === hoveredElement.id);
          if (child) {
            event.preventDefault();
            keyboardHoverRef.current = true;
            dispatch({ type: "hover", elementId: child.id });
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
    phase,
    selectedElements,
    snapshot,
  ]);

  const toLocalPoint = useCallback((clientX: number, clientY: number): ArtifactCommentPoint => {
    const rect = overlayRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(rect.width, clientX - rect.left)),
      y: Math.max(0, Math.min(rect.height, clientY - rect.top)),
    };
  }, []);

  const capturesPointer =
    active &&
    (phase.kind === "selecting" || phase.kind === "readyToDraw" || phase.kind === "drawing");

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!capturesPointer) return;
      const pt = toLocalPoint(event.clientX, event.clientY);

      if (phase.kind === "drawing") {
        dispatch({ type: "appendStrokePoint", point: pt });
        return;
      }
      if (phase.kind === "selecting" && snapshot) {
        const prev = lastPointerPointRef.current;
        if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) > 2) {
          keyboardHoverRef.current = false;
        }
        lastPointerPointRef.current = pt;
        const hit = pickTopElementAt(snapshot.elements, pt.x, pt.y);
        dispatch({ type: "hover", elementId: hit?.id ?? null });
      }
    },
    [capturesPointer, phase.kind, snapshot, toLocalPoint]
  );

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!capturesPointer || event.button !== 0) return;
      const pt = toLocalPoint(event.clientX, event.clientY);

      if (phase.kind === "readyToDraw") {
        event.currentTarget.setPointerCapture(event.pointerId);
        dispatch({ type: "startStroke", point: pt });
        return;
      }

      if (phase.kind === "selecting") {
        // Prefer keyboard-walked target (ArrowUp/ArrowDown); otherwise resolve directly
        // from the click coordinates so rapid Shift+clicks never reuse a stale hover state.
        const target =
          keyboardHoverRef.current && hoveredElement
            ? hoveredElement
            : snapshot
              ? pickTopElementAt(snapshot.elements, pt.x, pt.y)
              : null;
        if (!target) return;

        if (event.shiftKey) {
          dispatch({ type: "toggleSelect", elementId: target.id });
          return;
        }

        const targets = selectedElements.some((el) => el.id === target.id)
          ? selectedElements
          : [...selectedElements, target];
        void openDraftForElements(targets, pt);
      }
    },
    [
      capturesPointer,
      hoveredElement,
      openDraftForElements,
      phase.kind,
      selectedElements,
      snapshot,
      toLocalPoint,
    ]
  );

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (phase.kind !== "drawing") return;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      if (phase.points.length < 2) {
        dispatch({ type: "cancelStroke" });
        return;
      }

      const viewportBounds = strokeBounds(phase.points);
      const last = phase.points[phase.points.length - 1];
      const pagePoints = phase.points.map((p) => ({
        x: p.x + scrollOffset.x,
        y: p.y + scrollOffset.y,
      }));
      dispatch({
        type: "openDraft",
        draft: {
          mark: { kind: "stroke", pagePoints },
          targetRects: [viewportBounds],
          anchorX: Math.min(Math.max(12, last.x), (overlayRef.current?.clientWidth ?? 600) - 290),
          anchorY: Math.min(
            Math.max(12, last.y + 8),
            (overlayRef.current?.clientHeight ?? 500) - 180
          ),
        },
      });
    },
    [phase, scrollOffset.x, scrollOffset.y]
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
    if (phase.kind !== "composing" || !phase.text.trim() || phase.submitting) return;
    const { draft, text } = phase;
    dispatch({ type: "setSubmitting", submitting: true });
    try {
      const nextComment = await onAddComment({
        comment: text.trim(),
        mark: draft.mark,
      });
      await sendCommentToComposer({
        comment: nextComment,
        targetRects: draft.targetRects,
        elementText: draft.elementText,
      });
      dispatch({ type: "closeDraft" });
    } catch (error) {
      toast.error(
        `Could not save comment: ${error instanceof Error ? error.message : String(error)}`
      );
      dispatch({ type: "setSubmitting", submitting: false });
    }
  }, [onAddComment, phase, sendCommentToComposer]);

  const pinPositionFor = useCallback(
    (comment: ArtifactComment): { x: number; y: number; rects: AnnotationRect[] } | null => {
      if (comment.mark.kind === "stroke" && comment.mark.pagePoints.length > 0) {
        const first = comment.mark.pagePoints[0];
        const raw = strokeBounds(comment.mark.pagePoints);
        return {
          x: first.x - scrollOffset.x,
          y: first.y - scrollOffset.y,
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
        return { x: primary.x + primary.width - 4, y: primary.y + 4, rects };
      }
      return null;
    },
    [resolvedRects, scrollOffset.x, scrollOffset.y]
  );

  const openCommentRects = useMemo(() => {
    if (!showMarks || !openCommentId) return [];
    const found = comments.find((c) => c.id === openCommentId);
    if (!found || found.mark.kind !== "element") return [];
    return pinPositionFor(found)?.rects ?? [];
  }, [comments, openCommentId, pinPositionFor, showMarks]);

  return (
    <div
      ref={overlayRef}
      className={cn(
        "pointer-events-none absolute inset-0 z-20 overflow-hidden",
        capturesPointer && "pointer-events-auto cursor-crosshair"
      )}
      onPointerMove={handlePointerMove}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
    >
      {/* Hover highlight while selecting */}
      {active && phase.kind === "selecting" && hoveredElement && (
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
        phase.kind === "selecting" &&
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

      {/* Pending draft element highlight boxes */}
      {phase.kind === "composing" &&
        phase.draft.mark.kind === "element" &&
        phase.draft.targetRects.map((rect, idx) => (
          <div
            key={idx}
            className="pointer-events-none absolute rounded-md border-2 border-orange-500 bg-orange-500/15"
            style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
          />
        ))}

      {/* Open saved comment element boxes */}
      {openCommentRects.map((rect, idx) => (
        <div
          key={`open-${idx}`}
          className="pointer-events-none absolute rounded-md border-2 border-orange-500/80 bg-orange-500/10"
          style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
        />
      ))}

      {/* SVG stroke layer */}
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
        {phase.kind === "composing" && phase.draft.mark.kind === "stroke" && (
          <path
            d={pointsToSvgPath(phase.draft.mark.pagePoints, scrollOffset.x, scrollOffset.y)}
            fill="none"
            stroke="#f97316"
            strokeWidth={3.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {phase.kind === "drawing" && phase.points.length > 1 && (
          <path
            d={pointsToSvgPath(phase.points, 0, 0)}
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
          return (
            <AnnotationPinPopover
              key={comment.id}
              comment={comment}
              x={pos.x}
              y={pos.y}
              isOpen={isOpen}
              onToggle={() =>
                dispatch({ type: "setOpenComment", commentId: isOpen ? null : comment.id })
              }
              onAttachAgain={() => void sendCommentToComposer({ comment, targetRects: pos.rects })}
              onDelete={() => {
                dispatch({ type: "setOpenComment", commentId: null });
                void onDeleteComment(comment.id);
              }}
              onClose={() => dispatch({ type: "setOpenComment", commentId: null })}
            />
          );
        })}

      {/* Floating composer for newly picked/drawn draft */}
      {phase.kind === "composing" && (
        <AnnotationDraftPopover
          draft={phase.draft}
          text={phase.text}
          submitting={phase.submitting}
          onChangeText={(text) => dispatch({ type: "setDraftText", text })}
          onCancel={() => dispatch({ type: "closeDraft" })}
          onSubmit={() => void handleSubmitDraft()}
        />
      )}

      {/* Draggable floating Comment Mode toolbar */}
      {active && (
        <AnnotationToolbar
          containerRef={overlayRef}
          tool={tool}
          paused={phase.kind === "paused"}
          showMarks={showMarks}
          selectedCount={selectedElements.length}
          commentsCount={comments.length}
          onSelectTool={(nextTool) => dispatch({ type: "setTool", tool: nextTool })}
          onCommentSelection={() => void openDraftForElements(selectedElements)}
          onClearSelection={() => dispatch({ type: "clearSelection" })}
          onTogglePause={() => dispatch({ type: "togglePause" })}
          onToggleMarks={() => dispatch({ type: "toggleMarks" })}
          onClearAll={() => void handleClearAll()}
          onExit={onExit}
        />
      )}
    </div>
  );
}
