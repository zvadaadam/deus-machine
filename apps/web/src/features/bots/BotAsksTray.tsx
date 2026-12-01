// The bots a chat asked whose answers have not reached it yet: one row each above the
// composer, with its state, its time and its own Stop.
import { useEffect, useState } from "react";
import { AnimatePresence } from "framer-motion";
import { Square } from "lucide-react";
import { toast } from "sonner";
import { match } from "ts-pattern";
import { api } from "@shared/api";
import type { BotAskRow } from "@shared/api/bots";
import { isSettled } from "@shared/bots";
import { getErrorMessage } from "@shared/lib/errors";
import { Button } from "@/components/ui/button";
import { Collapse } from "@/components/ui/collapse";
import { openChat } from "@/features/session/lib/openChat";
import { call } from "@/platform/ws";
import { limitTime } from "@/shared/lib/formatters";
import { cn } from "@/shared/lib/utils";
import { BotTile } from "./BotTile";

/** A working row has no word: the header says it. */
const stateWord = ({ state, resetsAt }: BotAskRow) =>
  match(state)
    .with("working", () => undefined)
    .with("waiting", () => "waiting on you")
    .with("answered", () => "answered")
    .with("failed", () => "failed")
    .with("stopped", () => "stopped")
    .with("interrupted", () => "did not answer")
    .with("limited", () =>
      resetsAt === undefined
        ? "at its usage limit"
        : `at its usage limit until ${limitTime(resetsAt)}`
    )
    .exhaustive();

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function AskRow({ ask, atHome, now }: { ask: BotAskRow; atHome: boolean; now: number }) {
  const name = atHome ? ask.seat.workspace : ask.bot.name;
  const [stopping, setStopping] = useState(false);
  const done = isSettled(ask.state);
  return (
    <Collapse>
      <div className="hover:bg-control-hover flex min-h-9 items-center gap-2 rounded-lg pr-1 pl-2 text-sm">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          title={`Open ${name}`}
          onClick={() => openChat(ask.seat.workspaceId, ask.seat.sessionId)}
        >
          <BotTile mark={ask.bot.mark} />
          <span className="text-text-primary truncate font-medium">{name}</span>
          <span
            className={cn(
              "truncate text-xs",
              ask.state === "waiting" ? "text-warning" : "text-text-tertiary",
              ask.state === "failed" && "text-destructive"
            )}
          >
            {stateWord(ask)}
          </span>
        </button>
        {!done && ask.startedAt !== null && (
          <span className="text-text-tertiary shrink-0 text-xs tabular-nums">
            {elapsed(now - ask.startedAt)}
          </span>
        )}
        <div className="grid w-7 shrink-0 place-items-center">
          {!done && (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={`Stop ${ask.bot.name}`}
              title={`Stop ${ask.bot.name}`}
              disabled={stopping}
              onClick={() => {
                setStopping(true);
                call(api.stopAsk, { seatSessionId: ask.seat.sessionId, turnId: ask.turnId })
                  .catch((error: unknown) => toast.error(getErrorMessage(error)))
                  .finally(() => setStopping(false));
              }}
            >
              <Square className="size-3 fill-current" />
            </Button>
          )}
        </div>
      </div>
    </Collapse>
  );
}

/** The bots this chat asked, inside the queue's card, until their answers are delivered. */
export function BotAsksTray({
  asks,
  atHome = false,
}: {
  /** At a bot's home: each row names the workspace the bot went into. */
  atHome?: boolean;
  /** The chat's asks whose answers have not reached it. */
  asks: readonly BotAskRow[];
}) {
  const working = asks.filter((ask) => !isSettled(ask.state)).length;
  const waiting = asks.filter((ask) => ask.state === "waiting").length;
  const now = useNow(working > 0);
  const header = working
    ? `${working} ${working === 1 ? "bot" : "bots"} working`
    : `${asks.length} ${asks.length === 1 ? "answer" : "answers"} ready`;
  return (
    <AnimatePresence initial={false}>
      {asks.length > 0 && (
        <Collapse key="bots">
          <div role="group" aria-label="Bots working" className="pt-1.5 pb-1">
            <div role="status" className="text-text-secondary px-2 pb-1 text-xs">
              {header}
              {waiting > 0 && ` · ${waiting} waiting on you`}
            </div>
            <AnimatePresence initial={false}>
              {asks.map((ask) => (
                <AskRow key={ask.turnId} ask={ask} atHome={atHome} now={now} />
              ))}
            </AnimatePresence>
          </div>
        </Collapse>
      )}
    </AnimatePresence>
  );
}
