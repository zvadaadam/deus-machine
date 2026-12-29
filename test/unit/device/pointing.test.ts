import { expect, it } from "vitest";
import {
  clicked,
  iosThings,
  isOld,
  spotAt,
  step,
  thingAt,
  type Target,
} from "@/features/device/pointing";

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
  const button = { role_description: "Button", type: "Button" };
  const things = iosThings([
    {
      AXLabel: "App",
      type: "Application",
      frame: frame(0, 0, 400, 800),
      children: [
        {
          type: "Group",
          frame: frame(0, 0, 100, 100),
          children: [{ ...button, AXLabel: "Gone", frame: frame(0, 900, 100, 40) }],
        },
        { ...button, AXLabel: "Next page", frame: frame(300, 700, 200, 200) },
        { AXValue: "milk", type: "TextField", frame: frame(100, 200, 200, 100) },
        { AXLabel: "Wi-Fi", type: "GenericElement", frame: frame(0, 0, 40, 40) },
      ],
    },
  ]);
  expect(things).toEqual([
    { role: "Button", name: "Next page", box: frame(0.75, 0.875, 0.25, 0.125) },
    { role: "TextField", name: "milk", box: frame(0.25, 0.25, 0.5, 0.125) },
    { role: "", name: "Wi-Fi", box: frame(0, 0, 0.1, 0.05) },
  ]);
});

it.each([
  ["the smallest thing under the pointer", { x: 0.85, y: 0.29 }, "Done"],
  ["what lies around it", { x: 0.5, y: 0.29 }, "Buy milk"],
  ["a thing just beside the pointer", { x: 0.5, y: 0.196 }, "List"],
  ["nothing where nothing has a name", { x: 0.5, y: 0.9 }, undefined],
])("finds %s", (_, at, name) => {
  expect(thingAt(at, [list, row, tick], glass)?.name).toBe(name);
});

const click = (x: number, y: number) => ({ at: { x, y }, after: 99 });
it.each([
  [
    "no name from a pre-click read",
    click(0.5, 0.29),
    { things: [row], askedAt: 50, request: 99 },
    undefined,
  ],
  [
    "the name from the next read",
    click(0.5, 0.29),
    { things: [row], askedAt: 50, request: 100 },
    "Buy milk",
  ],
  ["nothing before the first reading", click(0.5, 0.29), null, undefined],
  [
    "nothing while a name can still come",
    click(0.5, 0.9),
    { things: [row], request: 99, askedAt: 99 },
    undefined,
  ],
  [
    "the spot once a later reading has no name",
    click(0.5, 0.9),
    { things: [], request: 100, askedAt: 100 },
    "This spot",
  ],
  [
    "the spot when the phone could not tell",
    click(0.5, 0.29),
    { things: [], request: 100, askedAt: 100 },
    "This spot",
  ],
])("picks %s", (_, at, last, name) => {
  expect(clicked(at, last, glass)?.name).toBe(name);
});

it.each([
  ["was asked for before the app came up", { askedAt: 99, app: "Notes" }, true],
  ["still names the app before it", { askedAt: 100, app: "Shop" }, true],
  ["names the new app", { askedAt: 100, app: "Notes" }, false],
  ["shows an alert", { askedAt: 100, app: "" }, false],
  ["insists on the app before it", { askedAt: 100 + 20_000, app: "Shop" }, false],
])("knows whether a reading that %s is old", (_, reading, old) => {
  const front = { name: "Notes", before: new Set(["Shop"]), since: 100 };
  expect(isOld({ things: [], request: 1, ...reading }, front)).toBe(old);
  // Two builds of one app have one name.
  expect(isOld({ things: [], request: 1, ...reading }, { ...front, name: "Shop" })).toBe(
    reading.askedAt < 100
  );
});

it("keeps a spot on the glass", () => {
  const { box } = spotAt({ x: 1, y: 0 }, glass);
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
