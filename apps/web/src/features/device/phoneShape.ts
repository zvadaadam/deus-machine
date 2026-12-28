/** The body of a phone or a tablet, from the corners Expo measured for its screen. */
import { useMemo, useState } from "react";
import { displayScreen, type ScreenSize } from "@expo/hub-client";
import {
  resolveScreenShape,
  rotateScreenShape,
  SCREEN_SHAPES,
  screenShapeOrientation,
  type ScreenCorner,
  type ScreenShape,
} from "@expo/hub-client/shapes";
import type { HubDevice } from "@shared/types/device-hub";

type Model = Pick<HubDevice, "platform" | "name">;

export interface Phone {
  /** The glass held upright and as the viewer sees it, in the phone's own points. */
  upright: ScreenShape;
  glass: ScreenShape;
  /** Clockwise quarter turns from upright. */
  turns: 0 | 1 | 2 | 3;
  /** What the camera cuts out of the screen. Deus speaks from there. */
  cutout: "island" | "punch" | null;
  /** The island of the iPhone 18 Pro is three quarters as wide as the ones before it. */
  slim: boolean;
  homeButton: boolean;
  tablet: boolean;
  /** The metal around the black border around the glass. */
  rim: number;
  bezel: { side: number; end: number };
}

const island = ["iPhone16Pro", "iPhone16ProMax", "iPhoneAir", "iPhone14Pro", "iPhone14ProMax"];
const cutouts = new Map<ScreenShape, Phone["cutout"]>(
  Object.entries(SCREEN_SHAPES).map(([name, shape]) => [
    shape,
    island.includes(name) ? "island" : /^pixel(?!.*Inner)/.test(name) ? "punch" : null,
  ])
);

const square = (corner: ScreenCorner, width: number, height: number): ScreenShape => ({
  width,
  height,
  topLeft: corner,
  topRight: corner,
  bottomRight: corner,
  bottomLeft: corner,
});

/** An AVD is named after its hardware, "Pixel_9_Pro_API_36", unless somebody renamed it. */
const hardware = ({ platform, name }: Model) =>
  platform === "ios"
    ? name
    : name
        .toLowerCase()
        .replace(/[\s-]+/g, "_")
        .replace(/_api_.*$/, "");

/** A renamed iPhone is still known by its pixels. */
function byPixels(platform: HubDevice["platform"], short: number, long: number) {
  if (platform !== "ios") return null;
  return (
    Object.values(SCREEN_SHAPES).find((s) =>
      [2, 3].some((scale) => s.width * scale === short && s.height * scale === long)
    ) ?? null
  );
}

function uprightShape(device: Model | undefined, screen: ScreenSize | null): ScreenShape {
  if (!device) return SCREEN_SHAPES.iPhone16Pro;
  const { platform, name } = device;
  const ios = platform === "ios";
  const short = screen && Math.min(screen.width, screen.height);
  const long = screen && Math.max(screen.width, screen.height);
  const known =
    resolveScreenShape({ platform, model: hardware(device), display: screen?.display, screen }) ??
    (short && long ? byPixels(platform, short, long) : null);
  if (known) return known;
  // Expo has no shape for what has a Home button: a 9:16 or 3:4 screen with square corners.
  const flat = { size: 3, n: 2.4 };
  if (!short || !long) {
    if (!ios) return SCREEN_SHAPES.pixel10;
    if (/^iP(?:od|hone (?:SE|[5-8]))/.test(name)) return square(flat, 375, 667);
    if (!name.startsWith("iPad")) return SCREEN_SHAPES.iPhone16Pro;
    // Without that button, an iPad is named after its chip.
    return /\([AM]\d/.test(name) ? SCREEN_SHAPES.iPadMini6thGen : square(flat, 768, 1024);
  }
  const ratio = short / long;
  const wide = ratio > 0.62;
  // A point of Apple's is two or three pixels wide. An Android phone is only drawn by this.
  const width = ios ? short / (wide || short < 1000 ? 2 : 3) : wide ? 820 : 390;
  const homeButton = ios && [9 / 16, 3 / 4].some((old) => Math.abs(ratio - old) < 0.003);
  return square(homeButton ? flat : { size: 44, n: 2.4 }, width, width / ratio);
}

const quarterTurns = {
  portrait: 0,
  landscape_left: 1,
  portrait_upside_down: 2,
  landscape_right: 3,
} as const;

export function phoneOf(device: Model | undefined, screen: ScreenSize | null): Phone {
  const upright = uprightShape(device, screen);
  const orientation = screenShapeOrientation(displayScreen(screen));
  const cutout = cutouts.get(upright) ?? null;
  const tablet = upright.width > 700 && upright.height > upright.width * 1.2;
  const homeButton = !tablet && device?.platform === "ios" && upright.topLeft.size < 6;
  const border = tablet ? 30 : cutout ? 9.5 : 12;
  return {
    upright,
    glass: rotateScreenShape(upright, orientation),
    turns: quarterTurns[orientation],
    cutout,
    slim: device?.platform === "ios" && /^iPhone 18 Pro/.test(device.name),
    homeButton,
    tablet,
    rim: tablet ? 6 : 4.5,
    bezel: homeButton ? { side: 15, end: 98 } : { side: border, end: border },
  };
}

/** The size of the whole phone as the viewer sees it, in its own points. */
export function bodySize({ upright, rim, bezel, turns }: Phone) {
  const width = upright.width + (bezel.side + rim) * 2;
  const height = upright.height + (bezel.end + rim) * 2;
  return turns % 2 ? { width: height, height: width } : { width, height };
}

/** The body's corners around its glass, clockwise. With a Home button, only the body is round. */
export const bodyCorners = ({ bezel, rim }: Phone, glass: ScreenShape): ScreenCorner[] =>
  [glass.topLeft, glass.topRight, glass.bottomRight, glass.bottomLeft].map(({ size, n }) => ({
    size: rim + (bezel.end > bezel.side ? 50 : size + bezel.side),
    n,
  }));

export interface Size {
  width: number;
  height: number;
}

/** Where the phone stands: in the middle, as large as fits, never larger than it is. */
export function standOn(stage: Size, phone: Phone) {
  const space = (stage.width < 280 ? 8 : stage.width < 460 ? 12 : 18) * 2;
  const size = bodySize(phone);
  const k = Math.max(
    0.05,
    Math.min((stage.width - space) / size.width, (stage.height - space) / size.height, 1)
  );
  const width = size.width * k;
  const height = size.height * k;
  const { glass, bezel, rim, turns } = phone;
  const [side, end] = turns % 2 ? [bezel.end, bezel.side] : [bezel.side, bezel.end];
  return {
    k,
    body: { left: (stage.width - width) / 2, top: (stage.height - height) / 2, width, height },
    /** Within the body. */
    glass: {
      left: (side + rim) * k,
      top: (end + rim) * k,
      width: glass.width * k,
      height: glass.height * k,
    },
  };
}

export type Place = ReturnType<typeof standOn>;

/** The black shape the camera sits in, on the upright glass. It is centred across. */
export function cutoutBox({ cutout, slim, upright }: Phone) {
  if (cutout === "punch") return { width: 25, height: 25, top: 17 };
  if (cutout !== "island") return null;
  const { width } = upright;
  return {
    width: slim ? 95 : 125,
    height: 37,
    top: width === 420 ? 20 : width < 400 || width === 430 ? 11 : 14,
  };
}

/** The picture can drop for a moment. The phone keeps the side it was turned to, until it is off. */
export function usePhone(device: HubDevice | undefined, screen: ScreenSize | null) {
  const key = device ? device.platform + device.name + device.id : "";
  const [kept, setKept] = useState({ key, screen });
  if (kept.key !== key || (screen && screen !== kept.screen)) setKept({ key, screen });
  const { platform, name, booted } = device ?? {};
  return useMemo(() => {
    const phone = phoneOf(platform && name ? { platform, name } : undefined, kept.screen);
    return booted ? phone : { ...phone, turns: 0 as const, glass: phone.upright };
  }, [platform, name, booted, kept.screen]);
}

/** A box whose corners are superellipses, as real glass has. An SVG path, clockwise. */
export function outline(
  x: number,
  y: number,
  width: number,
  height: number,
  corners: ScreenCorner[]
) {
  const steps = 14;
  const arcs = [
    [x, y, 1, 1],
    [x + width, y, -1, 1],
    [x + width, y + height, -1, -1],
    [x, y + height, 1, -1],
  ].map(([cornerX, cornerY, right, down], i) => {
    const { size, n } = corners[i];
    const arc = Array.from({ length: steps + 1 }, (_, step) => {
      const angle = (step / steps) * (Math.PI / 2);
      const px = cornerX + right * size * (1 - Math.cos(angle) ** (2 / n));
      const py = cornerY + down * size * (1 - Math.sin(angle) ** (2 / n));
      return `${px.toFixed(2)} ${py.toFixed(2)}`;
    });
    return i % 2 ? arc.reverse() : arc;
  });
  return `M${arcs.flat().join("L")}Z`;
}
