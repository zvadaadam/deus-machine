/**
 * The page's motion. A scene is a stack of real captures with one clock: it starts once its images
 * are in, stops off screen, and never starts for a visitor who asked for less motion. The still
 * under it is complete on its own.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

export const OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
export const MOVE = "cubic-bezier(0.77, 0, 0.175, 1)";

function useMedia(query: string) {
  return useSyncExternalStore(
    (changed) => {
      const media = matchMedia(query);
      media.addEventListener("change", changed);
      return () => media.removeEventListener("change", changed);
    },
    () => matchMedia(query).matches,
    () => false
  );
}

/** True in a browser that wants motion and, if a query is given, matches it. */
export function useMoves(query?: string) {
  const calm = "(prefers-reduced-motion: no-preference)";
  return useMedia(query ? `${calm} and (${query})` : calm);
}

/** A moment of a scene: its second, then what is true from there on. */
export type Moment = readonly [second: number, frame: Keyframe];
export type Track = readonly [selector: string, moments: readonly Moment[]];

/** Something that appears at one second, and stays. */
export const appears = (selector: string, second: number, over = 0.2): Track => [
  selector,
  [
    [second, { opacity: 0, easing: OUT }],
    [second + over, { opacity: 1 }],
  ],
];

const frames = (moments: readonly Moment[], length: number): Keyframe[] => {
  const first = moments[0];
  const last = moments[moments.length - 1];
  return [
    { ...first[1], easing: "linear", offset: 0 },
    ...moments.map(([second, frame]) => ({ ...frame, offset: second / length })),
    { ...last[1], offset: 1 },
  ];
};

/** Plays the tracks on the elements inside the returned ref while they are on screen. */
export function useScene<T extends HTMLElement>(
  tracks: readonly Track[] | null,
  length: number,
  { once = false } = {}
) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const root = ref.current;
    if (!root || !tracks) return;
    let running: Animation[] = [];
    let seen = false;
    let gone = false;
    const run = () => running.forEach((one) => (seen ? one.play() : one.pause()));
    const watch = new IntersectionObserver(
      ([entry]) => {
        const now = entry.isIntersecting;
        if (now === seen) return;
        seen = now;
        if (!once || running[0]?.playState !== "finished") run();
      },
      { threshold: 0.4 }
    );
    void Promise.all([...root.querySelectorAll("img")].map((image) => image.decode())).then(
      () => {
        if (gone) return;
        running = tracks.flatMap(([selector, moments]) =>
          [...root.querySelectorAll(selector)].map((element) => {
            const one = element.animate(frames(moments, length), {
              duration: length * 1000,
              iterations: once ? 1 : Infinity,
              fill: "both",
            });
            one.pause();
            return one;
          })
        );
        run();
      },
      () => undefined // An image that did not load leaves the still.
    );
    watch.observe(root);
    return () => {
      gone = true;
      watch.disconnect();
      running.forEach((one) => one.cancel());
    };
  }, [tracks, length, once]);
  return ref;
}

/* The app's own working marks (apps/web/src/features/session/ui/CircularPixelGrid.tsx). */
type Cell = { col: number; row: number; nx: number; ny: number; dist: number; seed: number };
const grid = (res: number) => {
  const cells: Cell[] = [];
  for (let row = 0; row < res; row++)
    for (let col = 0; col < res; col++) {
      const nx = (col + 0.5 - res / 2) / (res / 2);
      const ny = (row + 0.5 - res / 2) / (res / 2);
      const dist = Math.hypot(nx, ny);
      const seed = ((col * 7919 + row * 6271 + col * row * 31) % 997) / 997;
      if (dist <= 1) cells.push({ col, row, nx, ny, dist, seed });
    }
  return cells;
};
/** An agent at work, as the sidebar marks one, and the chat's own mark while a tool runs. */
const MARKS = {
  working: { cells: grid(8), res: 8, rgb: "121, 121, 121", light: shimmer },
  tool: { cells: grid(12), res: 12, rgb: "191, 135, 34", light: sweep },
};

function shimmer({ nx, ny, dist, seed }: Cell, t: number) {
  const p1 = t * 1.2 + (1 - Math.cos(t * 0.7)) * 0.9;
  const p2 = t * 0.9 + (1 - Math.cos(t * 0.5 + 2)) * 0.7;
  const p3 = t * 0.7 + (1 - Math.cos(t * 0.6 + 4)) * 0.5;
  const w1 = Math.sin(nx * 3.5 - p1 * 2.2 + seed * 0.3);
  const w2 = Math.sin((nx * -0.73 + ny * 0.68) * 3 - p2 * 2.5 + seed * 0.5);
  const w3 = Math.sin((nx * -0.17 + ny * -0.98) * 2.8 - p3 * 1.8 + seed * 0.2);
  const raw = (w1 * 0.4 + w2 * 0.35 + w3 * 0.25 + 1) / 2;
  return raw ** 3 * 0.65 * (dist < 0.85 ? 1 : 1 - (dist - 0.85) / 0.15);
}

function sweep({ nx, ny, dist }: Cell, t: number) {
  let behind = Math.atan2(ny, nx) - (((t * Math.PI * 2) / 2.4) % (Math.PI * 2));
  if (behind < -Math.PI) behind += Math.PI * 2;
  const lit =
    behind >= 0 && behind < 0.5
      ? 1 - behind / 0.5
      : behind < 0 && behind > -1.4
        ? (1 + behind / 1.4) * 0.5
        : 0;
  return Math.max(lit * (0.25 + dist * 0.75), (1 - dist) * 0.1);
}

/** One of the app's marks, moving. `size` is the app's; the box scales it. */
export function Working({
  mark = "working",
  size = 14,
  style,
}: {
  mark?: keyof typeof MARKS;
  size?: number;
  style?: React.CSSProperties;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const { cells, res, rgb, light: lightOf } = MARKS[mark];
    canvas.width = canvas.height = size * 2;
    ctx.scale(2, 2);
    const cell = size / res;
    const dot = cell * 0.8;
    let frame = 0;
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      ctx.clearRect(0, 0, size, size);
      ctx.save();
      ctx.beginPath();
      ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.fillStyle = `rgba(${rgb}, 0.04)`;
      ctx.fill();
      for (const one of cells) {
        const light = lightOf(one, now / 1000);
        if (light < 0.008) continue;
        const x = one.col * cell + cell * 0.1;
        const y = one.row * cell + cell * 0.1;
        ctx.fillStyle = `rgba(${rgb}, ${light * 0.3})`;
        ctx.fillRect(x - dot * 0.2, y - dot * 0.2, dot * 1.4, dot * 1.4);
        ctx.fillStyle = `rgba(${rgb}, ${light})`;
        ctx.fillRect(x, y, dot, dot);
      }
      ctx.restore();
    };
    const watch = new IntersectionObserver(([entry]) => {
      cancelAnimationFrame(frame);
      if (entry.isIntersecting) frame = requestAnimationFrame(draw);
    });
    watch.observe(canvas);
    return () => {
      watch.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [mark, size]);
  return <canvas ref={ref} aria-hidden style={style} />;
}

/** False until the page has settled, so a scene never competes with the first paint. */
export function useSettled() {
  const [settled, set] = useState(false);
  useEffect(() => {
    const go = () => set(true);
    if (document.readyState === "complete") {
      const wait = setTimeout(go, 200);
      return () => clearTimeout(wait);
    }
    addEventListener("load", go, { once: true });
    return () => removeEventListener("load", go);
  }, []);
  return settled;
}
