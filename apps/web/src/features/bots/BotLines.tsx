// The two quiet lines bots leave in a chat: "Asked" with a chip per bot, and who answered. Each
// chip opens that bot's chat where it is.
import type { ReactNode } from "react";
import type { BotAskRow } from "@shared/api/bots";
import { DEFAULT_MARK, findBot, whoAnswered } from "@shared/bots";
import { toolCardInput } from "@shared/mcp-servers";
import type { ToolPart } from "@shared/protocol-types";
import { openChat } from "@/features/session/lib/openChat";
import { chipClass } from "@/shared/lib/chip";
import { cn } from "@/shared/lib/utils";
import { useBots } from "./api";
import { BotTile } from "./BotTile";

type BotChat = BotAskRow["chat"];

interface Chip {
  key: string;
  name: string;
  mark: string;
  chat?: BotChat;
}

/** A bot's chip, "Sent from"'s pill with a square tile; it opens the bot's chat where it is, once it has one. */
function BotChip({ chip }: { chip: Chip }) {
  return (
    <button
      type="button"
      title={`Open ${chip.name}`}
      disabled={!chip.chat}
      onClick={() => chip.chat && openChat(chip.chat.workspaceId, chip.chat.sessionId)}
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

/**
 * "Asked ◼ Reviewer ◼ Tester": a run of asking calls, a chip as soon as a call names its bot. Each
 * chip's chat comes from this turn's asks. For a turn that only asked, `lead` is the turn's fold
 * button and carries the word itself.
 */
export function AskLine({
  parts,
  asks = [],
  lead,
}: {
  parts: ToolPart[];
  asks?: readonly BotAskRow[];
  lead?: ReactNode;
}) {
  const bots = useBots();
  const asked = asks.map((ask) => ({ ...ask.bot, chat: ask.chat }));
  const chips = new Map<string, Chip>();
  for (const part of parts) {
    const input = toolCardInput(part);
    if (typeof input.bot !== "string") continue;
    const bot = findBot(asked, input.bot) ?? findBot(bots, input.bot);
    const key = bot?.slug ?? input.bot;
    chips.set(key, {
      key,
      name: bot?.name ?? input.bot,
      mark: bot?.mark ?? DEFAULT_MARK,
      chat: bot && "chat" in bot ? bot.chat : undefined,
    });
  }
  return <BotLine lead={lead} words={lead ? undefined : "Asked"} chips={[...chips.values()]} />;
}

/** Deus's message with the bots' answers, as the person sees it: who answered. */
export function BotAnswersRow({
  asks,
}: {
  /** The asks it carried; undefined until the chat's asks are read. */
  asks?: readonly BotAskRow[];
}) {
  const words = asks?.length
    ? whoAnswered(asks.map(({ bot, state }) => ({ name: bot.name, state })))
    : undefined;
  const chips = (asks ?? []).map(({ bot, chat, botTurnId }) => ({
    key: botTurnId,
    name: bot.name,
    mark: bot.mark,
    chat,
  }));
  return <BotLine words={words} chips={chips} />;
}
