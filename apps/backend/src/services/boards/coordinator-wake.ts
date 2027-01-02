// A coordinator chat hears when a workspace it started finishes, fails, stops or asks.
// Deus holds the news per coordinator chat, one entry per worker (a newer state
// replaces the older), and delivers it as one message when that chat is free: at
// once when it is idle, else at a release. Every end and every question wakes it,
// even one a wait already showed. A refused delivery keeps its news for the next
// release. Only ended turns survive a restart. An open prompt dies with its engine.
import {
  quote,
  quoted,
  refOf,
  type Entry,
  type SessionCaller,
  type ViewMessage,
  type ViewTurn,
} from "@zvada/agent-server/operator";
import type { Origin } from "@zvada/agent-server/protocol";
import { getSessionRaw, STORED_ECHO, turnRanAs } from "../../db";
import { getDatabase } from "../../lib/database";
import { holdingTurn, type Released, type TurnWatch } from "../agent/chat-turn";
import { enqueueMessage, limitHoldOf } from "../agent/queue";
import { agentDelivery, type NextAgentMessage } from "../agent/agent-delivery";
import { onInvalidate } from "../query-engine";
import { clip, closingWords, closingWordsOf, limitNote, operatorHost } from "../operator";
import { schedulePrRefresh } from "../pr-snapshot.service";
import { coordinatorState } from "./coordinator";
import { inReview } from "./store";
import { coordinatorTeam } from "./team";

type News = { turnId: string; asked: boolean; restored?: true } & Omit<Released, "ended">;
/** By coordinator chat, then by worker chat. */
const held = new Map<string, Map<string, News>>();
const delivery = agentDelivery("CoordinatorWake", flush);
const schedule = delivery.schedule;

const open = (coordinator: string) => coordinatorState(coordinator) === "ready";

/** The coordinator chat that started this one, if any. */
function starterOf(worker: string): string | undefined {
  const text = getSessionRaw(getDatabase(), worker)?.started_by;
  if (!text) return undefined;
  const origin = JSON.parse(text) as Origin;
  return origin.kind === "session" && open(origin.sessionId) ? origin.sessionId : undefined;
}

function drop(coordinator: string) {
  held.delete(coordinator);
  getDatabase()
    .prepare("DELETE FROM coordinator_reports WHERE coordinator_id = ?")
    .run(coordinator);
}

/** Once at startup, after interrupted turns have settled. A crash can split the stored echo
 * from the queue's cleanup. A retry may have run under a different id. */
export function restoreCoordinatorReports() {
  const db = getDatabase();
  db.prepare(
    `DELETE FROM coordinator_reports AS r WHERE r.delivery_turn_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM messages m WHERE m.session_id = r.coordinator_id AND ${STORED_ECHO}
    AND m.turn_id = COALESCE((SELECT turn_id ${turnRanAs("r.coordinator_id", "r.delivery_turn_id")}), r.delivery_turn_id)
  )`
  ).run();
  const reports = db
    .prepare<
      [],
      { coordinator: string; worker: string; news: string }
    >("SELECT coordinator_id AS coordinator, worker_id AS worker, news FROM coordinator_reports ORDER BY rowid")
    .all();
  for (const { coordinator, worker, news } of reports) {
    const group = held.get(coordinator) ?? new Map<string, News>();
    group.set(worker, { ...(JSON.parse(news) as News), restored: true });
    held.set(coordinator, group);
  }
  if (held.size) watchClosing();
  for (const coordinator of held.keys()) schedule(coordinator);
}

function hold(worker: string, entry: News, stoppedBy?: Origin) {
  const coordinator = starterOf(worker);
  if (!coordinator) return;
  const news = held.get(coordinator) ?? new Map<string, News>();
  // Keep arrival order: a newer state moves to the end.
  news.delete(worker);
  // What the coordinator stopped is not news to it.
  const stopped = stoppedBy?.kind === "session" && stoppedBy.sessionId === coordinator;
  if (!stopped) news.set(worker, entry);
  const db = getDatabase();
  if (stopped || entry.asked) {
    db.prepare("DELETE FROM coordinator_reports WHERE coordinator_id = ? AND worker_id = ?").run(
      coordinator,
      worker
    );
  } else {
    db.prepare(
      "INSERT OR REPLACE INTO coordinator_reports (coordinator_id, worker_id, news) VALUES (?, ?, ?)"
    ).run(
      coordinator,
      worker,
      JSON.stringify({ ...entry, error: entry.error && clip(entry.error) })
    );
  }
  if (news.size) {
    held.set(coordinator, news);
    watchClosing();
  } else held.delete(coordinator);
  return coordinator;
}

let unwatch: (() => void) | undefined;
/** Hiding or archiving a coordinator drops its news, so a restore never revives it. */
function watchClosing() {
  // Archive, hide and delete publish a changed list; a turn's scoped updates cannot close a chat.
  unwatch ??= onInvalidate((resources, ctx) => {
    if (ctx?.sessionIds?.length) return;
    if (!resources.includes("workspaces") && !resources.includes("sessions")) return;
    for (const coordinator of [...held.keys()]) if (!open(coordinator)) drop(coordinator);
    if (!held.size) {
      unwatch?.();
      unwatch = undefined;
    }
  });
}

export const turnWatch: TurnWatch = {
  released(sessionId, turnId, { ended, ...facts }) {
    if (ended) {
      // A failure keeps its reason: the chat's stored error, read now, when the end carried none.
      const stored = facts.failed && !facts.error && getSessionRaw(getDatabase(), sessionId);
      const error = facts.error ?? (stored ? (stored.error_message ?? undefined) : undefined);
      hold(sessionId, { turnId, asked: false, ...facts, ...(error && { error }) }, facts.stoppedBy);
      // A coordinator can merge its workers' pull requests, and then no turn of theirs ends.
      for (const id of inReview(sessionId)) schedulePrRefresh(id);
    }
    // Any release is when held news goes, a refused delivery's included.
    for (const coordinator of held.keys()) schedule(coordinator);
  },
  asked(sessionId, turnId) {
    const coordinator = hold(sessionId, { turnId, asked: true });
    if (coordinator) schedule(coordinator);
  },
};

/** Keep the report until its own turn's echo, even if the first attempt fails. An
 * older delivery must never clear a worker's newer result. */
function trackReports(coordinator: string, workers: string[], id: string) {
  const db = getDatabase();
  db.prepare(
    `UPDATE coordinator_reports SET delivery_turn_id = ? WHERE coordinator_id = ?
     AND worker_id IN (SELECT value FROM json_each(?))`
  ).run(id, coordinator, JSON.stringify(workers));
  return () => {
    db.prepare(
      "DELETE FROM coordinator_reports WHERE coordinator_id = ? AND delivery_turn_id = ?"
    ).run(coordinator, id);
  };
}

async function flush(coordinator: string, next: (model?: string) => NextAgentMessage) {
  const news = held.get(coordinator);
  if (!news) return;
  if (!open(coordinator)) return drop(coordinator);
  if (holdingTurn(coordinator)) return;
  // The read is the coordinator chat's own, made for the turn it is about to take.
  const carried = [...news];
  const { caller } = next();
  const lines = await describe(caller, carried);
  // A turn may have ended, been stopped by the lead or changed while we read its chat.
  if (held.get(coordinator) !== news || holdingTurn(coordinator)) return;
  if (!open(coordinator)) return drop(coordinator);
  if (carried.some(([worker, entry]) => news.get(worker) !== entry)) return schedule(coordinator);
  const done = () => {
    for (const [worker, entry] of carried) if (news.get(worker) === entry) news.delete(worker);
    if (!news.size && held.get(coordinator) === news) held.delete(coordinator);
  };
  if (!lines.length) return done();
  // Signed by the first worker that still exists; a removed one's chat is gone.
  const first = lines.find((line) => line.ref) ?? lines[0]!;
  const named = first.ref;
  const content = [
    "Deus: news about workspaces you started. Deus wrote this, not the workspace.",
    ...lines.map((line) => line.text),
    ...(!named
      ? []
      : lines.length === 1
        ? [`read_session ${named} for the rest.`]
        : [`read_session any of them for the rest, e.g. read_session ${named}.`]),
  ].join("\n");
  // An agent's message: it joins a standing hold, and counts against the agents' five.
  const { turnId, settings } = next(coordinatorTeam(caller)?.model);
  const reports = carried.filter(([, entry]) => !entry.asked).map(([worker]) => worker);
  await enqueueMessage(
    {
      sessionId: coordinator,
      turnId,
      content,
      ownTurn: reports.length ? true : undefined,
      ...settings,
    },
    { kind: "session", sessionId: first.worker },
    reports.length
      ? {
          restored: carried.some(([, entry]) => entry.restored),
          track: (id) => trackReports(coordinator, reports, id),
        }
      : undefined
  );
  done();
}

/** Each worker's line, read through the session tools' own reader as the coordinator. */
async function describe(caller: SessionCaller, carried: [string, News][]) {
  const host = operatorHost();
  const all = await host.list(caller, { includeArchived: true });
  const refs = (id: string) => {
    const entry = all.find((each) => each.id === id);
    return entry ? quoted(refOf(entry, all)) : undefined;
  };
  const lines: { worker: string; ref?: string; text: string }[] = [];
  for (const [worker, news] of carried) {
    const { turnId, asked } = news;
    const entry = all.find((each) => each.id === worker);
    // An end is always news, even of a chat removed since; a question that cannot be answered is not.
    if (!entry) {
      if (!asked) {
        let text = `A workspace you started (its project was removed) ${factsState(news, refs)}.`;
        if (news.error) text += `\n  Error:\n${quote(clip(news.error))}`;
        lines.push({ worker, text });
      }
      continue;
    }
    if (asked && entry.status === "archived") continue;
    const ref = refs(worker)!;
    const view = await host.view(caller, worker, { last: 20 });
    const turn = view.turns.find((each) => each.turnId === turnId);
    let state: string | undefined;
    let error: string | undefined;
    if (asked) {
      // Any request still waiting in that turn: an answered question may leave an earlier one open.
      const waiting = view.running === turnId ? view.waiting[0] : undefined;
      if (waiting?.kind === "question") state = "is waiting on a question";
      else if (waiting?.kind === "plan") state = "is waiting for plan approval";
    } else {
      const ended = await endOf(caller, entry, turn, news, refs);
      state = ended.state;
      error = ended.error;
    }
    if (!state) continue;
    const after = turn && startedBy(turn, caller.sessionId, refs);
    let text = `${ref} ${state}${after ? ` (in a turn started by a message from ${after})` : ""}.`;
    if (error) text += `\n  Error:\n${quote(clip(error))}`;
    const words = !asked && (turn ? closingWords(turn.messages) : closingWordsOf(worker, turnId));
    if (words) text += `\n  Closing words:\n${quote(clip(words))}`;
    lines.push({ worker, ref, text });
  }
  return lines;
}

async function endOf(
  caller: SessionCaller,
  entry: Entry,
  turn: ViewTurn | undefined,
  news: News,
  refs: Refs
) {
  const { turnId, stoppedBy, limit, error } = news;
  // The limit as the end reported it; continuation only while the queue still holds for that turn.
  if (limit)
    return {
      state: limitNote(limitHoldOf(entry.id, turnId) ?? { resetsAt: limit.resetsAt }),
      error: error ?? turn?.error,
    };
  const fact = turn ? undefined : await operatorHost().turn(caller, entry.id, turnId);
  const outcome = turn?.outcome ?? (fact?.state === "ended" ? fact.outcome : undefined);
  const by =
    turn?.cancelledBy ?? (fact?.state === "ended" ? fact.cancelledBy : undefined) ?? stoppedBy;
  // A recovery's failure stays with the stop that its cancel recorded.
  if (outcome === "cancelled")
    return { state: `was stopped${by ? ` by ${sender(by, refs)}` : ""}`, error };
  // The release's own failure (a refusal, a lost turn, an incomplete transcript) outranks a done.
  if (error) return { state: "failed", error };
  if (outcome === "done") return { state: "finished" };
  if (outcome === "failed") return { state: "failed", error: turn?.error };
  // No record of how it ended (a Stop before it ran, a snapshot's end): say what is known, never nothing.
  return { state: factsState(news, refs), error };
}

/** What the release itself said, for a turn with no record or a chat that is gone. */
function factsState({ limit, stoppedBy, failed, error, finished }: News, refs: Refs) {
  if (limit) return limitNote({ resetsAt: limit.resetsAt });
  if (stoppedBy) return `was stopped by ${sender(stoppedBy, refs)}`;
  if (failed || error) return "failed";
  return finished ? "finished" : "ended its turn";
}

type Refs = (id: string) => string | undefined;

function sender(origin: ViewMessage["origin"], refs: Refs) {
  if (!origin || origin.kind === "person") return "the person";
  if (origin.kind === "assistant") return `the assistant ${quoted(String(origin.name))}`;
  if (origin.kind === "session") return refs(String(origin.sessionId)) ?? "a chat that is gone";
  return "another sender";
}

/** Who sent the message that started the turn, when not this coordinator. */
function startedBy(turn: ViewTurn, coordinator: string, refs: Refs) {
  const message = turn.messages.find((each) => each.role === "user");
  if (!message) return undefined;
  const { origin } = message;
  return origin?.kind === "session" && origin.sessionId === coordinator
    ? undefined
    : sender(origin, refs);
}

/** Tests only. */
export function _heldNews(coordinator: string) {
  return [...(held.get(coordinator)?.keys() ?? [])];
}
export function _resetWake() {
  held.clear();
  unwatch?.();
  unwatch = undefined;
  delivery.reset();
}
