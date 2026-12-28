import { useId } from "react";
import { bodyCorners, bodySize, outline, type Phone } from "./phoneShape";

/** Side buttons: the edge they sit on, how far down, and how long. */
type Key = ["left" | "right", number, number];
const iPhoneKeys: Key[] = [
  ["left", 0.188, 32],
  ["left", 0.252, 60],
  ["left", 0.337, 60],
  ["right", 0.279, 98],
];
const pixelKeys: Key[] = [
  ["right", 0.2, 58],
  ["right", 0.29, 104],
];
const tabletKeys: Key[] = [
  ["right", 0.05, 62],
  ["right", 0.115, 62],
];
const keysOf = ({ tablet, cutout }: Phone) =>
  tablet ? tabletKeys : cutout === "punch" ? pixelKeys : iPhoneKeys;

/** The button that locks: the upper one on the right side. */
export function lockKey(phone: Phone) {
  const [, from, length] = keysOf(phone).find(([side]) => side === "right")!;
  return { from, length };
}

/** The metal and the black border. Drawn upright, then turned as the phone is. */
export function PhoneBody({ phone, focused }: { phone: Phone; focused: boolean }) {
  const id = useId();
  const { upright, rim, bezel, turns } = phone;
  const seen = bodySize(phone);
  const { width, height } = bodySize({ ...phone, turns: 0 });
  const corners = bodyCorners(phone, upright);
  const path = (inset: number) =>
    outline(
      inset,
      inset,
      width - inset * 2,
      height - inset * 2,
      corners.map(({ size, n }) => ({ size: size - inset, n }))
    );
  const turn = [
    undefined,
    `translate(${height} 0) rotate(90)`,
    `translate(${width} ${height}) rotate(180)`,
    `translate(0 ${width}) rotate(-90)`,
  ][turns];
  return (
    <svg
      aria-hidden
      viewBox={`0 0 ${seen.width} ${seen.height}`}
      className="pointer-events-none absolute inset-0 size-full overflow-visible"
    >
      <defs>
        <linearGradient id={id}>
          <stop offset="0" className="[stop-color:var(--phone-metal)]" />
          <stop offset=".012" className="[stop-color:var(--phone-metal-lit)]" />
          <stop offset=".03" className="[stop-color:var(--phone-metal-dim)]" />
          <stop offset=".97" className="[stop-color:var(--phone-metal-dim)]" />
          <stop offset=".988" className="[stop-color:var(--phone-metal-lit)]" />
          <stop offset="1" className="[stop-color:var(--phone-metal)]" />
        </linearGradient>
      </defs>
      <g transform={turn}>
        {keysOf(phone).map(([side, from, length]) => (
          <rect
            key={side + from}
            x={side === "left" ? -3 : width - 2}
            y={height * from}
            width="5"
            height={length}
            rx="2"
            fill="var(--phone-metal-dim)"
          />
        ))}
        <path d={path(0)} fill={`url(#${id})`} />
        <path d={path(rim)} fill="var(--phone-black)" />
        {bezel.end > bezel.side && (
          <circle
            cx={width / 2}
            cy={height - rim - bezel.end / 2}
            r="29"
            fill="none"
            stroke="var(--phone-metal-dim)"
            strokeWidth="2.5"
          />
        )}
        {focused && (
          <path
            d={path(-5)}
            fill="none"
            stroke="var(--ring)"
            strokeWidth="2"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </g>
    </svg>
  );
}
