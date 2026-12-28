import { SCREEN_SHAPES } from "@expo/hub-client/shapes";
import { expect, it } from "vitest";
import { bodySize, cutoutBox, phoneOf, standOn } from "@/features/device/phoneShape";

const ios = (name: string) => ({ platform: "ios", name }) as const;
const pro = { width: 1206, height: 2622 };

it.each([
  ["an iPhone with an island", ios("iPhone 17 Pro"), null, "island", false],
  ["one with a Home button", ios("iPhone SE (3rd generation)"), null, null, false],
  ["a tablet", ios("iPad Pro 13-inch (M5)"), null, null, true],
  ["one with a Home button", ios("iPad (9th generation)"), null, null, true],
  ["one Expo has no shape for", ios("iPad mini (A20 Pro)"), null, null, true],
  ["a renamed iPhone, by its pixels", ios("Shop test"), pro, "island", false],
  [
    "an AVD, by its file name",
    { platform: "android", name: "Pixel_9_API_36" },
    null,
    "punch",
    false,
  ],
] as const)("knows %s", (_, device, screen, cutout, tablet) => {
  expect(phoneOf(device, screen)).toMatchObject({ cutout, tablet, turns: 0 });
});

it("has the size in points of a phone Expo has no shape for", () => {
  const off = phoneOf(ios("iPhone SE (3rd generation)"), null);
  const on = phoneOf(ios("iPhone SE (3rd generation)"), { width: 750, height: 1334 });
  expect(off).toEqual(on);
  expect(on.glass).toMatchObject({ width: 375, height: 667 });
  expect(on.bezel.end).toBeGreaterThan(on.bezel.side);
  const next = phoneOf(ios("iPhone 21"), { width: 1200, height: 2700 });
  expect(next.glass).toMatchObject({ width: 400, height: 900 });
});

it.each([
  ["iPad (9th generation)", 1620, 2160, 3],
  ["iPad mini (A20 Pro)", 1512, 2316, 44],
])("keeps the shape of %s when it starts", (name, width, height, corner) => {
  const off = phoneOf(ios(name), null).glass;
  const on = phoneOf(ios(name), { width, height }).glass;
  expect(on).toMatchObject({ width: width / 2, height: height / 2, topLeft: { size: corner } });
  expect(off.width / off.height).toBeCloseTo(on.width / on.height, 2);
});

it("turns the same phone on its side", () => {
  const upright = phoneOf(ios("iPhone 17 Pro"), pro);
  const turned = phoneOf(ios("iPhone 17 Pro"), {
    width: 2622,
    height: 1206,
    orientation: "landscape_right",
    framesUpright: true,
  });
  expect(turned.turns).toBe(3);
  expect(turned.upright).toBe(upright.upright);
  expect(turned.glass).toMatchObject({ width: upright.glass.height, height: upright.glass.width });
  expect(bodySize(turned)).toEqual({
    width: bodySize(upright).height,
    height: bodySize(upright).width,
  });
});

it.each([
  [538, 836],
  [230, 600],
  [900, 340],
  [2000, 2000],
])("stands in the middle of %s × %s, whole and never larger than it is", (width, height) => {
  for (const name of ["iPhone 17 Pro", "iPhone SE (3rd generation)", "iPad Pro 13-inch (M5)"]) {
    const { k, body, glass } = standOn({ width, height }, phoneOf(ios(name), null));
    expect(k).toBeLessThanOrEqual(1);
    expect(body.left).toBeGreaterThanOrEqual(8);
    expect(body.top).toBeGreaterThanOrEqual(8);
    expect(body.left * 2 + body.width).toBeCloseTo(width);
    expect(body.top * 2 + body.height).toBeCloseTo(height);
    expect(glass.left * 2 + glass.width).toBeCloseTo(body.width);
  }
});

it("has a shape for the phone it shows before one is chosen", () => {
  expect(phoneOf(undefined, null).upright).toBe(SCREEN_SHAPES.iPhone16Pro);
});

it.each([
  ["iPhone 18 Pro", { width: 95, height: 37, top: 14 }],
  ["iPhone 17 Pro", { width: 125, height: 37, top: 14 }],
])("covers no more than the camera of %s", (name, box) => {
  expect(cutoutBox(phoneOf(ios(name), pro))).toEqual(box);
});

it.each([
  ["iPhone SE (3rd generation)", true],
  ["iPhone 18 Pro", false],
  ["iPad Pro 13-inch (M5)", false],
])("knows whether %s has a Home button", (name, homeButton) => {
  expect(phoneOf(ios(name), null).homeButton).toBe(homeButton);
});
