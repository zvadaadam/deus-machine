import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useResizeHandle } from "@/features/workspace/hooks/useResizeHandle";

function createDomStubs() {
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const doc = {
    nodeType: 9,
    body: { style: { cursor: "", userSelect: "" } },
    addEventListener(type: string, fn: (e: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event: unknown) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
    },
  };
  return doc;
}

describe("useResizeHandle imperative drag mode", () => {
  let doc: ReturnType<typeof createDomStubs>;

  beforeEach(() => {
    doc = createDomStubs();
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("streams clamped sizes to onDragMove and commits onSizeChange once on mouseup", () => {
    const onSizeChange = vi.fn();
    const onDragStart = vi.fn();
    const onDragMove = vi.fn();
    const onDragEnd = vi.fn();
    let latest!: ReturnType<typeof useResizeHandle>;

    function Harness() {
      latest = useResizeHandle({
        onSizeChange,
        onDragStart,
        onDragMove,
        onDragEnd,
        enabled: true,
        direction: "horizontal",
        mode: "primary",
        minPrimarySize: 200,
        minSecondarySize: 400,
      });
      return null;
    }

    const root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
    try {
      act(() => root.render(createElement(Harness)));

      const container = {
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 800 }),
      };
      const handle = { parentElement: container };

      act(() => {
        latest.handleProps.onMouseDown({
          preventDefault: vi.fn(),
          currentTarget: handle,
        } as unknown as React.MouseEvent);
      });

      expect(onDragStart).toHaveBeenCalledTimes(1);
      expect(latest.isDragging).toBe(true);
      expect(onSizeChange).not.toHaveBeenCalled();

      // Move inside bounds and beyond both clamp edges — zero onSizeChange commits mid-drag.
      doc.dispatch("mousemove", { clientX: 380, clientY: 100 });
      doc.dispatch("mousemove", { clientX: 120, clientY: 100 }); // clamped to 200
      doc.dispatch("mousemove", { clientX: 950, clientY: 100 }); // clamped to 800 (1200 - 400)
      doc.dispatch("mousemove", { clientX: 460.4, clientY: 100 }); // rounded to 460

      expect(onDragMove.mock.calls).toEqual([[380], [200], [800], [460]]);
      expect(onSizeChange).not.toHaveBeenCalled();

      act(() => {
        doc.dispatch("mouseup", {});
      });

      expect(onSizeChange).toHaveBeenCalledTimes(1);
      expect(onSizeChange).toHaveBeenCalledWith(460);
      expect(onDragEnd).toHaveBeenCalledTimes(1);
      expect(onDragEnd).toHaveBeenCalledWith(460);
      expect(latest.isDragging).toBe(false);

      // Double-click still resets to null.
      act(() => {
        latest.handleProps.onDoubleClick();
      });
      expect(onSizeChange).toHaveBeenLastCalledWith(null);
    } finally {
      act(() => root.unmount());
    }
  });
});
