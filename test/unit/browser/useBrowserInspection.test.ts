import { describe, expect, it } from "vitest";
import {
  areBoundsEqual,
  getInspectionScreenshotRect,
  isInspectShortcut,
  serializeInspectionRecord,
} from "@/features/browser/hooks/useBrowserInspection";

describe("useBrowserInspection helpers", () => {
  it("matches Cmd/Ctrl+Shift+D without repeat or Alt", () => {
    expect(
      isInspectShortcut({
        repeat: false,
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        key: "d",
      })
    ).toBe(true);
    expect(
      isInspectShortcut({
        repeat: false,
        metaKey: false,
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        key: "D",
      })
    ).toBe(true);
    expect(
      isInspectShortcut({
        repeat: true,
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        key: "d",
      })
    ).toBe(false);
    expect(
      isInspectShortcut({
        repeat: false,
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: true,
        key: "d",
      })
    ).toBe(false);
  });

  it("serializes inspection key/value records with the requested separator", () => {
    expect(serializeInspectionRecord(undefined, ": ")).toBeUndefined();
    expect(serializeInspectionRecord({ color: "red", display: "flex" }, ": ")).toBe(
      "color: red; display: flex"
    );
    expect(serializeInspectionRecord({ id: "cta", role: "button" }, "=")).toBe(
      "id=cta; role=button"
    );
  });

  it("pads inspection screenshot rects without allowing negative coordinates", () => {
    expect(getInspectionScreenshotRect({ left: 10, top: 4, width: 100, height: 40 })).toEqual({
      x: 0,
      y: 0,
      width: 148,
      height: 88,
    });
    expect(getInspectionScreenshotRect({ left: 80, top: 60, width: 50, height: 30 })).toEqual({
      x: 56,
      y: 36,
      width: 98,
      height: 78,
    });
  });

  it("compares webview bounds accurately", () => {
    const bounds = { x: 10, y: 20, width: 800, height: 600 };
    expect(areBoundsEqual(null, null)).toBe(true);
    expect(areBoundsEqual(bounds, null)).toBe(false);
    expect(areBoundsEqual(bounds, { ...bounds })).toBe(true);
    expect(areBoundsEqual(bounds, { ...bounds, height: 601 })).toBe(false);
  });
});
