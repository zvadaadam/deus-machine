// A bot's chats: its seat in a workspace, beside the chats that ask it, and its home's chat. Where
// bots work at all (a visible chat of a ready local workspace; a seat never in a home), and what
// their turns run on.
import type Database from "better-sqlite3";
import { runsAsBot } from "@shared/bots";
import type { AgentHarness } from "@shared/enums";
import { readThinkingLevel, type ThinkingLevel } from "@shared/protocol";
import { createChat, hideChat, rename } from "../../db";
import { holdingTurn } from "../agent/chat-turn";
import { queuedMessages } from "../agent/queue";
import { getDatabase } from "../../lib/database";
import { botsEnabled, listBots, memoryFolder, type BotDefinition } from "./store";

/** A visible chat of a ready local workspace, with its workspace and the bot whose seat it is (if any). */
export const activeLocalChat = (sessionId: string, db = getDatabase()) =>
  db
    .prepare<[string], { workspace_id: string; bot_id: string | null }>(
      `SELECT s.workspace_id, s.bot_id FROM sessions s JOIN workspaces w ON w.id = s.workspace_id
       WHERE s.id = ? AND NOT s.is_hidden AND w.state = 'ready' AND w.kind != 'cloud'`
    )
    .get(sessionId);

/** Whether a chat is a bot's home chat. */
export const isHome = (sessionId: string) =>
  !!getDatabase()
    .prepare(
      "SELECT 1 FROM sessions s JOIN workspaces w ON w.id = s.workspace_id WHERE s.id = ? AND w.kind = 'home'"
    )
    .get(sessionId);

/** A workspace a bot can work in: ready, on this computer, and not a bot's home. */
export const workspaceOpen = (workspaceId: string, db = getDatabase()) =>
  !!db
    .prepare(
      "SELECT 1 FROM workspaces WHERE id = ? AND state = 'ready' AND kind NOT IN ('cloud', 'home')"
    )
    .get(workspaceId);

/** A chat with work of its own: a turn holds it, or messages wait in its queue. */
const busy = (sessionId: string) =>
  !!holdingTurn(sessionId) || queuedMessages(sessionId).items.length > 0;

/** A chat a message sent now starts in at once: not busy, and its queue not held. */
export const chatFree = (sessionId: string) =>
  !busy(sessionId) && queuedMessages(sessionId).paused === null;

/**
 * The bot's open chat in a workspace: its seat, or its home's chat. It is replaced when the bot's
 * agent changed, but never while it still awaits answers it asked for (a home's chat), runs a turn
 * or has messages waiting; until then it is the one asked. An ask it serves as a seat keeps it
 * only while that ask runs or waits: a settled answer is read from its stored turn. A held queue
 * with nothing in it does not keep it either: a bot moved off an agent at its usage limit gets
 * its new chat. A bot's chat has no board tools. A seat has no starter (who asked is in
 * `bot_asks`; it serves every chat of its workspace) and no `tell_user`; a home's chat is the
 * person's, selected, and keeps it. Call it inside a transaction.
 */
export function botChatIn(
  db: Database.Database,
  bot: BotDefinition,
  workspaceId: string,
  seat: boolean
) {
  const open = db
    .prepare<[string, string], { id: string; agent_harness: string; awaitsAnswers: number }>(
      `SELECT id, agent_harness, EXISTS (SELECT 1 FROM bot_asks WHERE answers_turn_id IS NULL
         AND asker_session_id = sessions.id) AS awaitsAnswers
       FROM sessions WHERE bot_id = ? AND workspace_id = ? AND is_hidden = 0`
    )
    .get(bot.slug, workspaceId);
  if (open && (open.agent_harness === bot.harness || open.awaitsAnswers || busy(open.id)))
    return { id: open.id, made: false };
  if (open) hideChat(db, open.id);
  const id = createChat(db, workspaceId, { harness: bot.harness, select: !seat });
  db.prepare(
    "UPDATE sessions SET bot_id = ?, board_tools = 0, agent_messages = CASE WHEN ? THEN 0 END WHERE id = ?"
  ).run(bot.slug, seat ? 1 : 0, id);
  rename(db, "sessions", id, bot.name);
  return { id, made: true };
}

/** A seat's turns name its bot's notes beside the workspace (full access limits nothing). None while off. Never throws. */
export function botDirectories(sessionId: string): string[] | undefined {
  try {
    if (!botsEnabled()) return;
    const seat = getDatabase()
      .prepare<[string], { slug: string }>(
        `SELECT s.bot_id AS slug FROM sessions s JOIN workspaces w ON w.id = s.workspace_id
         WHERE s.id = ? AND s.bot_id IS NOT NULL AND w.kind != 'home'`
      )
      .get(sessionId);
    return seat && [memoryFolder(seat.slug)];
  } catch (error) {
    console.warn("[Bots] No notebook for this chat:", error);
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
