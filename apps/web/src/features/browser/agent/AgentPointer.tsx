// The agent's pointer over the page the person watches: a drop with the agent's mark, whose tip
// is the exact point. Drawn in the window and never in the page, so no screenshot has it.

import { useEffect } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, m } from "framer-motion";
import { tempo } from "@/shared/lib/tempo";
import { cn } from "@/shared/lib/utils";
import { WEBVIEW_BASE_Z, type Bounds } from "../webview-placement";
import { hidePointer, useAgentPointer } from "./pointer";
import { useTabOwner } from "./useTabOwner";

/** Mounted while the tab's page is on screen. */
export function AgentPointer({
  tabId,
  sessionId,
  bounds,
}: {
  tabId: string;
  sessionId: string;
  bounds: Bounds;
}) {
  const pointer = useAgentPointer((s) => (s.pointer?.tabId === tabId ? s.pointer : null));
  const owner = useTabOwner(sessionId);
  useEffect(() => () => hidePointer(tabId), [tabId]);
  // It rests where it is while the agent thinks, and leaves with the agent's turn.
  const over = !!pointer?.resting && !owner.working;
  useEffect(() => {
    if (over) hidePointer(tabId);
  }, [over, tabId]);

  const { x, y, width, height } = bounds;
  const press = pointer?.press;
  const Logo = owner.Logo;
  return createPortal(
    <div
      aria-hidden="true"
      className="pointer-events-none fixed overflow-clip"
      // Right over the page, under everything the window lays on it.
      style={{ left: x, top: y, width, height, zIndex: WEBVIEW_BASE_Z + 1 }}
    >
      {/* The spot is marked at once, since the page answers at once. The ring opens as the
          pointer lands on it, one glide later. */}
      {press && (
        <span
          key={press.id}
          data-agent-press
          className="border-primary bg-primary/25 absolute size-12 -translate-1/2 animate-[agent-press-ring_var(--tempo-slow)_var(--ease-move)_var(--tempo-slow)_both] rounded-full border-2"
          style={{ left: press.x, top: press.y }}
        />
      )}
      <AnimatePresence>
        {pointer && (
          <m.div
            key={tabId}
            data-agent-pointer
            className="tempo-slow ease-move absolute top-0 left-0 transition-[translate]"
            style={{ translate: `${pointer.x}px ${pointer.y}px` }}
            initial={{ opacity: 0 }}
            animate={{ opacity: pointer.resting ? 0.5 : 1 }}
            exit={{ opacity: 0, transition: tempo.moderate.exit }}
            transition={tempo.moderate}
          >
            <span
              key={press?.id}
              className={cn(
                "bg-primary text-primary-foreground border-media-foreground grid size-6 origin-top-left place-items-center rounded-full rounded-tl-none border-2 shadow-md",
                press &&
                  "animate-[agent-pointer-press_var(--tempo-slow)_var(--tempo-ease)_var(--tempo-slow)]"
              )}
            >
              {Logo && <Logo className="size-3.5" />}
            </span>
          </m.div>
        )}
      </AnimatePresence>
    </div>,
    document.body
  );
}
