/**
 * One workspace, whole: the chat beside its changes, its terminal, its browser and its device. The
 * stylesheet alone reads which view is chosen, and with the browser the shop is built and tried over
 * its still.
 */
import type { ReactNode } from "react";
import { Capture, Tabs } from "./parts";
import { Playing, appears, useMoves, type Track } from "./motion";
import { Working } from "./working";
import clock from "@/images/workspace/clock.webp";
import largeChanges from "@/images/workspace/large/changes.webp";
import largeTerminal from "@/images/workspace/large/terminal.webp";
import largeDevice from "@/images/workspace/large/device.webp";
import large1 from "@/images/workspace/large/browser-1.webp";
import large2 from "@/images/workspace/large/browser-2.webp";
import large3 from "@/images/workspace/large/browser-3.webp";
import large4 from "@/images/workspace/large/browser-4.webp";
import smallChanges from "@/images/workspace/small/changes.webp";
import smallTerminal from "@/images/workspace/small/terminal.webp";
import smallDevice from "@/images/workspace/small/device.webp";
import small1 from "@/images/workspace/small/browser-1.webp";
import small2 from "@/images/workspace/small/browser-2.webp";
import small3 from "@/images/workspace/small/browser-3.webp";
import small4 from "@/images/workspace/small/browser-4.webp";
import narrowChanges from "@/images/workspace/narrow/changes.webp";
import narrowTerminal from "@/images/workspace/narrow/terminal.webp";
import narrowDevice from "@/images/workspace/narrow/device.webp";
import narrow1 from "@/images/workspace/narrow/browser-1.webp";
import narrow2 from "@/images/workspace/narrow/browser-2.webp";
import narrow3 from "@/images/workspace/narrow/browser-3.webp";
import narrow4 from "@/images/workspace/narrow/browser-4.webp";
import chat1 from "@/images/workspace/narrow/chat-1.webp";
import chat2 from "@/images/workspace/narrow/chat-2.webp";

const VIEWS = ["Changes", "Terminal", "Browser", "Device"] as const;
type View = (typeof VIEWS)[number];
const SHOWS: Record<View, string> = {
  Changes: "the four files it changed, with the diff of ProductCard.tsx open",
  Terminal: "the terminal, where four tests pass and the shop’s dev server runs",
  Browser: "the shop it built, running: four pots, two of them saved to the wishlist",
  Device: "an iPhone simulator with the shop open in Safari, and the same two pots saved",
};

type Size = readonly [width: number, height: number];

/* The working line's place was measured on these captures: replace one, and measure it again. */
const LARGE = {
  media: "width >= 64rem",
  size: [2560, 1360],
  stills: {
    Changes: largeChanges,
    Terminal: largeTerminal,
    Browser: large4,
    Device: largeDevice,
  },
  shots: [large1, large2, large3, large4],
  line: { scale: 2, at: [66, 690] },
} as const;
const SMALL = {
  media: "40rem <= width < 64rem",
  size: [2090, 1625],
  stills: {
    Changes: smallChanges,
    Terminal: smallTerminal,
    Browser: small4,
    Device: smallDevice,
  },
  shots: [small1, small2, small3, small4],
  line: { scale: 2.5, at: [82.5, 862.5] },
} as const;

/* Asked, built, tried: the still is the last moment, and the scene starts and ends on it. */
const TICKS = 33;
const BUILDING: Track[] = [
  [
    ".ticks",
    [
      [1, { transform: "translateY(0)", easing: `steps(${TICKS - 1})` }],
      [4.2, { transform: `translateY(${(1 / TICKS - 1) * 100}%)` }],
    ],
  ],
  [
    ".first",
    [
      [1, { opacity: 0 }],
      [1.3, { opacity: 1 }],
    ],
  ],
  appears(".built", 4.2, 0.25),
  appears(".saved", 6, 0.12),
  appears(".both", 7, 0.12),
];
const BUILDING_LENGTH = 11;

/** The chat's working line, running: placed in the capture's own pixels over the still one. */
function Clock({
  size: [W, H],
  scale,
  at: [x, y],
}: {
  size: Size;
  scale: number;
  at: readonly [number, number];
}) {
  const box = (left: number, width: number) => ({
    left: `${((x + left * scale) / W) * 100}%`,
    top: `${(y / H) * 100}%`,
    width: `${((width * scale) / W) * 100}%`,
    height: `${((20 * scale) / H) * 100}%`,
  });
  return (
    <div className="first absolute inset-0" style={{ opacity: 0 }}>
      <span className="absolute bg-(--panel)" style={box(0, 82)} />
      <div className="absolute" style={box(0, 20)}>
        <Working mark="tool" size={20} />
      </div>
      <div className="absolute overflow-hidden" style={box(32, 50)}>
        <img loading="lazy" src={clock} alt="" className="ticks w-full" />
      </div>
    </div>
  );
}

/** Captures that take over from one another, each when its class appears. */
function Built({ shots }: { shots: readonly (readonly [moment: string, src: string])[] }) {
  return shots.map(([moment, src]) => (
    <img
      key={src}
      loading="lazy"
      src={src}
      alt=""
      className={`${moment} absolute inset-0 h-full w-full`}
      style={{ opacity: 0 }}
    />
  ));
}

/** The stills, all in one place. */
function Stills({
  stills,
  size,
  beside,
}: {
  stills: Record<View, string>;
  size: Size;
  beside: string;
}) {
  return (
    <div className="views">
      {VIEWS.map((view) => (
        <Capture
          key={view}
          src={stills[view]}
          alt={`${beside} ${SHOWS[view]}`}
          size={size}
          className="w-full"
        />
      ))}
    </div>
  );
}

/** The app's window at one width. */
function Window({
  of: { media, size, stills, shots, line },
  className,
}: {
  of: typeof LARGE | typeof SMALL;
  className: string;
}) {
  const moves = useMoves(media);
  return (
    <div
      className={`relative mx-8 mb-8 overflow-hidden rounded-2xl border border-(--line) ${className}`}
    >
      <Stills
        stills={stills}
        size={size}
        beside="The “Add a wishlist” workspace: its chat, and beside it"
      />
      {moves && (
        <Playing tracks={BUILDING} length={BUILDING_LENGTH}>
          <Built shots={[["first", shots[0]]]} />
          <Clock size={size} {...line} />
          <Built
            shots={[
              ["built", shots[1]],
              ["saved", shots[2]],
              ["both", shots[3]],
            ]}
          />
        </Playing>
      )}
    </div>
  );
}

/** The chat, and under it the chosen view: the window's two halves on a phone. */
function Halves() {
  const moves = useMoves("width < 40rem");
  return (
    <div className="relative mx-3 mb-3 sm:hidden">
      <Capture
        src={chat2}
        alt="A chat: “Let people save products to a wishlist.” The agent answers that it works and the pull request is open, and a button merges it."
        size={[1170, 1152]}
        className="w-full"
      />
      <div className="overflow-hidden rounded-2xl border border-(--line)">
        <Stills
          stills={{
            Changes: narrowChanges,
            Terminal: narrowTerminal,
            Browser: narrow4,
            Device: narrowDevice,
          }}
          size={[1012, 1434]}
          beside="Under the chat,"
        />
      </div>
      {moves && (
        <Playing tracks={BUILDING} length={BUILDING_LENGTH}>
          <img loading="lazy" src={chat1} alt="" className="first absolute top-0 left-0 w-full" />
          <div className="absolute inset-x-0 top-0 aspect-[1170/1152]">
            <Clock size={[1170, 1152]} scale={3} at={[60, 950]} />
          </div>
          <img loading="lazy" src={chat2} alt="" className="built absolute top-0 left-0 w-full" />
          <div className="absolute inset-x-0 bottom-0 aspect-[1012/1434] overflow-hidden rounded-2xl border border-(--line)">
            <Built
              shots={[
                ["first", narrow1],
                ["built", narrow2],
                ["saved", narrow3],
                ["both", narrow4],
              ]}
            />
          </div>
        </Playing>
      )}
    </div>
  );
}

/** The workspace under its headline. The names of its views sit over the half they change. */
export function Workspace({ title, text }: { title: ReactNode; text: string }) {
  return (
    <form className="workspace">
      <div className="grid gap-4 p-5 sm:p-8 lg:grid-cols-[1fr_440px] lg:items-end">
        <h2 className="type-display text-white">{title}</h2>
        <div className="flex flex-col gap-5">
          <p className="type-body max-w-[52ch] text-(--secondary-text)">{text}</p>
          <Tabs legend="Views of the workspace" labels={VIEWS} chosen="Browser" />
        </div>
      </div>
      <Window of={LARGE} className="hidden lg:block" />
      <Window of={SMALL} className="hidden sm:max-lg:block" />
      <Halves />
    </form>
  );
}
