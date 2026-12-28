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
/** A thing on an iPhone’s screen, in points, with the things in it. The first is the app. */
export interface IosNode {
  AXLabel?: string | null;
  AXValue?: unknown;
  role_description?: string | null;
  type?: string;
  frame: Box;
  children?: IosNode[];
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

const withAllIn = (nodes: IosNode[]): IosNode[] =>
  nodes.flatMap((node) => [node, ...withAllIn(node.children ?? [])]);

export function iosThings(nodes: IosNode[]) {
  const screen = nodes[0].frame;
  return named(
    withAllIn(nodes).map(({ AXLabel, AXValue, role_description, type, frame }) => {
      const [x, width] = part(frame.x, frame.width, screen.width);
      const [y, height] = part(frame.y, frame.height, screen.height);
      return {
        role: role_description || (type !== "GenericElement" && type) || "",
        name: AXLabel || (typeof AXValue === "string" ? AXValue : ""),
        box: { x, y, width, height },
      };
    })
  );
}
export const androidThings = (nodes: readonly AccessibilityNode[]) =>
  named(nodes.map(({ role, label, frame }) => ({ role, name: label, box: frame })));

/** The smallest thing with a name under the pointer. */
export function thingAt(at: Point, things: readonly Target[], glass: Size): Target | undefined {
  const near = { x: 4 / glass.width, y: 4 / glass.height };
  return things
    .filter(
      ({ box: { x, y, width, height } }) =>
        at.x >= x - near.x &&
        at.x <= x + width + near.x &&
        at.y >= y - near.y &&
        at.y <= y + height + near.y
    )
    .sort((a, b) => area(a.box) - area(b.box))[0];
}

/** A fingertip’s worth of screen, for where nothing has a name. */
export function spotAt(at: Point, glass: Size): Target {
  const width = 44 / glass.width;
  const height = 44 / glass.height;
  const within = (value: number, size: number) => Math.min(Math.max(value - size / 2, 0), 1 - size);
  return {
    role: "Spot",
    name: "This spot",
    box: { x: within(at.x, width), y: within(at.y, height), width, height },
  };
}

/** The screen as it was when the phone was asked for it. Nothing is on it if the phone could not tell. */
export interface Reading {
  things: readonly Target[];
  request: number;
  askedAt: number;
  /** Whose screen it says it is. An alert or the Home Screen has no name. */
  app?: string | null;
}
/** The app that an iPhone says came to the front, and the one it came after. */
export interface Front {
  name?: string;
  before?: (string | null | undefined)[];
  since: number;
}
/** A loaded Mac needs up to eight seconds for a reading. After this long there is no answer to wait for. */
export const hungMs = 20_000;

// An app can be reported in front before it is drawn, or without ever
// appearing. Believe the phone if it still reports the old label 20 s later.
export const isOld = ({ askedAt, app }: Reading, { name, before, since }: Front) =>
  askedAt < since || (!!app && before?.includes(app) && app !== name && askedAt < since + hungMs);

/** Where the person clicked, before it is known what is there. */
export interface Click {
  at: Point;
  after: number;
}

/** What was clicked, or null while the phone has to be asked. It is a spot once a later reading has no name for it. */
export function clicked({ at, after }: Click, last: Reading | null, glass: Size): Target | null {
  if (!last || last.request <= after) return null;
  return thingAt(at, last.things, glass) ?? spotAt(at, glass);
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
