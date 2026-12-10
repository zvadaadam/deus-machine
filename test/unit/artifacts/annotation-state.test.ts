import { describe, expect, it } from "vitest";
import {
  annotationReducer,
  initialAnnotationState,
  pickTopElementAt,
  pointsToSvgPath,
  strokeBounds,
  type AnnotationAction,
  type DraftAnnotation,
} from "@/features/artifacts/lib/annotationState";
import type { SnapshotElement } from "@/features/artifacts/lib/annotationBridge";

function makeDraft(kind: "element" | "stroke" = "element"): DraftAnnotation {
  return {
    mark:
      kind === "element"
        ? { kind: "element", selectors: ["#hero"] }
        : {
            kind: "stroke",
            pagePoints: [
              { x: 10, y: 10 },
              { x: 40, y: 30 },
            ],
          },
    targetRects: [{ x: 10, y: 10, width: 30, height: 20 }],
    anchorX: 40,
    anchorY: 38,
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("annotationState reducer & geometry", () => {
  it("enforces mutually exclusive phases across transitions", () => {
    let state = initialAnnotationState();
    expect(state.phase).toEqual({ kind: "selecting", hoveredId: null, selectedIds: [] });

    // Multi-select elements via Shift+click
    state = annotationReducer(state, { type: "hover", elementId: 1 });
    state = annotationReducer(state, { type: "toggleSelect", elementId: 1 });
    state = annotationReducer(state, { type: "toggleSelect", elementId: 2 });
    expect(state.phase).toEqual({ kind: "selecting", hoveredId: 1, selectedIds: [1, 2] });

    // Switching to draw clears element selection & hover cleanly
    state = annotationReducer(state, { type: "setTool", tool: "draw" });
    expect(state.phase).toEqual({ kind: "readyToDraw" });

    // Drawing ignores tiny <3px jitter and tracks stroke points
    state = annotationReducer(state, { type: "startStroke", point: { x: 10, y: 10 } });
    state = annotationReducer(state, { type: "appendStrokePoint", point: { x: 11, y: 11 } });
    state = annotationReducer(state, { type: "appendStrokePoint", point: { x: 25, y: 30 } });
    expect(state.phase).toEqual({
      kind: "drawing",
      points: [
        { x: 10, y: 10 },
        { x: 25, y: 30 },
      ],
    });

    // Opening draft clears any open saved pin and enters composing phase
    state = annotationReducer(state, { type: "setOpenComment", commentId: "c1" });
    state = annotationReducer(state, { type: "openDraft", draft: makeDraft("stroke") });
    expect(state.openCommentId).toBeNull();
    expect(state.phase.kind).toBe("composing");

    // Closing draft returns to idle phase matching active tool ("draw" -> readyToDraw)
    state = annotationReducer(state, { type: "setDraftText", text: "Fix spacing" });
    state = annotationReducer(state, { type: "closeDraft" });
    expect(state.phase).toEqual({ kind: "readyToDraw" });

    // Toggling pause enters paused and resumes into readyToDraw
    state = annotationReducer(state, { type: "togglePause" });
    expect(state.phase).toEqual({ kind: "paused" });
    state = annotationReducer(state, { type: "togglePause" });
    expect(state.phase).toEqual({ kind: "readyToDraw" });
  });

  it("maintains phase/tool invariants across 250 randomized action sequences", () => {
    const rand = mulberry32(0xdecafbad);
    let state = initialAnnotationState();

    const makeAction = (): AnnotationAction => {
      const r = Math.floor(rand() * 14);
      switch (r) {
        case 0:
          return { type: "deactivate" };
        case 1:
          return { type: "setTool", tool: rand() < 0.5 ? "select" : "draw" };
        case 2:
          return { type: "togglePause" };
        case 3:
          return { type: "toggleMarks" };
        case 4:
          return { type: "setOpenComment", commentId: rand() < 0.5 ? "pin-1" : null };
        case 5:
          return { type: "hover", elementId: rand() < 0.5 ? Math.floor(rand() * 5) : null };
        case 6:
          return { type: "toggleSelect", elementId: Math.floor(rand() * 5) };
        case 7:
          return { type: "clearSelection" };
        case 8:
          return { type: "startStroke", point: { x: rand() * 400, y: rand() * 400 } };
        case 9:
          return { type: "appendStrokePoint", point: { x: rand() * 400, y: rand() * 400 } };
        case 10:
          return { type: "cancelStroke" };
        case 11:
          return { type: "openDraft", draft: makeDraft(rand() < 0.5 ? "element" : "stroke") };
        case 12:
          return { type: "setDraftText", text: "note" };
        default:
          return { type: "closeDraft" };
      }
    };

    for (let i = 0; i < 250; i += 1) {
      state = annotationReducer(state, makeAction());
      // Tool/phase compatibility invariants:
      if (state.phase.kind === "selecting") {
        expect(state.tool).toBe("select");
        // No duplicate selectedIds
        expect(new Set(state.phase.selectedIds).size).toBe(state.phase.selectedIds.length);
      }
      if (state.phase.kind === "readyToDraw" || state.phase.kind === "drawing") {
        expect(state.tool).toBe("draw");
      }
      if (state.phase.kind === "drawing") {
        expect(state.phase.points.length).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it("picks top-most element by paintOrder and smallest area on tie", () => {
    const outer: SnapshotElement = {
      id: 1,
      tag: "section",
      text: "Container",
      bounds: { x: 0, y: 0, width: 400, height: 300 },
      visibleBounds: { x: 0, y: 0, width: 400, height: 300 },
      paintOrder: 1,
    };
    const inner: SnapshotElement = {
      id: 2,
      tag: "button",
      text: "Save",
      bounds: { x: 20, y: 20, width: 80, height: 32 },
      visibleBounds: { x: 20, y: 20, width: 80, height: 32 },
      paintOrder: 1,
    };
    const floating: SnapshotElement = {
      id: 3,
      tag: "div",
      text: "Tooltip",
      bounds: { x: 10, y: 10, width: 120, height: 60 },
      visibleBounds: { x: 10, y: 10, width: 120, height: 60 },
      paintOrder: 5,
    };

    expect(pickTopElementAt([outer, inner], 30, 30)?.id).toBe(2);
    expect(pickTopElementAt([outer, inner, floating], 30, 30)?.id).toBe(3);
    expect(pickTopElementAt([outer, inner], 999, 999)).toBeNull();
  });

  it("computes stroke bounds and scroll-offset SVG paths accurately", () => {
    const pts = [
      { x: 100, y: 50 },
      { x: 140, y: 90 },
    ];
    expect(strokeBounds(pts)).toEqual({ x: 100, y: 50, width: 40, height: 40 });
    expect(pointsToSvgPath(pts, 10, 20)).toBe("M 90.0 30.0 L 130.0 70.0");
    expect(pointsToSvgPath([], 0, 0)).toBe("");
  });
});
