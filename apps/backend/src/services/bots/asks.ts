// A chat's turn asks a bot, which works in its seat: the bot's one open chat in that workspace.
// An ask is a `bot_asks` row. Where it stands is derived from the seat's turn and queue; only why
// an ask that may never run is stored (`skipped`), by whoever removes its queued send or stops it.
import {
  OperatorError,
  quote,
  quoted,
  refOf,
  type SessionCaller,
  type ViewMessage,
} from "@zvada/agent-server/operator";
import type { BotAskRow } from "@shared/api/bots";
import { composeAsk, FROM_HOME, type BotAsk } from "@shared/bot-messages";
import { DEFAULT_MARK, findBot, type BotAskState } from "@shared/bots";
import { uuidv7 } from "@shared/lib/uuid";
import { getWorkspaceDisplayName } from "@shared/lib/workspace-name";
import type { SessionTurn } from "@shared/types/session";
import { getSessionRaw, turnRanAs } from "../../db";
import { getDatabase } from "../../lib/database";
import { holdingTurn } from "../agent/chat-turn";
import {
  enqueueMessage,
  limitHoldOf,
  queuedMessages,
  removeQueuedMessage,
  resumeQueuedMessages,
} from "../agent/queue";
import { INTERRUPTED } from "../agent/persistence";
import { continuedSettings } from "../agent/turn-settings";
import { stopSession } from "../agent/turns";
import { clip, closingWords } from "../assistants/closing-words";
import { operatorHost } from "../assistants/operator";
import { invalidate } from "../query-engine";
import { initRepository } from "./home";
import { activeLocalChat, botChatIn, botSettings, isHome, workspaceOpen } from "./seats";
import { botsEnabled, listBots, modelMissing, type BotDefinition } from "./store";

const CONVERSATION_LIMIT = 6_000;

/** An ask with its seat's turn facts, as one statement reads them. */
export interface AskRow {
  id: number;
  seat: string;
  turnId: string;
  asker: string;
  askerTurnId: string;
  answersTurnId: string | null;
  skipped: Skipped | null;
  status: string;
  botId: string | null;
  seatWorkspaceId: string;
  wsTitle: string | null;
  wsSlug: string;
  wsBranch: string | null;
  storedTurnId: string | null;
  startedAt: number | null;
  endedAt: number | null;
  outcome: string | null;
}

// The seat's turn is the one the ask's id ran as, and the answers turn the one the delivery's id
// ran as in the asking chat (`turnRanAs`): one row per ask.
const ASK_ROWS = `SELECT a.rowid AS id, a.session_id AS seat, a.turn_id AS turnId,
  a.asker_session_id AS asker, a.asker_turn_id AS askerTurnId,
  COALESCE(ans.turn_id, a.answers_turn_id) AS answersTurnId, a.skipped, s.status, s.bot_id AS botId,
  s.workspace_id AS seatWorkspaceId, sw.title AS wsTitle, sw.slug AS wsSlug, sw.git_branch AS wsBranch,
  t.turn_id AS storedTurnId, t.started_at AS startedAt, t.ended_at AS endedAt, t.outcome
  FROM bot_asks a JOIN sessions s ON s.id = a.session_id
  JOIN workspaces sw ON sw.id = s.workspace_id
  LEFT JOIN turns t ON t.session_id = a.session_id
    AND t.turn_id = (SELECT turn_id ${turnRanAs("a.session_id", "a.turn_id")})
  LEFT JOIN turns ans ON ans.session_id = a.asker_session_id
    AND ans.turn_id = (SELECT turn_id ${turnRanAs("a.asker_session_id", "a.answers_turn_id")})`;

export const askRows = (where: string, ...args: unknown[]) =>
  getDatabase()
    .prepare<unknown[], AskRow>(`${ASK_ROWS} WHERE ${where}`)
    .all(...args);

/** The asking chat's views read its asks again. */
export const publishAsks = (asker: string) => invalidate(["chatBots"], { sessionIds: [asker] });

/** Why an ask that may never have run ended, as stored when its queued send was removed or it was stopped. */
export type Skipped = "stopped" | "limited" | "failed";

/**
 * Where an ask stands: its seat's ended turn says how it ended; a turn running, the seat's
 * holder or a queued send means it still works, unless that queued send is held (a Stop, a
 * usage limit, a failure). With none of these it ended without running: as stored when its
 * send was removed, else it left no trace (removed elsewhere, or lost when Deus quit).
 */
export function stateOf(
  row: AskRow,
  queues = new Map<string, ReturnType<typeof queuedMessages>>()
): { state: BotAskState; resetsAt?: number; error?: string } {
  if (row.endedAt !== null) {
    const { stopReason, error } = JSON.parse(row.outcome ?? "{}") as Pick<
      SessionTurn,
      "stopReason" | "error"
    >;
    if (stopReason === "cancelled") return { state: "stopped" };
    if (stopReason !== "error") return { state: "answered" };
    if (error?.category === INTERRUPTED) return { state: "interrupted" };
    if (error?.category !== "usage_limit") return { state: "failed", error: error?.message };
    // The queue owns when a limit resets, unknown included; with no hold (after a restart) only
    // the stored error remembers.
    const hold = limitHoldOf(row.seat, row.storedTurnId!);
    const resetsAt = hold ? hold.resetsAt : error.retryAt;
    return { state: "limited", ...(resetsAt !== undefined && { resetsAt }) };
  }
  const waiting = row.status === "needs_response" || row.status === "needs_plan_response";
  const holder = holdingTurn(row.seat);
  if (row.storedTurnId || holder?.turnId === row.turnId || holder?.requestedTurnId === row.turnId)
    return { state: waiting ? "waiting" : "working" };
  const queue = queues.get(row.seat) ?? queuedMessages(row.seat);
  queues.set(row.seat, queue);
  const queued = queue.items.find((item) => item.id === row.turnId);
  if (!queued) return { state: row.skipped ?? "interrupted" };
  // Held by a Stop on another ask in this seat: released once that turn lets go.
  if (!queued.held || stopPending(row.seat)) return { state: "working" };
  if (queue.paused === "failed") return { state: "failed" };
  if (queue.paused !== "limit") return { state: "stopped" };
  const resetsAt = queue.limit?.resetsAt;
  return { state: "limited", ...(resetsAt !== undefined && { resetsAt }) };
}

/** A bot as an ask names it; one since removed is "A removed bot". */
export function botOf(row: Pick<AskRow, "botId">, bots: readonly BotDefinition[]) {
  const bot = bots.find((each) => each.slug === row.botId);
  return bot
    ? { slug: bot.slug, name: bot.name, mark: bot.mark }
    : { slug: row.botId ?? "", name: "A removed bot", mark: DEFAULT_MARK };
}

/**
 * A chat's asks, its newest 200, oldest first: one statement, whatever the setting says. An
 * answers message older than those reads as a plain message, its text the agent's.
 */
export function botAsks(sessionId: string): BotAskRow[] {
  const rows = askRows("a.asker_session_id = ? ORDER BY a.rowid DESC LIMIT 200", sessionId);
  if (!rows.length) return [];
  const bots = listBots();
  const queues = new Map<string, ReturnType<typeof queuedMessages>>();
  return rows.reverse().map((row) => {
    const { state, resetsAt } = stateOf(row, queues);
    return {
      bot: botOf(row, bots),
      seat: {
        sessionId: row.seat,
        workspaceId: row.seatWorkspaceId,
        workspace: getWorkspaceDisplayName({
          title: row.wsTitle,
          slug: row.wsSlug,
          git_branch: row.wsBranch,
        }),
      },
      turnId: row.turnId,
      askerTurnId: row.askerTurnId,
      answersTurnId: row.answersTurnId,
      state,
      startedAt: row.startedAt,
      ...(resetsAt !== undefined && { resetsAt }),
    };
  });
}

// ---- asking -------------------------------------------------------------------------

/** `ask_bot`: an ordinary chat asks one of the person's bots, in its own workspace. */
export async function askBot(caller: SessionCaller, named: string, message: string) {
  const asker = getSessionRaw(getDatabase(), caller.sessionId);
  if (!asker) throw new OperatorError("not_found", "This chat is gone. Nothing was asked.");
  if (asker.bot_id)
    throw new OperatorError("unsupported", "A bot does not ask other bots. Nothing was asked.");
  const bots = listBots();
  const bot = findBot(bots, named);
  if (!bot)
    throw new OperatorError(
      "not_found",
      `There is no bot ${quoted(named)}. The person's bots: ${bots.map((b) => quoted(b.name)).join(", ") || "none"}. Nothing was asked.`
    );
  await ask(caller, bot, asker.workspace_id, message);
  return `Asked ${quoted(bot.name)}.`;
}

/**
 * The one way a bot is asked, by an ordinary chat (`ask_bot`) or by the bot's own home
 * (`work_in`): its seat in the workspace found or made, the asking chat's conversation
 * attached, and the answer brought back to the asking chat by the delivery.
 */
export async function ask(
  caller: SessionCaller,
  bot: BotDefinition,
  workspaceId: string,
  message: string
) {
  if (!botsEnabled()) throw cannotAsk();
  const missing = modelMissing(bot);
  if (missing)
    throw new OperatorError(
      "unsupported",
      `${missing} Ask the person to add it. Nothing was asked.`
    );
  const content = await askText(caller, message);
  // Without its repository, what the seat writes would have no commit of its own.
  await initRepository(bot.slug, bot.name).catch((error: unknown) =>
    console.warn(`[Bots] No repository for ${bot.slug}:`, error)
  );
  // From the checks to the queued send, one synchronous step: no read sees the row without it.
  const turnId = uuidv7();
  const { seat, made } = record(caller, bot, workspaceId, turnId);
  try {
    // A seat not yet spoken to has no recorded model: it starts on what it runs on, the bot's.
    const sent = enqueueMessage(
      {
        sessionId: seat,
        turnId,
        // The seat's turn keeps this id through the queue, so the row finds it.
        preserveTurnId: true,
        content,
        ...continuedSettings(seat, botSettings(seat)?.model),
      },
      { kind: "session", sessionId: caller.sessionId }
    );
    if (made) invalidate(["workspaces", "sessions"]);
    await sent;
  } catch (error) {
    getDatabase()
      .prepare("DELETE FROM bot_asks WHERE session_id = ? AND turn_id = ?")
      .run(seat, turnId);
    publishAsks(caller.sessionId);
    throw error;
  }
  publishAsks(caller.sessionId);
}

const cannotAsk = () =>
  new OperatorError(
    "unsupported",
    "This chat or that workspace can no longer take bots (it was put away, or Bots is off). Nothing was asked."
  );

/**
 * The ask's commit, in one transaction: the call not given up, the asking chat and the workspace
 * re-read (visible, ready, local, not a home; Bots on), the bot's seat opened, and the row
 * inserted. A turn asks a bot once in each workspace.
 */
function record(caller: SessionCaller, bot: BotDefinition, workspaceId: string, turnId: string) {
  const db = getDatabase();
  return db.transaction(() => {
    if (caller.signal?.aborted)
      throw new OperatorError("unsupported", "The asking turn was stopped. Nothing was asked.");
    const asker = activeLocalChat(caller.sessionId, db);
    if (!asker || !botsEnabled() || !workspaceOpen(workspaceId, db)) throw cannotAsk();
    const opened = botChatIn(db, bot, workspaceId, true);
    const inserted = db
      .prepare(
        `INSERT INTO bot_asks (session_id, turn_id, asker_session_id, asker_turn_id) VALUES (?, ?, ?, ?)
         ON CONFLICT (asker_session_id, asker_turn_id, session_id) DO NOTHING`
      )
      .run(opened.id, turnId, caller.sessionId, caller.turnId);
    if (!inserted.changes)
      throw new OperatorError(
        "unsupported",
        asker.bot_id === bot.slug
          ? "You already went into that workspace in this turn. Put everything you want there into one call. Nothing new was asked."
          : `You already asked ${quoted(bot.name)} in this turn. Put everything you want from it into one ask. Nothing new was asked.`
      );
    return { seat: opened.id, made: opened.made };
  })();
}

/** What Deus sends the seat: who asks, the ask, and the asking chat's recent conversation. */
async function askText(caller: SessionCaller, message: string) {
  const host = operatorHost();
  const all = await host.list(caller, { includeArchived: true });
  const self = all.find((entry) => entry.id === caller.sessionId);
  const ref = isHome(caller.sessionId)
    ? FROM_HOME
    : self
      ? quoted(refOf(self, all))
      : "another chat";
  const view = await host.view(caller, caller.sessionId, { last: 40 });
  const conversation: BotAsk["conversation"] = [];
  let used = 0;
  for (const turn of [...view.turns].reverse()) {
    const person = personWords(turn.messages);
    const reply = closingWords(turn.messages);
    const said = [
      ...(person ? [{ speaker: "person" as const, text: clip(person) }] : []),
      ...(reply ? [{ speaker: "agent" as const, text: clip(reply) }] : []),
    ];
    const size = said.reduce((sum, each) => sum + each.text.length, 0);
    if (!size) continue;
    if (used + size > CONVERSATION_LIMIT) break;
    used += size;
    conversation.unshift(...said);
  }
  return composeAsk({ from: ref, question: message, conversation }, quote);
}

/** The person's own words that started a turn. */
function personWords(messages: readonly ViewMessage[]) {
  const first = messages.find(
    (message) => message.role === "user" && (!message.origin || message.origin.kind === "person")
  );
  return first?.parts
    .flatMap((part) => (part.type === "text" && "text" in part && part.text ? [part.text] : []))
    .join("\n\n")
    .trim();
}

// ---- stop ---------------------------------------------------------------------------
// Stopping an ask stops that ask; the asks queued behind it in the seat run. The Stop marks the
// seat's queued rows held (as any Stop does), so when the stopped turn has let go of the seat,
// and the queue has settled that end, its hold is released. A Stop pressed in the seat's own
// tab is the person stopping that chat, and holds its queue as in any chat.

/** Seat turns stopped by `stopAsk` that have not let go of their seat yet. */
const stopping = new Set<string>();
const stopPending = (seat: string) => [...stopping].some((key) => key.startsWith(`${seat}\0`));

/** The person's Stop on one ask: its turn when the seat runs it, else its queued row; never another ask. */
export async function stopAsk(seat: string, turnId: string) {
  const [row] = askRows("a.session_id = ? AND a.turn_id = ?", seat, turnId);
  if (!row) return { stopped: null };
  const holder = holdingTurn(seat);
  if (holder && (holder.turnId === turnId || holder.requestedTurnId === turnId)) {
    const key = `${seat}\0${holder.turnId}`;
    stopping.add(key);
    // Stored before the stop is asked, so no read in between says it did not answer: an ended
    // turn still says how it ended, and with none (stopped in app setup) this does. A stop that
    // is refused takes it back.
    markSkipped(row, "stopped");
    publishAsks(row.asker);
    await stopSession({ sessionId: seat }).catch((error: unknown) => {
      stopping.delete(key);
      markSkipped(row, null);
      publishAsks(row.asker);
      throw error;
    });
    return { stopped: "turn" as const };
  }
  if (!removeQueued(row, "stopped")) return { stopped: null };
  publishAsks(row.asker);
  return { stopped: "queued" as const };
}

/** A seat turn let go of its seat: if `stopAsk` stopped it, the asks queued behind it run. */
export function releaseAfterStop(seat: string, turnId: string) {
  const key = `${seat}\0${turnId}`;
  if (!stopping.has(key)) return;
  // After the queue has settled the end, which records the Stop's hold. Until the hold is
  // released (synchronously, before the resume's first wait) the asks behind it read working.
  // Releasing every mark releases only this Stop's: no hold can predate it while the ask's turn
  // runs (an ask's row waits behind a standing hold), and a Stop pressed in the seat's tab on the
  // same turn is the same stop.
  setImmediate(() => {
    const resumed = resumeQueuedMessages(seat);
    stopping.delete(key);
    resumed.catch((error: unknown) =>
      console.warn("[BotAsks] Could not release the seat's queue:", error)
    );
  });
}

/** Remove an ask's queued send and store why it ended; false when there was none to remove. */
export function removeQueued(row: Pick<AskRow, "seat" | "turnId">, why: Skipped) {
  if (!removeQueuedMessage(row.seat, row.turnId).removed) return false;
  markSkipped(row, why);
  return true;
}

const markSkipped = (row: Pick<AskRow, "seat" | "turnId">, why: Skipped | null) =>
  getDatabase()
    .prepare("UPDATE bot_asks SET skipped = ? WHERE session_id = ? AND turn_id = ?")
    .run(why, row.seat, row.turnId);

/** Tests only: what a restart forgets. */
export function _resetStops() {
  stopping.clear();
}
