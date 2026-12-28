import { expect, it } from "vitest";
import { iosThings, step, targetAt, type Target } from "@/features/device/pointing";

const glass = { width: 400, height: 800 };
const thing = (name: string, x: number, y: number, width: number, height: number): Target => ({
  role: "Button",
  name,
  box: { x, y, width, height },
});
const list = thing("List", 0, 0.2, 1, 0.5);
const row = thing("Buy milk", 0.05, 0.25, 0.9, 0.1);
const tick = thing("Done", 0.8, 0.27, 0.1, 0.05);

it("reads the named things of an iPhone, as far as they are on the screen", () => {
  const frame = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
  const things = iosThings({
    screen: glass,
    elements: [
      { label: "App", role: "Application", frame: frame(0, 0, 400, 800) },
      { role: "Group", frame: frame(0, 0, 100, 100) },
      { label: "Gone", role: "Button", frame: frame(0, 900, 100, 40) },
      { label: "Next page", role: "Button", frame: frame(300, 700, 200, 200) },
      { value: "milk", type: "TextField", frame: frame(100, 200, 200, 100) },
    ],
  });
  expect(things).toEqual([
    { role: "Button", name: "Next page", box: frame(0.75, 0.875, 0.25, 0.125) },
    { role: "TextField", name: "milk", box: frame(0.25, 0.25, 0.5, 0.125) },
  ]);
});

it.each([
  ["the smallest thing under the pointer", { x: 0.85, y: 0.29 }, "Done"],
  ["what lies around it", { x: 0.5, y: 0.29 }, "Buy milk"],
  ["a thing just beside the pointer", { x: 0.5, y: 0.196 }, "List"],
  ["the spot where nothing has a name", { x: 0.5, y: 0.9 }, "This spot"],
])("picks %s", (_, at, name) => {
  expect(targetAt(at, [list, row, tick], glass).name).toBe(name);
});

it("keeps a spot on the glass", () => {
  const { box } = targetAt({ x: 1, y: 0 }, [], glass);
  expect(box.x + box.width).toBeCloseTo(1);
  expect(box.y).toBe(0);
  expect([box.width * glass.width, box.height * glass.height]).toEqual([44, 44]);
});

it("goes round with the arrow keys", () => {
  const all = [list, row, tick];
  expect(step(null, 1, all)).toBe(list);
  expect(step(null, -1, all)).toBe(tick);
  expect(step(tick, 1, all)).toBe(list);
  expect(step(list, -1, all)).toBe(tick);
  expect(step(row, 1, [])).toBe(row);
});
