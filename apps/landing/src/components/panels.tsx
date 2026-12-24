import { useState, type ReactNode } from "react";
import { Capture } from "./parts";
import { Playing, useMoves, useSettled, type Track } from "./motion";
import wishlist from "@/images/app/chat-wishlist.webp";
import gift from "@/images/app/chat-gift.webp";
import search from "@/images/app/chat-search.webp";
import receipt from "@/images/app/chat-receipt.webp";
import signIn from "@/images/app/chat-sign-in.webp";
import stock from "@/images/app/chat-stock.webp";
import discount from "@/images/app/chat-discount.webp";
import pushes from "@/images/app/chat-pushes.webp";
import offline from "@/images/app/chat-offline.webp";
import dark from "@/images/app/chat-dark.webp";
import split from "@/images/app/split.webp";
import splitNarrow from "@/images/app/narrow/split.webp";
import merged from "@/images/app/merged.webp";
import mergedNarrow from "@/images/app/narrow/merged.webp";
import question from "@/images/app/question.webp";
import questionNarrow from "@/images/app/narrow/question.webp";
import questionTouch from "@/images/app/touch/question.webp";
import answer1 from "@/images/app/answer-1.webp";
import answer1Narrow from "@/images/app/narrow/answer-1.webp";
import answer1Touch from "@/images/app/touch/answer-1.webp";
import answer2 from "@/images/app/answer-2.webp";
import answer2Narrow from "@/images/app/narrow/answer-2.webp";
import answer2Touch from "@/images/app/touch/answer-2.webp";
import answer3 from "@/images/app/answer-3.webp";
import answer3Narrow from "@/images/app/narrow/answer-3.webp";
import answer3Touch from "@/images/app/touch/answer-3.webp";
import phoneChannel from "@/images/iphone/channel.webp";
import phoneQuestion from "@/images/iphone/question.webp";
import phoneDiff from "@/images/iphone/diff.webp";
import phonePull from "@/images/iphone/pull-request.webp";
import limitChat from "@/images/app/usage-limit.webp";
import limitChatNarrow from "@/images/app/narrow/usage-limit.webp";
import menu from "@/images/menu/window.webp";
import row1 from "@/images/menu/row-1.webp";
import row2 from "@/images/menu/row-2.webp";
import row3 from "@/images/menu/row-3.webp";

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
      className={`flex min-w-0 flex-col overflow-hidden rounded-3xl border border-(--line) bg-(--panel) ${className}`}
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

type Sized = readonly [src: string, width: number, height: number];

/** A captured piece of the channel, at its wide, its narrow and its touch width. */
function Responsive({
  wide,
  narrow,
  touch,
  alt,
  className = "",
}: {
  wide: Sized;
  narrow: Sized;
  touch?: Sized;
  alt: string;
  className?: string;
}) {
  return (
    <picture className="contents">
      {touch && (
        <source media="(width < 30rem)" srcSet={touch[0]} width={touch[1]} height={touch[2]} />
      )}
      <source media="(width < 40rem)" srcSet={narrow[0]} width={narrow[1]} height={narrow[2]} />
      <img
        src={wide[0]}
        alt={alt}
        width={wide[1]}
        height={wide[2]}
        loading="lazy"
        className={`w-full ${className}`}
      />
    </picture>
  );
}

/** What the coordinator posts about those ten chats. */
export function ChannelPosts() {
  return (
    <>
      <Responsive
        wide={[split, 2400, 559]}
        narrow={[splitNarrow, 1416, 540]}
        alt="The coordinator splits the work into ten workspaces"
      />
      <Responsive
        wide={[merged, 2400, 704]}
        narrow={[mergedNarrow, 1416, 584]}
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
          wide={[question, 2400, 1104]}
          narrow={[questionNarrow, 1416, 916]}
          touch={[questionTouch, 1304, 1176]}
          alt=""
          className="ask"
        />
        {ANSWERS.map(({ label, wide, narrow, touch }) => (
          <label key={label}>
            <input type="radio" name="expire" value={label} />
            <span className="sr-only">{label}</span>
            <Responsive
              wide={[wide, 2400, 901]}
              narrow={[narrow, 1416, 748]}
              touch={[touch, 1304, 892]}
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
  const settled = useSettled();
  return (
    <form className="phone-tabs">
      <div className="strip">
        {TABS.map(([label, src, alt]) => (
          <Capture
            key={label}
            src={src}
            alt={alt}
            size={[1206, 2622]}
            className="phone"
            // The ones off to the side count as out of sight, and would slide in empty.
            loading={settled ? "eager" : "lazy"}
          />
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
        wide={[limitChat, 1980, 486]}
        narrow={[limitChatNarrow, 1170, 546]}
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
        <button type="button" className="press" onClick={() => setContinues(!continues)}>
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
                loading="lazy"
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
