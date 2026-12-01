// What a chat's composer knows about bots: the bots its `@` sheet offers, the bot it runs as, and
// the tray of the asks still waiting for their answers. One call, so the composer holds no other bot logic.
import { useMemo } from "react";
import type { Session } from "@/features/session/types";
import { useExperimentalFeature } from "@/shared/hooks/useExperimentalFeature";
import { runsAsBot } from "@shared/bots";
import { useBots, useChatBots } from "./api";
import { BotAsksTray } from "./BotAsksTray";

export function useComposerBots({
  sessionId,
  local,
  chat,
  atHome,
}: {
  sessionId: string;
  /** A local chat: bots work only there. */
  local: boolean;
  /** The chat as read: its bot (home or seat), agent and gateway. */
  chat: Pick<Session, "bot_id" | "agent_harness" | "gateway_revision"> | null | undefined;
  /** The chat is a bot's home: its tray names workspaces. */
  atHome: boolean;
}) {
  const bots = useBots();
  const on = useExperimentalFeature("bots");
  const read = useChatBots(sessionId, local && on);
  const waiting = useMemo(() => read?.asks.filter((ask) => !ask.answersTurnId) ?? [], [read]);
  const bot = chat?.bot_id ? bots.find((each) => each.slug === chat.bot_id) : undefined;
  return {
    /** Offered only where the chat can ask: not a bot's chat, nor one that started without bots. */
    offered: read?.canAsk ? bots : undefined,
    /** The bot the chat runs as: the composer names its agent and model in place of the picker. */
    own: runsAsBot(bot, chat) ? bot : undefined,
    /** Always mounted, so it can close; the queue's card opens for it while asks wait. */
    tray: <BotAsksTray asks={waiting} atHome={atHome} />,
    waiting: waiting.length > 0,
  };
}
