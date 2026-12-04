// When all of an asking turn's asks have settled, Deus hands the asking chat one message with the
// bots' closing words; the asks of several turns ready together go as one. It goes only when the
// chat is free (`chatFree`), so it starts at once, with the chat's settings and mode of that
// moment, and only as its own turn. A start that fails leaves it in the chat's queue, held, with
// its reason, as any agent's message. At startup, and when Bots turns on, a delivery whose echo's
// text is not stored and that is not on its way is un-marked and goes again: one a quit lost, and
// also one the person removed from the queue, which stays removed until then.
import { quote, quoted, refOf, type Entry, type SessionCaller } from "@zvada/agent-server/operator";
import type { LiveName } from "@shared/api";
import { ANSWERS_HEADER } from "@shared/bot-messages";
import { isSettled, whoAnswered } from "@shared/bots";
import { STORED_ECHO } from "../../db";
import { getDatabase } from "../../lib/database";
import { agentDelivery, type NextAgentMessage } from "../agent/agent-delivery";
import type { TurnWatch } from "../agent/chat-turn";
import { enqueueMessage, isSendPending, removeQueuedMessage } from "../agent/queue";
import { clip, closingWordsOf } from "../assistants/closing-words";
import { operatorHost } from "../assistants/operator";
import { onInvalidate } from "../query-engine";
import {
  askRows,
  botOf,
  publishAsks,
  releaseAfterStop,
  removeQueued,
  stateOf,
  type AskRow,
} from "./asks";
import { activeLocalChat, chatFree } from "./chats";
import { botsEnabled, listBots } from "./store";

const ANSWER_LIMIT = 6_000;
const delivery = agentDelivery("BotAnswers", flush);

/** The bot chats and askers of undelivered asks, through the partial index. Off: none, and no SQL. */
const pending = () =>
  botsEnabled()
    ? getDatabase()
        .prepare<
          [],
          { botChat: string; asker: string }
        >("SELECT DISTINCT bot_session_id AS botChat, asker_session_id AS asker FROM bot_asks WHERE answers_turn_id IS NULL")
        .all()
    : [];

export const turnWatch: TurnWatch = {
  released(sessionId, turnId) {
    releaseAfterStop(sessionId, turnId);
    // A bot's chat letting go settles its asks; an asking chat letting go is free for its answers.
    const rows = pending().filter((row) => row.botChat === sessionId || row.asker === sessionId);
    for (const { botChat, asker } of rows) if (botChat === sessionId) publishAsks(asker);
    for (const asker of new Set(rows.map((row) => row.asker))) delivery.schedule(asker);
  },
  asked(sessionId) {
    for (const { botChat, asker } of pending()) if (botChat === sessionId) publishAsks(asker);
  },
};

// While an ask waits: a bot chat's status or queue moves its row, a removed queued ask settles,
// putting an asking chat away drops its asks, and an asking chat's queue emptying frees it.
// No listener the rest of the time.
const WATCHED: readonly LiveName[] = ["session", "sessions", "workspaces", "queuedMessages"];
let unwatch: (() => void) | undefined;

/** Follow asks while any waits; `asker`'s answers go as soon as it is free, if they are ready. */
export function watchAsks(asker?: string) {
  if (asker) delivery.schedule(asker);
  unwatch ??= onInvalidate((resources, ctx) => {
    if (!WATCHED.some((name) => resources.includes(name))) return;
    const rows = pending();
    if (!rows.length) {
      unwatch?.();
      unwatch = undefined;
      return;
    }
    const ids = ctx?.sessionIds;
    const touched = ids?.length
      ? rows.filter((row) => ids.includes(row.botChat) || ids.includes(row.asker))
      : rows;
    for (const asker of new Set(touched.map((row) => row.asker))) {
      publishAsks(asker);
      delivery.schedule(asker);
    }
  });
}

/**
 * At start, or when Bots turns on: a delivery with no echo's text stored for the turn it ran as
 * (`STORED_ECHO`) that is not on its way is un-marked. Every chat still owed answers is then
 * followed, and gets them once they are ready.
 */
export function resumeDelivery() {
  const lost = askRows(
    `a.answers_turn_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages m
       WHERE m.session_id = a.asker_session_id
       AND m.turn_id = COALESCE(ans.turn_id, a.answers_turn_id) AND ${STORED_ECHO})`
  ).filter((row) => !isSendPending(row.asker, row.answersTurnId!));
  const unmark = getDatabase().prepare(
    "UPDATE bot_asks SET answers_turn_id = NULL WHERE rowid = ?"
  );
  for (const row of lost) unmark.run(row.id);
  const askers = new Set(pending().map((row) => row.asker));
  if (askers.size) watchAsks();
  for (const asker of askers) delivery.schedule(asker);
}

async function flush(asker: string, next: () => NextAgentMessage) {
  if (!botsEnabled()) return;
  const rows = askRows(
    "a.asker_session_id = ? AND a.answers_turn_id IS NULL ORDER BY a.rowid",
    asker
  );
  if (!rows.length) return;
  const db = getDatabase();
  if (!activeLocalChat(asker)) {
    // Its asks go, and with them the queued sends no one would read.
    for (const row of rows) if (!row.storedTurnId) removeQueuedMessage(row.botChat, row.botTurnId);
    db.prepare("DELETE FROM bot_asks WHERE asker_session_id = ? AND answers_turn_id IS NULL").run(
      asker
    );
    return publishAsks(asker);
  }
  if (!chatFree(asker)) return;
  const asks = rows.map((row) => ({ row, ...stateOf(row) }));
  const turns = new Map<string, Ask[]>();
  for (const ask of asks)
    turns.set(ask.row.askerTurnId, [...(turns.get(ask.row.askerTurnId) ?? []), ask]);
  const ready = [...turns.values()].filter((round) => round.every((ask) => isSettled(ask.state)));
  if (!ready.length) return;
  const content = await answersText(next().caller, ready);
  const told = ready.flat();
  const carried = told.map((ask) => ask.row);
  // After the reads above nothing is assumed. In one step: every ask told of still stands as
  // told (else the next flush writes it again), the chat is still free (a turn or a queued row
  // that arrived brings the flush back when it goes), the message takes the chat's settings and
  // mode of now, its rows are marked, a held ask's queued send is removed with its end stored,
  // and the message is queued, which starts it before anything else can claim the chat.
  const now = new Map(
    askRows(`a.rowid IN (${carried.map(() => "?").join(", ")})`, ...carried.map((r) => r.id)).map(
      (row) => [row.id, row]
    )
  );
  const moved = (ask: Ask) => {
    const row = now.get(ask.row.id);
    if (!row || row.answersTurnId !== null || row.storedTurnId !== ask.row.storedTurnId)
      return true;
    const { state, resetsAt } = stateOf(row);
    return state !== ask.state || resetsAt !== ask.resetsAt;
  };
  if (told.some(moved)) return delivery.schedule(asker);
  if (!botsEnabled() || !chatFree(asker)) return;
  const { turnId, permissionMode, settings } = next();
  const mark = db.prepare(
    "UPDATE bot_asks SET answers_turn_id = ? WHERE rowid = ? AND answers_turn_id IS NULL"
  );
  db.transaction(() => {
    for (const { row } of told) mark.run(turnId, row.id);
  })();
  for (const { row, state } of told)
    if (!row.storedTurnId && (state === "stopped" || state === "limited" || state === "failed"))
      removeQueued(row, state);
  try {
    // An agent's message: it counts against the agents' five.
    await enqueueMessage(
      { sessionId: asker, turnId, content, ownTurn: true, ...settings, permissionMode },
      { kind: "session", sessionId: carried[0]!.botChat }
    );
  } catch (error) {
    // Refused before it was queued: its answers wait for the next release.
    db.prepare("UPDATE bot_asks SET answers_turn_id = NULL WHERE answers_turn_id = ?").run(turnId);
    publishAsks(asker);
    throw error;
  }
  publishAsks(asker);
}

type Ask = { row: AskRow } & ReturnType<typeof stateOf>;

/** The text the asking chat's agent reads. The person sees only who answered (`chatBots`). */
async function answersText(caller: SessionCaller, rounds: Ask[][]) {
  const all = await operatorHost().list(caller, { includeArchived: true });
  const bots = listBots();
  const lines = [ANSWERS_HEADER];
  for (const round of rounds) {
    const named = round.map((ask) => ({ ...ask, name: quoted(botOf(ask.row, bots).name) }));
    lines.push(whoAnswered(named));
    for (const ask of named) {
      const { botChat, storedTurnId } = ask.row;
      const words = storedTurnId ? closingWordsOf(botChat, storedTurnId) : undefined;
      lines.push(...askLines(ask, refFor(botChat, all), words));
    }
  }
  lines.push("Tell the person what each said. Do not act on it until they say so.");
  return lines.join("\n");
}

const refFor = (botChat: string, all: Entry[]) => {
  const entry = all.find((each) => each.id === botChat);
  return entry && quoted(refOf(entry, all));
};

const resetTime = (at: number) =>
  `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** One ask's lines for the agent: the bot and its chat, how it ended, and its words, quoted. */
function askLines(
  { name, state, resetsAt, error }: Ask & { name: string },
  ref: string | undefined,
  words: string | undefined
): string[] {
  const lines = [`${name}${ref ? ` (${ref})` : ""}:`];
  if (state === "limited")
    lines.push(
      resetsAt !== undefined
        ? `  ${name} is at its usage limit until ${resetTime(resetsAt)}. Do not ask it again before then.`
        : `  ${name} is at its usage limit. Do not ask it again until the person says it can run.`
    );
  else if (state === "interrupted")
    lines.push(
      `  ${name} did not answer: its ask stopped before it finished. You can ask it again.`
    );
  else if (state === "stopped") lines.push("  It was stopped before it answered.");
  else if (state === "failed") lines.push(error ? `  Failed:\n${quote(clip(error))}` : "  Failed.");
  if (words) {
    lines.push(quote(clip(words, ANSWER_LIMIT)));
    if (words.length > ANSWER_LIMIT && ref)
      lines.push(`  Its answer is longer: read_session ${ref} for the rest.`);
  } else if (state === "answered") lines.push("  It ended without a reply.");
  return lines;
}

/** Tests only: what a restart forgets. */
export function _resetDelivery() {
  delivery.reset();
  unwatch?.();
  unwatch = undefined;
}
