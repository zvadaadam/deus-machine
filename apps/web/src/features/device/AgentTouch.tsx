/** Where the agent last touched the screen, so that the person sees what it is doing. */
import { useEffect, useState } from "react";
import { AnimatePresence, m, useReducedMotion } from "framer-motion";
import { tempo } from "@/shared/lib/tempo";
import type { Point } from "./pointing";

/** In parts of the glass, so that it keeps its place while the phone changes size. */
export interface Touch extends Point {
  id: string;
  /** Where a swipe ended. */
  to?: Point;
}

const place = ({ x, y }: Point) => ({ x: `${x * 100}%`, y: `${y * 100}%` });
const ring = "border-primary absolute -top-3.5 -left-3.5 size-7 rounded-full border-2";

export function AgentTouch({ touch }: { touch: Touch | null }) {
  const reduce = useReducedMotion();
  const id = touch?.id;
  const [landed, setLanded] = useState<string>();
  const [gone, setGone] = useState<string>();
  useEffect(() => {
    if (!id) return;
    // It travels there, presses, and stays long enough to be seen.
    const timers = [setTimeout(() => setLanded(id), 180), setTimeout(() => setGone(id), 2500)];
    return () => timers.forEach(clearTimeout);
  }, [id]);
  const down = landed === id;
  const at = touch && place(down && touch.to ? touch.to : touch);
  return (
    <AnimatePresence>
      {at && gone !== id && (
        <m.span
          aria-hidden
          data-agent-finger
          className="pointer-events-none absolute inset-0"
          initial={{ opacity: 0, ...at }}
          animate={{ opacity: 1, ...at }}
          exit={{ opacity: 0, transition: tempo.moderate.exit }}
          transition={reduce ? { type: false } : { ...tempo.spring.moderate, opacity: tempo.fast }}
        >
          <span className={`${ring} bg-primary/20 shadow-md`} />
          {down && !reduce && (
            <m.span
              key={id}
              className={ring}
              initial={{ scale: 0.8, opacity: 0.9 }}
              animate={{ scale: 2.3, opacity: 0 }}
              transition={tempo.slow}
            />
          )}
        </m.span>
      )}
    </AnimatePresence>
  );
}
