import { useEffect, useRef } from "react";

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
  working: { cells: grid(8), res: 8, color: "var(--mark-working)", light: shimmer },
  tool: { cells: grid(12), res: 12, color: "var(--mark-tool)", light: sweep },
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

/** One of the app's marks, moving. `size` is its size in the app; it fills the box it is in. */
export function Working({ mark = "working", size }: { mark?: keyof typeof MARKS; size: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const { cells, res, light: lightOf } = MARKS[mark];
    canvas.width = canvas.height = size * 2;
    ctx.scale(2, 2);
    const cell = size / res;
    const dot = cell * 0.8;
    ctx.fillStyle = getComputedStyle(canvas).color;
    let frame = 0;
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      ctx.clearRect(0, 0, size, size);
      ctx.save();
      ctx.beginPath();
      ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.globalAlpha = 0.04;
      ctx.fill();
      for (const one of cells) {
        const light = lightOf(one, now / 1000);
        if (light < 0.008) continue;
        const x = one.col * cell + cell * 0.1;
        const y = one.row * cell + cell * 0.1;
        ctx.globalAlpha = light * 0.3;
        ctx.fillRect(x - dot * 0.2, y - dot * 0.2, dot * 1.4, dot * 1.4);
        ctx.globalAlpha = light;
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
  return (
    <canvas
      ref={ref}
      aria-hidden
      className="block h-full w-full"
      style={{ color: MARKS[mark].color }}
    />
  );
}
