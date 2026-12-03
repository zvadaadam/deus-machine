// The two quiet lines bots leave in a chat: "Asked" (or "Went into" at a bot's home) with a chip
// per bot or workspace, and who answered. Each chip opens that bot's chat where it is.
import type { ReactNode } from "react";
import type { BotAskRow } from "@shared/api/bots";
import { DEFAULT_MARK, findBot, whoAnswered } from "@shared/bots";
import { toolCardInput } from "@shared/mcp-servers";
import type { ToolPart } from "@shared/protocol-types";
import { openChat } from "@/features/session/lib/openChat";
import { chipClass } from "@/shared/lib/chip";
import { cn } from "@/shared/lib/utils";
import { useBots } from "./api";
import { askLineWord, sentFromHome } from "./askLine";
import { BotTile } from "./BotTile";

type Seat = BotAskRow["seat"];

interface Chip {
  key: string;
  name: string;
  mark: string;
  seat?: Seat;
}

/** A bot's chip, "Sent from"'s pill with a square tile; it opens the bot's chat where it is, once it has one. */
function BotChip({ chip }: { chip: Chip }) {
  return (
    <button
      type="button"
      title={`Open ${chip.name}`}
      disabled={!chip.seat}
      onClick={() => chip.seat && openChat(chip.seat.workspaceId, chip.seat.sessionId)}
      className={cn(chipClass, "inline-flex items-center gap-1 disabled:cursor-default")}
    >
      <BotTile mark={chip.mark} className="size-4" />
      {chip.name}
    </button>
  );
}

/**
 * One quiet line of bot traffic in the chat, in the "Worked" line's place and weight. Its words
 * follow the lead: the fold's button, or an empty slot the size of its chevron, so lines align.
 */
function BotLine({ lead, words, chips }: { lead?: ReactNode; words?: string; chips: Chip[] }) {
  return (
    <div className="text-text-secondary flex flex-wrap items-center gap-1 px-2 py-1.5 text-sm">
      <span className="mr-0.5 flex items-center gap-2">
        {lead ?? <span aria-hidden className="size-3.5 shrink-0" />}
        {words}
      </span>
      {chips.map((chip) => (
        <BotChip key={chip.key} chip={chip} />
      ))}
    </div>
  );
}

/** The workspace a home's call goes into; each such call is one of the turn's asks, in order. */
function workspaceOf(part: ToolPart) {
  const input = toolCardInput(part);
  return sentFromHome([part]) && typeof input.workspace === "string" ? input.workspace : undefined;
}

/** How many of a turn's asks these calls are, from a home: where the next row's asks start. */
export const homeCalls = (parts: readonly ToolPart[]) =>
  parts.filter((part) => workspaceOf(part) !== undefined).length;

/**
 * "Asked ◼ Reviewer ◼ Tester" (or, from a home, "Went into ◼ checkout"): a run of asking calls,
 * a chip as soon as a call names its bot or workspace. Each chip's chat comes from this turn's
 * asks; from a home, `before` is how many of them the turn's earlier rows made. For a turn that
 * only asked, `lead` is the turn's fold button and carries the word itself.
 */
export function AskLine({
  parts,
  asks = [],
  before = 0,
  lead,
}: {
  parts: ToolPart[];
  asks?: readonly BotAskRow[];
  before?: number;
  lead?: ReactNode;
}) {
  const bots = useBots();
  const seated = asks.map((ask) => ({ ...ask.bot, seat: ask.seat }));
  const chips = new Map<string, Chip>();
  // From a home, the turn's asks are its calls in order: once a call's seat is known, the chip
  // is that workspace, named as the sidebar names it; until then, what the agent typed.
  let call = before;
  for (const part of parts) {
    const workspace = workspaceOf(part);
    if (sentFromHome([part])) {
      if (workspace === undefined) continue;
      const ask = asks[call++];
      const key = ask?.seat.workspaceId ?? workspace;
      chips.set(key, {
        key,
        name: ask?.seat.workspace ?? workspace,
        mark: ask?.bot.mark ?? DEFAULT_MARK,
        seat: ask?.seat,
      });
      continue;
    }
    const input = toolCardInput(part);
    if (typeof input.bot !== "string") continue;
    const bot = findBot(seated, input.bot) ?? findBot(bots, input.bot);
    const key = bot?.slug ?? input.bot;
    chips.set(key, {
      key,
      name: bot?.name ?? input.bot,
      mark: bot?.mark ?? DEFAULT_MARK,
      seat: bot && "seat" in bot ? bot.seat : undefined,
    });
  }
  return (
    <BotLine
      lead={lead}
      words={lead ? undefined : askLineWord(parts)}
      chips={[...chips.values()]}
    />
  );
}

/** Deus's message with the bots' answers, as the person sees it: who answered; at a bot's home, from where. */
export function BotAnswersRow({
  asks,
  atHome = false,
}: {
  /** The asks it carried; undefined until the chat's asks are read. */
  asks?: readonly BotAskRow[];
  atHome?: boolean;
}) {
  const words = asks?.length
    ? whoAnswered(asks.map(({ bot, state }) => ({ name: bot.name, state })))
    : undefined;
  const chips = (asks ?? []).map(({ bot, seat, turnId }) => ({
    key: turnId,
    name: atHome ? seat.workspace : bot.name,
    mark: bot.mark,
    seat,
  }));
  return <BotLine words={words} chips={chips} />;
}
