/** Deus speaks in one place: the black capsule at the top of the phone, where its camera is. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, m, useReducedMotion } from "framer-motion";
import { Check, Keyboard, MousePointer2 } from "lucide-react";
import { tempo } from "@/shared/lib/tempo";
import { cn } from "@/shared/lib/utils";
import { GlassButton } from "./DarkGlass";
import { cutoutBox, type Phone, type Size } from "./phoneShape";
import type { ChatAgent } from "./useDeviceUse";

const icons = {
  wait: (
    <span className="border-media-foreground/25 border-t-media-foreground/90 size-3 animate-spin rounded-full border-2" />
  ),
  point: <MousePointer2 className="text-primary" />,
  done: <Check className="text-success" strokeWidth={2.6} />,
  keys: <Keyboard className="opacity-70" />,
};

/** One thing, in its longest words first. The phone shows the longest that fit. */
export interface Say {
  icon: keyof typeof icons;
  words: string[];
}
export interface Holder {
  agent: ChatAgent;
  recordingSince: number | null;
}
/** Something to decide. It stays until the person does. */
export interface Card {
  title: string;
  text: string;
  actions: { label: string; run: () => void }[];
}

/** A red dot and the time since the recording began. */
function Recording({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <span className="flex items-center gap-1 text-(--phone-recording) tabular-nums">
      <span className="size-1.5 rounded-full bg-current" />
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
  );
}

function Decide({ card: { title, text, actions } }: { card: Card }) {
  return (
    <div role="group" aria-label={title} className="p-3.5">
      <p className="text-base font-semibold text-balance">{title}</p>
      <p className="text-media-foreground/60 mt-0.5 text-sm text-balance first-letter:uppercase">
        {text}
      </p>
      <div className="mt-3 flex gap-1.5">
        {actions.map(({ label, run }, i) => (
          <GlassButton key={label} quiet={i > 0} onClick={run} className="min-w-0 flex-1 px-2">
            <span className="truncate">{label}</span>
          </GlassButton>
        ))}
      </div>
    </div>
  );
}

/** It opens for news, then folds back to who has the phone. */
export function Capsule({
  phone,
  k,
  width,
  say,
  card,
  holder,
}: {
  phone: Phone;
  /** The size of a phone’s point on this screen. */
  k: number;
  /** Of the glass. */
  width: number;
  say: Say | null;
  card: Card | null;
  holder: Holder | null;
}) {
  const reduce = useReducedMotion();
  const body = useRef<HTMLDivElement | null>(null);
  // The old words leave after the new ones arrive, and must not clear the ref behind them.
  const hold = useCallback((el: HTMLDivElement | null) => {
    if (el) body.current = el;
  }, []);
  const [size, setSize] = useState<Size | null>(null);

  const upright = phone.turns === 0;
  const cutout = upright ? cutoutBox(phone) : null;
  const rest = cutout
    ? { width: cutout.width * k, height: cutout.height * k }
    : { width: 40, height: 22 };
  // Words fit between the clock and the battery, or cover both. Never half of one.
  const between = upright && !phone.tablet ? 150 * k : Infinity;
  // An Android clock stands closer to the edge than an iPhone’s, so covering it takes more.
  const margin = card ? 16 : phone.cutout === "punch" ? Math.max(16, 44 * k) : Math.max(24, 64 * k);
  const limit = width - margin;
  const small = width < 215;

  const { agent, recordingSince } = holder ?? {};
  const news = !agent
    ? ""
    : `${agent.name} is ${recordingSince ? "recording" : `using this ${phone.tablet ? "tablet" : "phone"}`}`;
  const [read, setRead] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setRead(news), news ? 2000 : 0);
    return () => clearTimeout(timer);
  }, [news]);
  const brief = !say && !card && !!news && read === news;

  const words = say
    ? say.words
    : recordingSince
      ? [news, "Recording"]
      : agent
        ? [news, `${agent.name} is using it`, "Using it"]
        : [];
  const text = brief
    ? agent!.name
    : (words.find((line) => line.length * (small ? 5.9 : 6.4) + 46 <= limit) ?? words.at(-1));
  const shows = say ? say.icon + text : card ? card.title : agent ? agent.name + text : null;

  useLayoutEffect(() => {
    const el = body.current;
    if (!el || !shows) return;
    const measure = () => setSize({ width: el.offsetWidth, height: el.offsetHeight });
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, [shows, limit]);

  const decide = !say && card;
  const box =
    !shows || !size
      ? rest
      : decide
        ? { width: limit, height: size.height }
        : {
            width: size.width > between && !brief ? limit : Math.max(size.width, rest.width),
            height: Math.max(size.height, rest.height),
          };
  const icon = say ? icons[say.icon] : agent?.Logo && <agent.Logo />;
  // On the smallest phone one thing says it: the logo, or the red dot with its time.
  const tight = brief && !!icon && between < 66;
  // A question waits for the picture it is about.
  const late = !decide || reduce ? 0 : tempo.slow.duration;
  return (
    <div
      className="dark pointer-events-none absolute inset-x-0 flex justify-center"
      style={{ top: cutout ? cutout.top * k : Math.max(8, 10 * k) }}
    >
      <span role="status" className="sr-only">
        {say ? say.words[0] : card ? card.title + " " + card.text : news}
      </span>
      <m.div
        // Turned, the camera is at another edge. The capsule does not travel there.
        key={String(upright)}
        data-capsule={shows ? (decide ? "card" : brief ? "brief" : "open") : "rest"}
        initial={false}
        animate={{
          ...box,
          borderRadius: decide ? 26 : box.height / 2,
          opacity: cutout || shows ? 1 : 0,
          y: decide ? 0 : cutout || shows || reduce ? (rest.height - box.height) / 2 : -10,
        }}
        transition={
          reduce ? { type: false } : { ...tempo.spring.slow, delay: late, opacity: tempo.fast }
        }
        className={cn(
          "bg-media-backdrop text-media-foreground relative overflow-hidden",
          shows && "shadow-lg",
          decide && "pointer-events-auto"
        )}
      >
        {phone.cutout === "island" && upright && (
          <span
            aria-hidden
            className={cn(
              "absolute rounded-full bg-(image:--phone-lens) transition-opacity",
              shows ? "opacity-0" : "opacity-90"
            )}
            style={{ width: 11 * k, height: 11 * k, right: 13 * k, top: 13 * k }}
          />
        )}
        <AnimatePresence initial={false}>
          {shows && (
            <m.div
              key={shows}
              aria-hidden={!decide}
              initial={reduce ? { opacity: 0 } : { opacity: 0, filter: "blur(4px)" }}
              animate={{ opacity: 1, filter: "blur(0px)" }}
              exit={{ opacity: 0, transition: tempo.fast.exit }}
              transition={{ ...tempo.moderate, delay: late + tempo.step }}
              className="absolute top-0 left-1/2 w-max -translate-x-1/2"
              style={{ width: decide ? limit : undefined, maxWidth: limit }}
            >
              <div ref={hold}>
                {decide ? (
                  <Decide card={card} />
                ) : (
                  <div
                    className={cn(
                      "flex min-w-0 items-center justify-center font-medium whitespace-nowrap",
                      small ? "gap-1 text-xs" : "gap-[7px] text-sm",
                      brief ? (small ? "px-1.5" : "px-2") : "px-3"
                    )}
                    style={{ height: Math.max(brief ? 20 : 26, rest.height) }}
                  >
                    {icon && !(tight && recordingSince) && (
                      <span
                        className={cn(
                          "grid shrink-0 place-items-center [&_svg]:size-full",
                          small ? "size-3" : "size-3.5"
                        )}
                      >
                        {icon}
                      </span>
                    )}
                    {brief && recordingSince ? (
                      <Recording since={recordingSince} />
                    ) : (
                      !tight && <span className="truncate first-letter:uppercase">{text}</span>
                    )}
                  </div>
                )}
              </div>
            </m.div>
          )}
        </AnimatePresence>
      </m.div>
    </div>
  );
}
