import { useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Capture } from "./parts";
import { Working, appears, useMoves, type Track } from "./motion";
import { Playing } from "./scene";
import wishlist from "@/images/app/chat-wishlist.webp";
import gift from "@/images/app/chat-gift.webp";
import search from "@/images/app/chat-search.webp";
import receipt from "@/images/app/chat-receipt.webp";
import signIn from "@/images/app/chat-limit.webp";
import stock from "@/images/app/chat-stock.webp";
import discount from "@/images/app/chat-discount.webp";
import pushes from "@/images/app/chat-pushes-running.webp";
import offline from "@/images/app/chat-offline.webp";
import dark from "@/images/app/chat-dark.webp";
import split from "@/images/app/split.webp";
import splitNarrow from "@/images/app/narrow/split.webp";
import merged from "@/images/app/merged.webp";
import mergedNarrow from "@/images/app/narrow/merged.webp";
import question from "@/images/app/question.webp";
import questionNarrow from "@/images/app/narrow/question.webp";
import questionTouch from "@/images/question-touch.webp";
import answer1 from "@/images/app/answer-1.webp";
import answer1Narrow from "@/images/app/narrow/answer-1.webp";
import answer1Touch from "@/images/answer-1-touch.webp";
import answer2 from "@/images/app/answer-2.webp";
import answer2Narrow from "@/images/app/narrow/answer-2.webp";
import answer2Touch from "@/images/answer-2-touch.webp";
import answer3 from "@/images/app/answer-3.webp";
import answer3Narrow from "@/images/app/narrow/answer-3.webp";
import answer3Touch from "@/images/answer-3-touch.webp";
import phoneChannel from "@/images/iphone/channel.webp";
import phoneQuestion from "@/images/iphone/question.webp";
import phoneDiff from "@/images/iphone/diff.webp";
import phonePull from "@/images/iphone/pull-request.webp";
import limitChat from "@/images/limit/chat.webp";
import limitChatNarrow from "@/images/limit/chat-narrow.webp";
import menu from "@/images/menu/window.webp";
import row1 from "@/images/menu/row-1.webp";
import row2 from "@/images/menu/row-2.webp";
import row3 from "@/images/menu/row-3.webp";
import window1 from "@/images/shop/window-1.webp";
import window2 from "@/images/shop/window-2.webp";
import window3 from "@/images/shop/window-3.webp";
import window4 from "@/images/shop/window-4.webp";
import app1 from "@/images/shop/app-1.webp";
import app2 from "@/images/shop/app-2.webp";
import app3 from "@/images/shop/app-3.webp";
import app4 from "@/images/shop/app-4.webp";
import clock from "@/images/shop/clock.webp";
import chat1 from "@/images/shop/chat-1.webp";
import chat2 from "@/images/shop/chat-2.webp";

/** A panel of the bento: what it does for you, then how, in one breath. */
export function Panel({
  title,
  text,
  className,
  children,
}: {
  title: string;
  text: string;
  className: string;
  children: ReactNode;
}) {
  return (
    <article
      className={cn(
        "flex min-w-0 flex-col overflow-hidden rounded-3xl border border-(--line) bg-[#141414]",
        className
      )}
    >
      <h3 className="type-heading p-5 pb-2 text-(--tertiary) sm:p-8 sm:pb-2">
        <span className="text-white">{title}</span> {text}
      </h3>
      {children}
    </article>
  );
}

const CHATS = [
  [discount, "Fix discount rounding"],
  [search, "Speed up product search"],
  [wishlist, "Add a wishlist"],
  [gift, "Gift cards"],
  [stock, "Nightly stock sync"],
  [pushes, "Order updates by push"],
  [receipt, "Email receipts"],
  [dark, "Dark mode"],
  [signIn, "Rate-limit sign-in"],
  [offline, "Offline product pages"],
];

/** Ten chats at work, wider than the panel that holds them. */
export function ChatWall() {
  return (
    <div className="wall" aria-label="Ten agents at work" role="group">
      {CHATS.map(([src, title]) => (
        <div key={title}>
          <Capture src={src} alt={`An agent’s chat: ${title}`} size={[840, 840]} />
        </div>
      ))}
    </div>
  );
}

type Sized = readonly [src: string, height: number];

/** A captured piece of the channel, at its wide, its narrow and its touch width. */
function Responsive({
  wide,
  narrow,
  touch,
  alt,
  className,
}: {
  wide: Sized;
  narrow: Sized;
  touch?: Sized;
  alt: string;
  className?: string;
}) {
  return (
    <picture className="contents">
      {touch && <source media="(width < 30rem)" srcSet={touch[0]} width={1304} height={touch[1]} />}
      <source media="(width < 40rem)" srcSet={narrow[0]} width={1416} height={narrow[1]} />
      <img
        src={wide[0]}
        alt={alt}
        width={2400}
        height={wide[1]}
        loading="lazy"
        className={cn("h-auto w-full", className)}
      />
    </picture>
  );
}

/** What the coordinator posts about those ten chats. */
export function ChannelPosts() {
  return (
    <>
      <Responsive
        wide={[split, 559]}
        narrow={[splitNarrow, 540]}
        alt="The coordinator splits the work into ten workspaces"
      />
      <Responsive
        wide={[merged, 704]}
        narrow={[mergedNarrow, 584]}
        alt="The coordinator reports that email receipts are merged"
      />
    </>
  );
}

const ANSWERS = [
  { label: "Never", wide: answer1, narrow: answer1Narrow, touch: answer1Touch },
  { label: "After one year", wide: answer2, narrow: answer2Narrow, touch: answer2Touch },
  { label: "After two years", wide: answer3, narrow: answer3Narrow, touch: answer3Touch },
];

/** The question as the app shows it. Tap an answer and it becomes the app's answered state. */
export function Question() {
  return (
    <form className="question">
      <fieldset>
        <legend className="sr-only">Should gift cards expire?</legend>
        <Responsive
          wide={[question, 1104]}
          narrow={[questionNarrow, 916]}
          touch={[questionTouch, 1176]}
          alt=""
          className="ask"
        />
        {ANSWERS.map(({ label, wide, narrow, touch }, i) => (
          <label key={label} style={{ top: `${28.8 + i * 17.5}%` }}>
            <input type="radio" name="expire" value={label} />
            <span className="sr-only">{label}</span>
            <Responsive
              wide={[wide, 901]}
              narrow={[narrow, 748]}
              touch={[touch, 892]}
              alt={`You answered ${label}`}
              className="answer"
            />
          </label>
        ))}
      </fieldset>
      <button
        type="reset"
        className="again type-label text-(--secondary-text) underline-offset-4 hover:underline"
      >
        Ask me again
      </button>
    </form>
  );
}

const TABS = [
  [
    "Question",
    phoneQuestion,
    "An agent in the iPhone app asks whether gift cards should expire, with three answers to tap",
  ],
  [
    "Channel",
    phoneChannel,
    "The autumn-launch channel in the iPhone app, with the coordinator’s reports",
  ],
  ["Changes", phoneDiff, "The changes to one file in the iPhone app"],
  [
    "Pull request",
    phonePull,
    "A pull request in the iPhone app, ready and with its checks passing",
  ],
] as const;

/** The iPhone app a screen at a time: the chosen one in the middle, the next at its side. */
export function PhoneTabs() {
  return (
    <form className="phone-tabs">
      <div className="strip">
        {TABS.map(([label, src, alt]) => (
          <Capture key={label} src={src} alt={alt} size={[1206, 2622]} className="phone" />
        ))}
      </div>
      <fieldset className="mx-auto mt-6 mb-6 flex w-fit rounded-full border border-(--line) p-1 sm:mb-8">
        <legend className="sr-only">Screens of the Deus iPhone app</legend>
        {TABS.map(([label]) => (
          <label key={label} className="type-label font-medium text-(--secondary-text)">
            <input type="radio" name="screen" value={label} defaultChecked={label === "Changes"} />
            {label}
          </label>
        ))}
      </fieldset>
    </form>
  );
}

/** A chat that hit its limit. The words and the two buttons are the app's. */
export function UsageLimit() {
  const [continues, setContinues] = useState(false);
  return (
    <div className="my-auto px-3 pt-5 pb-3 sm:px-6 sm:pt-4 sm:pb-6">
      <Responsive
        wide={[limitChat, 486]}
        narrow={[limitChatNarrow, 546]}
        alt="An agent’s chat: “Tell customers when their order ships.”"
      />
      <div className="limit" data-continues={continues || undefined}>
        <span className="mark" aria-hidden>
          <svg viewBox="0 0 16 16" className="stop">
            <circle cx="8" cy="8" r="6.25" />
            <path d="M8 4.9v3.6M8 11v.01" />
          </svg>
          <svg viewBox="0 0 16 16" className="clock">
            <circle cx="8" cy="8" r="6.25" />
            <path d="M8 4.75V8l2.25 1.5" />
          </svg>
        </span>
        <div aria-live="polite" className="min-w-0">
          <p className="title">{continues ? "Continues at 3:01" : "Usage limit reached"}</p>
          <p className="type-label text-(--secondary-text)">
            {continues ? "While Deus stays open." : "Resets at 3:00."}
          </p>
        </div>
        <button type="button" onClick={() => setContinues(!continues)}>
          {continues ? "Cancel" : "Continue at 3:01"}
        </button>
      </div>
    </div>
  );
}

const ROWS = [row1, row2, row3];
const WALK: Track[] = ROWS.map((_, i) => [
  `.row-${i + 1}`,
  [
    [0.8 + i * 1.1, { opacity: 0 }],
    [0.9 + i * 1.1, { opacity: 1 }],
    // The next row takes over; the last one hands back to this computer.
    [1.9 + i * 1.1, { opacity: 1 }],
    [2 + i * 1.1, { opacity: 0 }],
  ],
]);

/** The computer menu, open over the sidebar it changes. */
export function Computers() {
  const moves = useMoves();
  return (
    <div className="relative mt-4 ml-5 min-h-[400px] flex-1 overflow-hidden rounded-tl-2xl border-t border-l border-(--line) sm:mt-6 sm:ml-8">
      <div className="absolute top-0 left-0 w-[760px] sm:w-[800px]">
        <Capture
          src={menu}
          alt="The Deus computer menu: Studio Mac, Linux workstation, MacBook Pro and a cloud organization"
          size={[2400, 1920]}
          className="w-full"
        />
      </div>
      {moves && (
        <Playing tracks={WALK} length={5} once>
          {/* The window's own box again: it is wider than the panel, so it cannot be the scene's. */}
          <div className="absolute top-0 left-0 aspect-[5/4] w-[760px] sm:w-[800px]">
            {ROWS.map((src, i) => (
              <img
                key={src}
                src={src}
                alt=""
                className={`row-${i + 1} absolute top-[7.1875%] left-[0.75%] w-[32%] max-w-none`}
                style={{ opacity: 0 }}
              />
            ))}
          </div>
        </Playing>
      )}
    </div>
  );
}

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
  size: [number, number];
  scale: number;
  at: [number, number];
}) {
  const box = (left: number, width: number) => ({
    left: `${((x + left * scale) / W) * 100}%`,
    top: `${(y / H) * 100}%`,
    width: `${((width * scale) / W) * 100}%`,
    height: `${((20 * scale) / H) * 100}%`,
  });
  return (
    <div className="first absolute inset-0" style={{ opacity: 0 }}>
      <span className="absolute bg-[#141414]" style={box(0, 82)} />
      <div className="absolute" style={box(0, 20)}>
        <Working mark="tool" size={20} style={{ width: "100%", height: "100%" }} />
      </div>
      <div className="absolute overflow-hidden" style={box(32, 50)}>
        <img src={clock} alt="" className="ticks w-full" />
      </div>
    </div>
  );
}

function Built({ shots, from = 0 }: { shots: readonly string[]; from?: number }) {
  return shots.map((src, i) => (
    <img
      key={src}
      src={src}
      alt=""
      className={cn(
        "absolute inset-0 h-full w-full",
        ["first", "built", "saved", "both"][from + i]
      )}
      style={{ opacity: 0 }}
    />
  ));
}

/** A chat and the app it is building, together: one window, or on a phone one above the other. */
export function Shop() {
  const wide = useMoves("width >= 40rem");
  const narrow = useMoves("width < 40rem");
  return (
    <>
      <div className="relative mx-8 mt-6 hidden overflow-hidden rounded-t-2xl border border-b-0 border-(--line) sm:block">
        <Capture
          src={window4}
          alt="A chat that asked for a wishlist, and beside it the shop with the wishlist built: two pots are saved"
          size={[2090, 1580]}
          className="w-full"
        />
        {wide && (
          <Playing tracks={BUILDING} length={BUILDING_LENGTH}>
            <Built shots={[window1]} />
            <Clock size={[2090, 1580]} scale={2.5} at={[82, 835]} />
            <Built from={1} shots={[window2, window3, window4]} />
          </Playing>
        )}
      </div>
      <div className="relative mx-3 my-3 sm:hidden">
        <Capture
          src={chat2}
          alt="A chat: “Let people save products to a wishlist.” The agent answers that the wishlist works."
          size={[1170, 666]}
          className="w-full"
        />
        <Capture
          src={app4}
          alt="The shop it built, running: four pots, two of them saved to the wishlist"
          size={[988, 1395]}
          className="mt-1 w-full rounded-2xl border border-(--line)"
        />
        {narrow && (
          <Playing tracks={BUILDING} length={BUILDING_LENGTH}>
            <img src={chat1} alt="" className="first asking absolute top-0 left-0 w-full" />
            <div className="absolute inset-x-0 top-0 aspect-[1170/666]">
              <Clock size={[1170, 666]} scale={3} at={[60, 579]} />
            </div>
            <img src={chat2} alt="" className="built absolute top-0 left-0 w-full" />
            <div className="absolute inset-x-0 bottom-0 aspect-[988/1395] overflow-hidden rounded-2xl border border-(--line)">
              <Built shots={[app1, app2, app3, app4]} />
            </div>
          </Playing>
        )}
      </div>
    </>
  );
}
