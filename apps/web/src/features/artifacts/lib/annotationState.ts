import { match } from "ts-pattern";
import type { ArtifactCommentMark, ArtifactCommentPoint } from "@shared/artifacts";
import type { AnnotationRect, SnapshotElement } from "./annotationBridge";

export type AnnotationTool = "select" | "draw";

export interface DraftAnnotation {
  mark: ArtifactCommentMark;
  /** Viewport-space bounds at creation time (for PNG crop + highlight). */
  targetRects: AnnotationRect[];
  elementText?: string;
  anchorX: number;
  anchorY: number;
}

/**
 * Discriminated union for Comment Mode interaction phases so mutually exclusive
 * states (paused vs selecting vs drawing vs composing) cannot coexist.
 */
export type AnnotationPhase =
  | { kind: "paused" }
  | { kind: "selecting"; hoveredId: number | null; selectedIds: number[] }
  | { kind: "readyToDraw" }
  | { kind: "drawing"; points: ArtifactCommentPoint[] }
  | { kind: "composing"; draft: DraftAnnotation; text: string; submitting: boolean };

export interface AnnotationState {
  tool: AnnotationTool;
  phase: AnnotationPhase;
  showMarks: boolean;
  openCommentId: string | null;
}

export type AnnotationAction =
  | { type: "deactivate" }
  | { type: "setTool"; tool: AnnotationTool }
  | { type: "togglePause" }
  | { type: "toggleMarks" }
  | { type: "setOpenComment"; commentId: string | null }
  | { type: "hover"; elementId: number | null }
  | { type: "toggleSelect"; elementId: number }
  | { type: "clearSelection" }
  | { type: "startStroke"; point: ArtifactCommentPoint }
  | { type: "appendStrokePoint"; point: ArtifactCommentPoint }
  | { type: "cancelStroke" }
  | { type: "openDraft"; draft: DraftAnnotation }
  | { type: "setDraftText"; text: string }
  | { type: "setSubmitting"; submitting: boolean }
  | { type: "closeDraft" };

export function initialAnnotationState(): AnnotationState {
  return {
    tool: "select",
    phase: { kind: "selecting", hoveredId: null, selectedIds: [] },
    showMarks: true,
    openCommentId: null,
  };
}

function idlePhaseForTool(tool: AnnotationTool): AnnotationPhase {
  return tool === "select"
    ? { kind: "selecting", hoveredId: null, selectedIds: [] }
    : { kind: "readyToDraw" };
}

export function annotationReducer(
  state: AnnotationState,
  action: AnnotationAction
): AnnotationState {
  return match<AnnotationAction, AnnotationState>(action)
    .with({ type: "deactivate" }, () => ({
      ...state,
      phase: idlePhaseForTool(state.tool),
    }))
    .with({ type: "setTool" }, ({ tool }) => ({
      ...state,
      tool,
      phase: idlePhaseForTool(tool),
    }))
    .with({ type: "togglePause" }, () => ({
      ...state,
      phase: state.phase.kind === "paused" ? idlePhaseForTool(state.tool) : { kind: "paused" },
    }))
    .with({ type: "toggleMarks" }, () => ({
      ...state,
      showMarks: !state.showMarks,
    }))
    .with({ type: "setOpenComment" }, ({ commentId }) => ({
      ...state,
      openCommentId: commentId,
    }))
    .with({ type: "hover" }, ({ elementId }) => {
      if (state.phase.kind !== "selecting" || state.phase.hoveredId === elementId) {
        return state;
      }
      return { ...state, phase: { ...state.phase, hoveredId: elementId } };
    })
    .with({ type: "toggleSelect" }, ({ elementId }) => {
      if (state.phase.kind !== "selecting") return state;
      const exists = state.phase.selectedIds.includes(elementId);
      const selectedIds = exists
        ? state.phase.selectedIds.filter((id) => id !== elementId)
        : [...state.phase.selectedIds, elementId];
      return { ...state, phase: { ...state.phase, selectedIds } };
    })
    .with({ type: "clearSelection" }, () => {
      if (state.phase.kind !== "selecting" || state.phase.selectedIds.length === 0) {
        return state;
      }
      return { ...state, phase: { ...state.phase, selectedIds: [] } };
    })
    .with({ type: "startStroke" }, ({ point }) => {
      if (state.phase.kind !== "readyToDraw") return state;
      return { ...state, phase: { kind: "drawing", points: [point] } };
    })
    .with({ type: "appendStrokePoint" }, ({ point }) => {
      if (state.phase.kind !== "drawing") return state;
      const last = state.phase.points[state.phase.points.length - 1];
      if (last && Math.hypot(point.x - last.x, point.y - last.y) < 3) return state;
      return {
        ...state,
        phase: { kind: "drawing", points: [...state.phase.points, point] },
      };
    })
    .with({ type: "cancelStroke" }, () => {
      if (state.phase.kind !== "drawing") return state;
      return { ...state, phase: { kind: "readyToDraw" } };
    })
    .with({ type: "openDraft" }, ({ draft }) => ({
      ...state,
      openCommentId: null,
      phase: { kind: "composing", draft, text: "", submitting: false },
    }))
    .with({ type: "setDraftText" }, ({ text }) => {
      if (state.phase.kind !== "composing") return state;
      return { ...state, phase: { ...state.phase, text } };
    })
    .with({ type: "setSubmitting" }, ({ submitting }) => {
      if (state.phase.kind !== "composing") return state;
      return { ...state, phase: { ...state.phase, submitting } };
    })
    .with({ type: "closeDraft" }, () => {
      if (state.phase.kind !== "composing") return state;
      return { ...state, phase: idlePhaseForTool(state.tool) };
    })
    .exhaustive();
}

export function pointInRect(x: number, y: number, rect: AnnotationRect): boolean {
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
}

export function strokeBounds(points: ArtifactCommentPoint[]): AnnotationRect {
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

export function pointsToSvgPath(points: ArtifactCommentPoint[], scrollX = 0, scrollY = 0): string {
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

export function pickTopElementAt(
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
