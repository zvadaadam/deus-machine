/** What a click on the picture means. Places are in parts of the glass, 0 to 1. */
import type { AccessibilityNode } from "@expo/hub-client";
import type { Size } from "./phoneShape";

export interface Point {
  x: number;
  y: number;
}
export interface Box extends Point, Size {}
export interface Target {
  role: string;
  name: string;
  box: Box;
}
/** An iPhone’s screen as the device service tells it, in points. */
export interface IosScreen {
  screen: Size;
  elements: { label?: string; value?: string; role?: string; type?: string; frame: Box }[];
}

const area = ({ width, height }: Size) => width * height;
/** Everything with a name, but for what fills the screen. */
const named = (all: Target[]) =>
  all.filter(({ name, box }) => name && box.width > 0 && box.height > 0 && area(box) < 0.8);

/** The part of a thing that is on the screen, as where it begins and how long it is. */
function part(from: number, length: number, screen: number) {
  const start = Math.max(from / screen, 0);
  return [start, Math.min((from + length) / screen, 1) - start] as const;
}

export const iosThings = ({ screen, elements }: IosScreen) =>
  named(
    elements.map(({ label, value, role, type, frame }) => {
      const [x, width] = part(frame.x, frame.width, screen.width);
      const [y, height] = part(frame.y, frame.height, screen.height);
      return { role: role || type || "", name: label || value || "", box: { x, y, width, height } };
    })
  );
export const androidThings = (nodes: readonly AccessibilityNode[]) =>
  named(nodes.map(({ role, label, frame }) => ({ role, name: label, box: frame })));

/** The smallest thing under the pointer. Where nothing has a name, a fingertip’s worth of screen. */
export function targetAt(at: Point, things: readonly Target[], glass: Size): Target {
  const near = { x: 4 / glass.width, y: 4 / glass.height };
  const [hit] = things
    .filter(
      ({ box: { x, y, width, height } }) =>
        at.x >= x - near.x &&
        at.x <= x + width + near.x &&
        at.y >= y - near.y &&
        at.y <= y + height + near.y
    )
    .sort((a, b) => area(a.box) - area(b.box));
  if (hit) return hit;
  const width = 44 / glass.width;
  const height = 44 / glass.height;
  const within = (value: number, size: number) => Math.min(Math.max(value - size / 2, 0), 1 - size);
  return {
    role: "Spot",
    name: "This spot",
    box: { x: within(at.x, width), y: within(at.y, height), width, height },
  };
}

/** The thing before or after this one, for the arrow keys. */
export function step(from: Target | null, by: 1 | -1, things: readonly Target[]) {
  const index = things.findIndex(
    ({ name, box }) => name === from?.name && box.x === from.box.x && box.y === from.box.y
  );
  const next = index < 0 && by < 0 ? things.length - 1 : index + by + things.length;
  return things[next % things.length] ?? from;
}

/** The picture with what was pointed at marked on it, when it shows the screen as the viewer saw it. */
export async function markShot(shot: Blob, { x, y, width, height }: Box, glass: Size) {
  const image = await createImageBitmap(shot);
  if (Math.abs(image.width / image.height - glass.width / glass.height) > 0.02) return shot;
  const canvas = new OffscreenCanvas(image.width, image.height);
  const draw = canvas.getContext("2d")!;
  const point = image.width / glass.width;
  const room = 5 * point;
  draw.drawImage(image, 0, 0);
  draw.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue("--primary");
  draw.lineWidth = 2 * point;
  draw.beginPath();
  draw.roundRect(
    x * image.width - room,
    y * image.height - room,
    width * image.width + room * 2,
    height * image.height + room * 2,
    10 * point
  );
  draw.stroke();
  return canvas.convertToBlob({ type: "image/png" });
}
