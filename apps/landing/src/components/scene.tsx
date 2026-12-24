import { useMemo, type CSSProperties } from "react";
import { MOVE, Playing, appears, useArrived, useMedia, useMoves, type Track } from "./motion";
import { Working } from "./working";
import largeBase from "@/images/scene/large-base.webp";
import largeSide1 from "@/images/scene/large-side-1.webp";
import largeSide2 from "@/images/scene/large-side-2.webp";
import largeSide3 from "@/images/scene/large-side-3.webp";
import largeHead from "@/images/scene/large-head.webp";
import largeTime from "@/images/scene/large-time.webp";
import largeOpen from "@/images/scene/large-open.webp";
import largeAnswered from "@/images/scene/large-answered.webp";
import largePosts from "@/images/scene/large-posts.webp";
import smallBase from "@/images/scene/small-base.webp";
import smallSide1 from "@/images/scene/small-side-1.webp";
import smallSide2 from "@/images/scene/small-side-2.webp";
import smallSide3 from "@/images/scene/small-side-3.webp";
import smallHead from "@/images/scene/small-head.webp";
import smallTime from "@/images/scene/small-time.webp";
import smallOpen from "@/images/scene/small-open.webp";
import smallAnswered from "@/images/scene/small-answered.webp";
import smallPosts from "@/images/scene/small-posts.webp";
import phoneBefore from "@/images/scene/phone-before.webp";
import phoneAfter from "@/images/scene/phone-after.webp";
import phonePosts from "@/images/scene/phone-posts.webp";

/*
 * Twelve seconds of the app, in captures of it: the question is answered, then two agents finish and
 * the coordinator posts their reports. Everything is placed in the app's own pixels; the captures
 * are twice that size. The numbers were measured on these captures: replace one, and measure its
 * numbers again. The sidebar's times have a column for each second, with the rows as they stand
 * then: move one of these moments, and capture the times again.
 */
const LENGTH = 12;
const ANSWERED = 2;
const REPORTS = [5, 8];
const SIDE = 344;
const QUESTION_HEIGHT = 500;
const POSTS_HEIGHT = 525.43;
const POST_HEIGHT = 95.5;
const TIME = { left: 262, top: 190, width: 78 };

/** The posts clear before the still returns, so two moments never show through each other. */
const startsOver = (posts: string, length: number): Track[] => [
  [
    posts,
    [
      [0, { opacity: 1 }],
      [length - 0.8, { opacity: 1 }],
      [length - 0.5, { opacity: 0 }],
      [length, { opacity: 0 }],
    ],
  ],
  [
    ".at-work",
    [
      [0, { opacity: 1 }],
      [length - 0.45, { opacity: 1 }],
      [length, { opacity: 0 }],
    ],
  ],
];

const LARGE = {
  size: [1440, 728],
  sides: [largeSide1, largeSide2, largeSide3],
  head: largeHead,
  time: largeTime,
  open: largeOpen,
  answered: largeAnswered,
  posts: largePosts,
  pane: { left: 452, top: 53, width: 880, height: 562 },
  /** Where the posts under the question start, before anything new arrives. */
  rest: 227.56,
  timeHeight: 480,
  /** How far the channel scrolls back to show the question, where it is out of sight. */
  back: 0,
  /** The tops of the working rows in the sidebar: at first, then after each change to it. */
  dots: [
    [210.94, 242.94, 418.94, 450.94, 562.94, 594.94],
    [242.94, 274.94, 418.94, 450.94, 562.94, 594.94],
    [274.94, 418.94, 450.94, 562.94, 594.94],
    [274.94, 418.94, 450.94, 594.94],
  ],
} as const;
const SMALL = {
  size: [1180, 522],
  sides: [smallSide1, smallSide2, smallSide3],
  head: smallHead,
  time: smallTime,
  open: smallOpen,
  answered: smallAnswered,
  posts: smallPosts,
  pane: { left: 345, top: 53, width: 834, height: 356 },
  rest: 21.56,
  timeHeight: 290,
  back: 262,
  dots: [
    [210.94, 242.94, 418.94, 450.94],
    [242.94, 274.94, 418.94, 450.94],
    [274.94, 418.94, 450.94],
    [274.94, 418.94, 450.94],
  ],
} as const;
type Window = typeof LARGE | typeof SMALL;

/* The same rule sizes the window: `.product` in styles.css. */
const COMPACT = "(height < 850px) or (width < 64rem)";

/** The one still each page opens on, for its head to ask for before the page is laid out. */
export const FIRST_STILLS = [
  { href: largeBase, media: `(width >= 40rem) and (not (${COMPACT}))` },
  { href: smallBase, media: `(width >= 40rem) and (${COMPACT})` },
  { href: phoneBefore, media: "(width < 40rem)" },
];

/** The whole app, at work. A short or narrow page gets the app in a smaller window. */
export function AppWindow({ alt, className }: { alt: string; className: string }) {
  const compact = useMedia(COMPACT);
  const moves = useMoves("width >= 40rem");
  const [arrived, still] = useArrived();
  const view = compact ? SMALL : LARGE;
  return (
    <div className={`product relative overflow-hidden ${className}`}>
      {/* Lazy, so a page never fetches the capture it hides: this one on a phone, the phone's elsewhere. */}
      <picture>
        <source media={COMPACT} srcSet={smallBase} width={2360} height={1044} />
        <img
          ref={still}
          src={largeBase}
          alt={alt}
          width={2880}
          height={1456}
          loading="lazy"
          className="h-auto w-full"
        />
      </picture>
      {arrived && moves && <AtWork key={compact ? "small" : "large"} view={view} />}
    </div>
  );
}

function AtWork({ view }: { view: Window }) {
  const [W] = view.size;
  const u = (n: number) => `${(n / W) * 100}cqw`;
  const box = (b: Partial<Record<"left" | "top" | "width" | "height", number>>): CSSProperties =>
    Object.fromEntries(Object.entries(b).map(([side, n]) => [side, u(n)]));

  const tracks = useMemo<Track[]>(() => {
    const to = (n: number) => ({ transform: `translateY(${(n / W) * 100}cqw)`, easing: MOVE });
    const channel: Track = [
      ".channel",
      [
        [0, to(0)],
        ...(view.back
          ? ([
              [0.3, to(0)],
              [0.9, to(view.back)],
              [REPORTS[0] - 0.5, to(view.back)],
              [REPORTS[0] + 0.1, to(0)],
            ] as const)
          : []),
        [REPORTS[0] + (view.back ? 0.2 : 0), to(0)],
        [REPORTS[0] + (view.back ? 0.7 : 0.5), to(-POST_HEIGHT)],
        [REPORTS[1], to(-POST_HEIGHT)],
        [REPORTS[1] + 0.5, to(-2 * POST_HEIGHT)],
      ],
    ];
    return [
      channel,
      [
        ".pick",
        [
          [1, { opacity: 0 }],
          [1.15, { opacity: 1 }],
          [ANSWERED, { opacity: 1 }],
          [ANSWERED + 0.15, { opacity: 0 }],
        ],
      ],
      appears(".answered", ANSWERED),
      appears(".side-1", ANSWERED),
      appears(".side-2", REPORTS[0]),
      appears(".side-3", REPORTS[1]),
      [
        ".pushing",
        [
          [REPORTS[1], { opacity: 1 }],
          [REPORTS[1] + 0.2, { opacity: 0 }],
        ],
      ],
      [
        ".seconds",
        [
          [0, { transform: "translateX(0)", easing: `steps(${LENGTH})` }],
          [LENGTH, { transform: "translateX(-100%)" }],
        ],
      ],
      ...startsOver(".channel-in", LENGTH),
    ];
  }, [view, W]);

  /** A working mark over the still one in the capture under it. */
  const mark = (left: number, top: number, size: number, on: string) => (
    <span
      key={top}
      className="absolute"
      style={{ ...box({ left, top, width: size, height: size }), background: on }}
    >
      <Working size={size} />
    </span>
  );
  const side = (n: 0 | 1 | 2 | 3, capture?: string) => (
    <div className={`side-${n} absolute inset-0`} style={{ opacity: n ? 0 : 1 }}>
      {capture && <Layer src={capture} style={box({ width: SIDE })} />}
      {view.dots[n].map((top) => mark(18, top, 14, "var(--ink)"))}
    </div>
  );
  const { left, top, width, height } = view.pane;
  return (
    <Playing tracks={tracks} length={LENGTH}>
      <div className="at-work absolute inset-0" style={{ opacity: 0 }}>
        <div
          className="absolute overflow-hidden bg-(--panel)"
          style={box({ left, top, width, height })}
        >
          <div className="channel-in absolute inset-0">
            <div className="channel absolute inset-0">
              <Layer
                src={view.open}
                style={box({ top: view.rest - QUESTION_HEIGHT, width, height: QUESTION_HEIGHT })}
              />
              <span
                className="pick absolute rounded-[0.55cqw] bg-white/[0.07]"
                style={{
                  ...box({ left: 60, top: view.rest - 82.5, width: 511, height: 34 }),
                  opacity: 0,
                }}
              />
              {mark(151, view.rest - 211.5, 12, "var(--panel)")}
              <div className="answered absolute inset-0" style={{ opacity: 0 }}>
                <Layer
                  src={view.answered}
                  style={box({ top: view.rest - QUESTION_HEIGHT, width, height: QUESTION_HEIGHT })}
                />
                {mark(151, view.rest - 169.94, 12, "var(--panel)")}
              </div>
              <Layer
                src={view.posts}
                style={box({ top: view.rest, width, height: POSTS_HEIGHT })}
              />
              {mark(151, view.rest + 16, 12, "var(--panel)")}
              <div className="pushing absolute inset-0">
                {mark(150, view.rest + 110, 15, "var(--panel)")}
              </div>
            </div>
          </div>
          {/* Opaque, so the still under the scene never shows through the shaded edge. */}
          <div
            className="absolute inset-x-0 top-0 bg-linear-to-b from-(--panel) to-(--panel)/0"
            style={box({ height: 44 })}
          />
        </div>
        <div className="side-1 absolute inset-0" style={{ opacity: 0 }}>
          <Layer src={view.head} style={box({ left: SIDE + 8, top: 9, width: W - SIDE - 16 })} />
        </div>
        {side(0)}
        {side(1, view.sides[0])}
        {side(2, view.sides[1])}
        {side(3, view.sides[2])}
        <div className="absolute overflow-hidden" style={box({ ...TIME, height: view.timeHeight })}>
          <Layer
            src={view.time}
            className="seconds"
            style={{ height: "100%", width: `${LENGTH * 100}%` }}
          />
        </div>
      </div>
    </Playing>
  );
}

/** One captured piece of the app, asked for before any image further down the page. */
function Layer({
  src,
  style,
  className = "",
}: {
  src: string;
  style?: CSSProperties;
  className?: string;
}) {
  return (
    <img
      src={src}
      alt=""
      decoding="async"
      fetchPriority="high"
      className={`absolute max-w-none ${className}`}
      style={style}
    />
  );
}

const REPORT_AT = 1;
const PHONE_LENGTH = 7;
const NEW_POST = (343 / 2233) * -100;
const PHONE: Track[] = [
  [
    ".posts",
    [
      [REPORT_AT, { transform: "translateY(0)", easing: "cubic-bezier(0.32, 0.72, 0, 1)" }],
      [REPORT_AT + 0.55, { transform: `translateY(${NEW_POST}%)` }],
    ],
  ],
  appears(".after", REPORT_AT, 0.55),
  ...startsOver(".posts-in", PHONE_LENGTH),
];

/** The channel in the iPhone app, as a report arrives. */
export function PhoneChannel({ alt, className }: { alt: string; className: string }) {
  const moves = useMoves("width < 40rem");
  const [arrived, still] = useArrived();
  return (
    <div className={`phone relative overflow-hidden ${className}`}>
      <img
        ref={still}
        src={phoneBefore}
        alt={alt}
        width={1206}
        height={2622}
        loading="lazy"
        className="h-auto w-full"
      />
      {arrived && moves && (
        <Playing tracks={PHONE} length={PHONE_LENGTH}>
          <div className="at-work absolute inset-0" style={{ opacity: 0 }}>
            <Layer src={phoneBefore} style={{ width: "100%" }} />
            <Layer src={phoneAfter} className="after" style={{ width: "100%", opacity: 0 }} />
            <div
              className="absolute inset-x-0 overflow-hidden bg-(--phone)"
              style={{ top: "16.78%", height: "72.08%" }}
            >
              <div className="posts-in absolute inset-0">
                <Layer src={phonePosts} className="posts" style={{ width: "100%" }} />
              </div>
            </div>
          </div>
        </Playing>
      )}
    </div>
  );
}
