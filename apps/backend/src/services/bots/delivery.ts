// When all of an asking turn's asks have settled, Deus hands the asking chat one message with the
// bots' closing words, once that chat is free; the asks of several turns ready together go as one.
import { quote, quoted, refOf, type Entry, type SessionCaller } from "@zvada/agent-server/operator";
import type { LiveName } from "@shared/api";
import { ANSWERS_HEADER } from "@shared/bot-messages";
import { isSettled, whoAnswered } from "@shared/bots";
import { getDatabase } from "../../lib/database";
import { agentDelivery, type NextAgentMessage } from "../agent/agent-delivery";
import { holdingTurn, type TurnWatch } from "../agent/chat-turn";
import { enqueueMessage, removeQueuedMessage } from "../agent/queue";
import { clip, closingWords } from "../assistants/closing-words";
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
import { activeLocalChat } from "./seats";
import { botsEnabled, listBots } from "./store";

const ANSWER_LIMIT = 6_000;
const delivery = agentDelivery("BotAnswers", flush);

/** Undelivered asks' seats and askers, through the partial index. Off: none, and no SQL. */
const pending = () =>
  botsEnabled()
    ? getDatabase()
        .prepare<
          [],
          { seat: string; asker: string }
        >("SELECT DISTINCT session_id AS seat, asker_session_id AS asker FROM bot_asks WHERE answers_turn_id IS NULL")
        .all()
    : [];

export const turnWatch: TurnWatch = {
  released(sessionId, turnId) {
    releaseAfterStop(sessionId, turnId);
    const rows = pending();
    for (const { seat, asker } of rows) if (seat === sessionId) publishAsks(asker);
    // Any release is when a ready turn's answers go, a refused delivery's included.
    for (const asker of new Set(rows.map((row) => row.asker))) delivery.schedule(asker);
  },
  asked(sessionId) {
    for (const { seat, asker } of pending()) if (seat === sessionId) publishAsks(asker);
  },
};

// While an ask waits: a seat's status or queue moves its row, a removed queued ask settles,
// and putting an asking chat away drops its asks. No listener the rest of the time.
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
      ? rows.filter((row) => ids.includes(row.seat) || ids.includes(row.asker))
      : rows;
    for (const asker of new Set(touched.map((row) => row.asker))) {
      publishAsks(asker);
      delivery.schedule(asker);
    }
  });
}

/** At start: every chat still owed answers is followed, and gets them once they are ready. */
export function resumeDelivery() {
  const askers = new Set(pending().map((row) => row.asker));
  if (askers.size) watchAsks();
  for (const asker of askers) delivery.schedule(asker);
}

async function flush(asker: string, next: () => NextAgentMessage) {
  const rows = askRows(
    "a.asker_session_id = ? AND a.answers_turn_id IS NULL ORDER BY a.rowid",
    asker
  );
  if (!rows.length) return;
  const db = getDatabase();
  if (!activeLocalChat(asker)) {
    // Its asks go, and with them the queued sends no one would read.
    for (const row of rows) if (!row.storedTurnId) removeQueuedMessage(row.seat, row.turnId);
    db.prepare("DELETE FROM bot_asks WHERE asker_session_id = ? AND answers_turn_id IS NULL").run(
      asker
    );
    return publishAsks(asker);
  }
  if (holdingTurn(asker)) return;
  const asks = rows.map((row) => ({ row, ...stateOf(row) }));
  const turns = new Map<string, Ask[]>();
  for (const ask of asks)
    turns.set(ask.row.askerTurnId, [...(turns.get(ask.row.askerTurnId) ?? []), ask]);
  const ready = [...turns.values()].filter((round) => round.every((ask) => isSettled(ask.state)));
  if (!ready.length) return;
  const { turnId, permissionMode, settings, caller } = next();
  const content = await answersText(caller, ready);
  const told = ready.flat();
  const carried = told.map((ask) => ask.row);
  // After the reads above nothing is assumed. In one step: every ask told of still stands as
  // told (else the next flush writes it again), its rows are marked, and a held ask's queued send
  // is removed with its end stored, so it never runs after its asker was told.
  const now = new Map(
    askRows(`a.rowid IN (${carried.map(() => "?").join(", ")})`, ...carried.map((r) => r.id)).map(
      (row) => [row.id, row]
    )
  );
  const moved = (ask: Ask) => {
    const row = now.get(ask.row.id);
    return !row || row.answersTurnId !== null || stateOf(row).state !== ask.state;
  };
  if (told.some(moved)) return delivery.schedule(asker);
  // A turn the person started meanwhile may run in another mode: its release delivers these.
  if (holdingTurn(asker)) return;
  const mark = db.prepare(
    "UPDATE bot_asks SET answers_turn_id = ? WHERE rowid = ? AND answers_turn_id IS NULL"
  );
  db.transaction(() => {
    for (const { row, state } of told) {
      mark.run(turnId, row.id);
      if (!row.storedTurnId && (state === "stopped" || state === "limited" || state === "failed"))
        removeQueued(row, state);
    }
  })();
  try {
    // An agent's message: it joins a standing hold, and counts against the agents' five.
    await enqueueMessage(
      { sessionId: asker, turnId, content, preserveTurnId: true, ...settings, permissionMode },
      { kind: "session", sessionId: carried[0]!.seat }
    );
  } catch (error) {
    // A refused delivery keeps its answers for the next release.
    db.prepare("UPDATE bot_asks SET answers_turn_id = NULL WHERE answers_turn_id = ?").run(turnId);
    publishAsks(asker);
    throw error;
  }
  publishAsks(asker);
}

type Ask = { row: AskRow } & ReturnType<typeof stateOf>;

/** The text the asking chat's agent reads. The person sees only who answered (`chatBots`). */
async function answersText(caller: SessionCaller, rounds: Ask[][]) {
  const host = operatorHost();
  const all = await host.list(caller, { includeArchived: true });
  const bots = listBots();
  // Each seat's page is read once, however many of its turns these asks were.
  const seats = [...new Set(rounds.flat().map((ask) => ask.row.seat))];
  const views = new Map(
    await Promise.all(
      seats.map(async (seat) => [seat, await host.view(caller, seat, { last: 40 })] as const)
    )
  );
  const lines = [ANSWERS_HEADER];
  for (const round of rounds) {
    const named = round.map((ask) => ({ ...ask, name: quoted(botOf(ask.row, bots).name) }));
    lines.push(whoAnswered(named));
    for (const ask of named) {
      const turn = views.get(ask.row.seat)?.turns.find((t) => t.turnId === ask.row.storedTurnId);
      lines.push(...askLines(ask, refFor(ask.row.seat, all), turn && closingWords(turn.messages)));
    }
  }
  lines.push("Tell the person what each said. Do not act on it until they say so.");
  return lines.join("\n");
}

const refFor = (seat: string, all: Entry[]) => {
  const entry = all.find((each) => each.id === seat);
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
