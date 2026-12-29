/** The phone on its stage. It never leaves: only its picture changes, and what it says. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { DeviceScreen, useDeviceScreenClient } from "@expo/hub-client";
import { screenShapeClipPath } from "@expo/hub-client/shapes";
import { animate, AnimatePresence, m, useMotionValue, useReducedMotion } from "framer-motion";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { tempo } from "@/shared/lib/tempo";
import { cn } from "@/shared/lib/utils";
import { lockKey, PhoneBody } from "./PhoneBody";
import { bodyCorners, cutoutBox, type Phone, type Place } from "./phoneShape";

/** The phone turns. It is not swapped for a wide one. */
function useTurn(id: string, { turns }: Phone, k: number) {
  const reduce = useReducedMotion();
  const rotate = useMotionValue(0);
  const scale = useMotionValue(1);
  const drawn = useRef({ id, turns, k });
  useLayoutEffect(() => {
    const was = drawn.current;
    drawn.current = { id, turns, k };
    if (was.id !== id || was.turns === turns || reduce) return;
    // One quarter back, or half way round. A turn under way goes on from where it is.
    const quarters = ((turns - was.turns + 5) % 4) - 1;
    // A jump, not a set: the spring would take the step for speed and swing out.
    rotate.jump(rotate.get() - 90 * quarters);
    scale.jump((scale.get() * was.k) / k);
    void animate(rotate, 0, tempo.spring.slow);
    void animate(scale, 1, tempo.spring.slow);
  }, [id, turns, k, reduce, rotate, scale]);
  return { rotate, scale };
}

/** Where the camera is once the phone is on its side. Upright, the capsule is drawn there. */
function TurnedCutout({ phone, k }: { phone: Phone; k: number }) {
  const box = cutoutBox(phone);
  if (!box || !phone.turns) return null;
  const { width, height } = phone.glass;
  const deep = box.top + box.height / 2;
  const [x, y] = [
    [width / 2, deep],
    [width - deep, height / 2],
    [width / 2, height - deep],
    [deep, height / 2],
  ][phone.turns];
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute -translate-1/2 rounded-full bg-(--phone-black)"
      style={{
        left: x * k,
        top: y * k,
        width: (phone.turns % 2 ? box.height : box.width) * k,
        height: (phone.turns % 2 ? box.width : box.height) * k,
      }}
    />
  );
}

export function DeviceView({
  id,
  name,
  phone,
  at: { k, body, glass },
  picture,
  covered,
  flash,
  words,
  capsule,
  onLock,
  onType,
  onLeave,
  children,
}: {
  id: string;
  name: string;
  phone: Phone;
  at: Place;
  /** Undefined while there is no connection, and dark until its first frame. */
  picture: "live" | "lost" | "dark" | undefined;
  /** Something lies on the glass that takes the touches and keys. */
  covered: boolean;
  /** Counts the screenshots. */
  flash: number;
  /** What a dark phone says. */
  words: { id: string; content: ReactNode } | null;
  capsule: ReactNode;
  /** Absent where its button cannot be pressed from here. */
  onLock?: () => void;
  /** Keys go to the phone, and then no longer. */
  onType: () => void;
  onLeave: () => void;
  /** What lies on the glass. */
  children?: ReactNode;
}) {
  const screen = useDeviceScreenClient();
  const reduce = useReducedMotion();
  const turn = useTurn(id, phone, k);
  // A lost picture keeps the keyboard. A touch on it could hit something new.
  const reachable = !covered && (picture === "live" || picture === "lost");
  const usable = reachable && picture === "live";
  const [focused, setFocused] = useState(false);
  // What had the keyboard can go without a word.
  if (focused && !reachable) setFocused(false);
  const surface = useRef<HTMLDivElement>(null);
  const wordsId = words?.id;
  useEffect(() => {
    // The button that was pressed goes with its words. The next Tab still goes on from here.
    if (surface.current?.querySelector("[data-words]:focus-within"))
      surface.current.focus({ preventScroll: true });
  }, [wordsId]);
  const key = lockKey(phone);
  return (
    <m.div data-phone className="absolute" style={{ ...body, ...turn }}>
      <span
        aria-hidden
        className="absolute inset-0.5"
        style={{
          boxShadow: "var(--phone-shadow)",
          borderRadius: bodyCorners(phone, phone.glass)
            .map(({ size }) => `${size * k * 0.9}px`)
            .join(" "),
        }}
      />
      <PhoneBody phone={phone} focused={focused && usable} />
      <div
        ref={surface}
        role="group"
        tabIndex={-1}
        aria-label={`${name} screen`}
        className="absolute overflow-hidden outline-none"
        style={{
          ...glass,
          background: "var(--phone-glass)",
          clipPath: screenShapeClipPath(phone.glass),
        }}
        // A press that nothing here takes leaves the keyboard where it was.
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) e.preventDefault();
        }}
      >
        {picture && (
          <div
            {...(!reachable && { inert: "" })}
            onFocus={(e) => setFocused(e.target.matches(":focus-visible"))}
            // Who touches the phone knows that it has the keyboard.
            onPointerDown={() => setFocused(false)}
            onBlur={() => {
              setFocused(false);
              onLeave();
            }}
            onKeyDownCapture={(e) => {
              if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) onType();
            }}
            className={cn(
              "tempo-slow absolute inset-0 transition-[opacity,filter]",
              picture === "lost" && "pointer-events-none opacity-50 saturate-55",
              picture === "dark" && "opacity-0"
            )}
          >
            <DeviceScreen client={screen} />
          </div>
        )}
        {/* The first tap on the picture is the phone's, though the words are still leaving. */}
        <div className={cn("contents", !words && "pointer-events-none")}>
          <AnimatePresence initial={false}>
            {words && (
              <m.div
                key={words.id}
                data-words
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0, transition: tempo.fast.exit }}
                transition={{ ...tempo.slow, delay: tempo.step }}
                className="absolute inset-0 flex overflow-y-auto overscroll-contain"
                style={{ padding: `${46 * k}px ${Math.min(28, Math.max(14, 30 * k))}px` }}
              >
                {words.content}
              </m.div>
            )}
          </AnimatePresence>
        </div>
        {children}
        {flash > 0 && (
          <m.span
            key={flash}
            aria-hidden
            className="bg-media-foreground pointer-events-none absolute inset-0"
            initial={{ opacity: reduce ? 0.3 : 0.85 }}
            animate={{ opacity: 0 }}
            transition={tempo.slow}
          />
        )}
        <TurnedCutout phone={phone} k={k} />
      </div>
      {onLock && usable && !phone.turns && !phone.tablet && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label="Lock or wake"
              onClick={onLock}
              className="group/key absolute w-4 cursor-pointer outline-none"
              style={{ left: body.width - 5, top: body.height * key.from, height: key.length * k }}
            >
              <span className="group-focus-visible/key:ring-ring absolute inset-y-0 left-[3px] w-[3.5px] rounded-r-[2px] bg-(--phone-metal-lit) opacity-0 transition-[opacity,translate] group-hover/key:opacity-100 group-focus-visible/key:opacity-100 group-focus-visible/key:ring-2 group-active/key:-translate-x-[1.5px]" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">Lock or wake</TooltipContent>
        </Tooltip>
      )}
      <div className="pointer-events-none absolute" style={glass}>
        {capsule}
      </div>
    </m.div>
  );
}
