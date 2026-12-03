// A bot's chat in a workspace (its seat), beside the chats that ask it: where bots work at all (a
// visible chat of a ready local workspace), and what their turns run on.
import type Database from "better-sqlite3";
import { runsAsBot } from "@shared/bots";
import type { AgentHarness } from "@shared/enums";
import { readThinkingLevel, type ThinkingLevel } from "@shared/protocol";
import { createChat, hideChat, rename } from "../../db";
import { holdingTurn } from "../agent/chat-turn";
import { queuedMessages } from "../agent/queue";
import { getDatabase } from "../../lib/database";
import { botFolder, botsEnabled, listBots, type BotDefinition } from "./store";

/** A visible chat of a ready local workspace, with its workspace and the bot whose seat it is (if any). */
export const activeLocalChat = (sessionId: string, db = getDatabase()) =>
  db
    .prepare<[string], { workspace_id: string; bot_id: string | null }>(
      `SELECT s.workspace_id, s.bot_id FROM sessions s JOIN workspaces w ON w.id = s.workspace_id
       WHERE s.id = ? AND NOT s.is_hidden AND w.state = 'ready' AND w.kind != 'cloud'`
    )
    .get(sessionId);

/** A chat with work of its own: a turn holds it, or messages wait in its queue. */
const busy = (sessionId: string) =>
  !!holdingTurn(sessionId) || queuedMessages(sessionId).items.length > 0;

/** A chat a message sent now starts in at once: not busy, and its queue not held. */
export const chatFree = (sessionId: string) =>
  !busy(sessionId) && queuedMessages(sessionId).paused === null;

/**
 * The bot's open chat in a workspace. It is replaced when the bot's agent changed, but never while
 * it runs a turn or has messages waiting (`busy`); until then it is the one asked. An answer that
 * settled is read from its stored turn, and a held queue with nothing in it does not keep it: a bot
 * moved off an agent at its usage limit gets its new chat. It is made unselected, with no starter
 * (who asked is in `bot_asks`; it serves every chat of its workspace), no `tell_user` and no board
 * tools. Call it inside a transaction.
 */
export function botChatIn(db: Database.Database, bot: BotDefinition, workspaceId: string) {
  const open = db
    .prepare<
      [string, string],
      { id: string; agent_harness: string }
    >("SELECT id, agent_harness FROM sessions WHERE bot_id = ? AND workspace_id = ? AND is_hidden = 0")
    .get(bot.slug, workspaceId);
  if (open && (open.agent_harness === bot.harness || busy(open.id)))
    return { id: open.id, made: false };
  if (open) hideChat(db, open.id);
  const id = createChat(db, workspaceId, { harness: bot.harness });
  db.prepare(
    "UPDATE sessions SET bot_id = ?, board_tools = 0, agent_messages = 0 WHERE id = ?"
  ).run(bot.slug, id);
  rename(db, "sessions", id, bot.name);
  return { id, made: true };
}

/**
 * A bot's chat names the bot's own folder beside the workspace, so its edit tools reach its brief
 * and notes (full access limits nothing). None while off. Never throws.
 */
export function botDirectories(sessionId: string): string[] | undefined {
  try {
    if (!botsEnabled()) return;
    const slug = getDatabase()
      .prepare<
        [string],
        { slug: string }
      >("SELECT bot_id AS slug FROM sessions WHERE id = ? AND bot_id IS NOT NULL")
      .get(sessionId)?.slug;
    return slug ? [botFolder(slug)] : undefined;
  } catch (error) {
    console.warn("[Bots] No folder for this chat:", error);
  }
}

/**
 * What a bot's chat runs on whoever sends and whatever they name: the bot's agent and model
 * (`runsAsBot`), and its thinking when it names one. None while Bots is off (no SQL). Never throws.
 */
export function botSettings(
  sessionId: string
): { agentHarness: AgentHarness; model: string; thinkingLevel?: ThinkingLevel } | undefined {
  try {
    if (!botsEnabled()) return;
    const chat = getDatabase()
      .prepare<
        [string],
        { bot_id: string; agent_harness: string; gateway_revision: string | null }
      >("SELECT bot_id, agent_harness, gateway_revision FROM sessions WHERE id = ? AND bot_id IS NOT NULL")
      .get(sessionId);
    const bot = chat && listBots().find((each) => each.slug === chat.bot_id);
    if (!bot?.model || !runsAsBot(bot, chat)) return;
    const thinkingLevel = readThinkingLevel(bot.thinking);
    return {
      agentHarness: bot.harness,
      model: bot.model,
      ...(thinkingLevel && { thinkingLevel }),
    };
  } catch (error) {
    console.warn("[Bots] No settings for this chat:", error);
  }
}
