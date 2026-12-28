import { useState, type ComponentProps } from "react";
import { TriangleAlert } from "lucide-react";
import { cn } from "@/shared/lib/utils";
import type { SceneAction, Words } from "./deviceScene";
import type { ChatAgent } from "./useDeviceUse";

const focus = "outline-none focus-visible:ring-2 focus-visible:ring-media-foreground/70";

/** A button on black glass, which is black in both themes. */
export function GlassButton({
  quiet,
  className,
  ...props
}: ComponentProps<"button"> & { quiet?: boolean }) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        "inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-full px-3.5 text-xs font-medium whitespace-nowrap transition-colors disabled:pointer-events-none disabled:opacity-50 pointer-coarse:h-11",
        focus,
        quiet
          ? "bg-media-foreground/14 text-media-foreground hover:bg-media-foreground/20 active:bg-media-foreground/26"
          : "bg-media-foreground text-media-backdrop hover:bg-media-foreground/90 active:bg-media-foreground/80 focus-visible:ring-offset-media-backdrop focus-visible:ring-offset-2",
        className
      )}
    />
  );
}

const link = cn(
  "text-media-foreground/50 hover:text-media-foreground/80 cursor-pointer rounded-md px-2 py-1 text-xs transition-colors pointer-coarse:min-h-11",
  focus
);

function Waiting() {
  // It follows the clock, so it carries on where it was when the device service comes up.
  const [behind] = useState(() => Math.round(performance.now()) % 1500);
  return (
    <span
      aria-hidden
      className="bg-media-foreground/15 relative mb-5 h-[3px] w-24 overflow-hidden rounded-full"
    >
      <span
        className="animate-phone-wait bg-media-foreground/90 absolute inset-y-0 left-0 w-2/5 rounded-full"
        style={{ animationDelay: `-${behind}ms` }}
      />
    </span>
  );
}

/** What a dark phone says: one thing, and one way on. */
export function DarkGlass({
  words: { title, text, detail, tone, actions = [], ask },
  agent,
  small,
  onAction,
  onAsk,
}: {
  words: Words;
  /** Who can look into the trouble. */
  agent: ChatAgent;
  small: boolean;
  onAction: (does: SceneAction) => void;
  /** Sends it to the chat. Absent while there is none. */
  onAsk?: (ask: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(false);
  const [way, other] = actions;
  const canAsk = ask && onAsk;
  return (
    <div className="dark text-media-foreground @container m-auto flex w-full max-w-64 flex-col items-center text-center">
      {tone === "trouble" && <TriangleAlert aria-hidden className="text-warning mb-3 size-5" />}
      {tone === "busy" && <Waiting />}
      <div
        role={tone === "trouble" ? "alert" : "status"}
        className="max-w-full space-y-1 break-words"
      >
        <p className={cn("font-semibold text-balance", small ? "text-sm" : "text-lg")}>{title}</p>
        {text && (
          <p
            className={cn(
              "text-media-foreground/60 text-pretty tabular-nums",
              small ? "text-xs" : "text-sm"
            )}
          >
            {text}
          </p>
        )}
      </div>
      {(way || canAsk) && (
        <div className="mt-4 flex w-full max-w-48 flex-col items-center gap-1.5">
          {canAsk && (
            <GlassButton
              className="w-full @max-[9rem]:px-2"
              disabled={asked}
              onClick={() => {
                setAsked(true);
                onAsk(detail ? `${ask}\n\n\`\`\`\n${detail}\n\`\`\`` : ask);
              }}
            >
              {agent.Logo && <agent.Logo className="size-3.5 shrink-0 @max-[9rem]:hidden" />}
              <span className="truncate">
                {asked ? "Asked" : "Ask"} {agent.name}
                {!asked && <span className="@max-[9rem]:hidden"> to fix it</span>}
              </span>
            </GlassButton>
          )}
          {way && (
            <GlassButton
              quiet={!!canAsk}
              className={canAsk ? "w-full" : "min-w-24"}
              onClick={() => onAction(way.does)}
            >
              {way.label}
            </GlassButton>
          )}
          {other && (
            <button type="button" className={link} onClick={() => onAction(other.does)}>
              {other.label}
            </button>
          )}
        </div>
      )}
      {detail && (
        <>
          <button
            type="button"
            aria-expanded={open}
            className={cn(link, "mt-2")}
            onClick={() => setOpen(!open)}
          >
            Technical details
          </button>
          {open && (
            <pre className="bg-media-foreground/8 text-media-foreground/65 text-2xs mt-1 max-h-28 w-full overflow-auto rounded-lg p-2 text-left leading-relaxed break-words whitespace-pre-wrap select-text">
              {detail}
            </pre>
          )}
        </>
      )}
    </div>
  );
}
