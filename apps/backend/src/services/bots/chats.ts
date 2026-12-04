// A bot's chat in a workspace, beside the chats that ask it: where bots work at all (a ready local
// workspace), the person opening one directly, and what their turns run on.
import type Database from "better-sqlite3";
import { quoted } from "@zvada/agent-server/operator";
import { runsAsBot } from "@shared/bots";
import type { AgentHarness } from "@shared/enums";
import { readThinkingLevel, type ThinkingLevel } from "@shared/protocol";
import { createChat, hideChat, rename } from "../../db";
import { ConflictError, NotFoundError } from "../../lib/errors";
import { holdingTurn } from "../agent/chat-turn";
import { queuedMessages } from "../agent/queue";
import { invalidate } from "../query-engine";
import { getDatabase } from "../../lib/database";
import { initRepository } from "./commits";
import { botsEnabled, listBots, modelMissing, type BotDefinition } from "./store";

/** Where bots work: a ready local workspace (`w`). */
const WORKS = "w.state = 'ready' AND w.kind != 'cloud'";

/** A visible chat of a ready local workspace, with its workspace and the bot whose chat it is (if any). */
export const activeLocalChat = (sessionId: string, db = getDatabase()) =>
  db
    .prepare<[string], { workspace_id: string; bot_id: string | null }>(
      `SELECT s.workspace_id, s.bot_id FROM sessions s JOIN workspaces w ON w.id = s.workspace_id
       WHERE s.id = ? AND NOT s.is_hidden AND ${WORKS}`
    )
    .get(sessionId);

/** Why the person cannot open a bot's chat in a workspace now, in words; undefined when they can. */
const notHere = (workspaceId: string, db = getDatabase()) =>
  !botsEnabled()
    ? "Bots is off."
    : !db.prepare(`SELECT 1 FROM workspaces w WHERE w.id = ? AND ${WORKS}`).get(workspaceId)
      ? "Bots work only in a ready workspace on this computer."
      : undefined;

/**
 * The person opens a bot's chat in a workspace (the tab bar's bots button): the one its asks use,
 * made on first use, after the bot folder's first commit. No ask is recorded. Refused in words.
 */
export async function openBotChat(workspaceId: string, slug: string) {
  const refused = notHere(workspaceId);
  if (refused) throw new ConflictError(refused);
  const bot = listBots().find((each) => each.slug === slug);
  if (!bot) throw new NotFoundError(`There is no bot ${quoted(slug)}.`);
  const missing = modelMissing(bot);
  if (missing) throw new ConflictError(missing);
  await initRepository(bot.slug, bot.name);
  const db = getDatabase();
  const opened = db.transaction(() => {
    const now = notHere(workspaceId, db);
    if (now) throw new ConflictError(now);
    return botChatIn(db, bot, workspaceId);
  })();
  if (opened.made) invalidate(["workspaces", "sessions"]);
  return { sessionId: opened.id };
}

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
