// backend/src/services/operator/host.ts
// This computer as the operator tools' host (`@zvada/agent-server/operator`,
// LLP 0019): what a session is here, how one is read, and how a turn is
// started, stopped and answered. The tools, their words, waits, rules and
// limits are the package's.
//
// A session is one chat (a `sessions` row) of one of this computer's own
// workspaces, numbered in its workspace from 1 by creation. A cloud workspace
// is never listed. A workspace being set up is its first chat under the id
// minted with it (`first_session_id`), `setting_up`. Who started each is kept
// (`started_by`, the engine's origin; none is the person).
//
// What stays the host's: the first task. `start` takes the first message;
// a new workspace's is held here and sent as the turn the package minted
// once its first chat is ready (30 minutes at most), and a stop while it waits drops it.
// The checks the package makes are preflight: this host refuses again at its
// commit, in one synchronous step (`Refused`), a start into an archived
// workspace or by an archived starter, a fourth workspace agents started
// being set up at once, and an archive whose members are being set up,
// still active, or started chats not archived. Only a chat an agent or an
// assistant started is archived on its own (hidden: `is_hidden`), never a
// person's, never a workspace's last; archiving a workspace is the app's.
//
// Every mutation re-reads what it depends on (the caller's access, the
// starter and target not archived, the setup count, archive eligibility and
// lineage, the target's state) in the same synchronous step as its write,
// with no await between: one helper per mutation (`mayStart`, `mayTouch`,
// `mayArchive`). A held call can outlive the person's decision, and another
// caller can change what the package's preflight read. A session's own calls
// act as this computer.

import { setTimeout as delay } from "node:timers/promises";
import {
  OperatorError,
  Refused,
  callHint,
  quoted,
  refuse,
  refOf,
  type AgentEntry,
  type Answer,
  type CancelOutcome,
  type Caller as OperatorCaller,
  type Entry,
  type ModelEntry,
  type OperatorHost,
  type SendInput,
  type SessionCaller,
  type SessionStatus,
  type SessionView,
  type StartInput,
  type TurnEnded,
  type TurnFact,
  type ViewTurn,
} from "@zvada/agent-server/operator";
import type { Origin } from "@zvada/agent-server/protocol";
import { agentReadiness, agentStepHint, signedOutStart } from "@shared/agent-readiness";
import type { AnyOp, InputOf, OutputOf } from "@shared/api/op";
import * as sessions from "@shared/api/sessions";
import { agentAuth, agentModels } from "@shared/api/settings";
import * as workspaces from "@shared/api/workspaces";
import type { FileChange } from "@shared/types/workspace";
import type { SessionTurn } from "@shared/types/session";
import { HARNESSES, LOCAL_HARNESSES, knownHarness } from "@shared/harnesses";
import { githubRepoSlug } from "@shared/git-origin";
import {
  CATALOG_MODEL_LISTS,
  DEFAULT_AGENT_HARNESS,
  defaultModelId,
  harnessNamed,
  modelValue,
  pickerModels,
} from "@shared/models";
import { coordinatorNote, coordinatorTeam, workerModel } from "../boards/team";
import { assignWorker, assignedModel } from "../boards/store";
import type { Caller } from "../../api/registry";
import { closeBrowserSession } from "../agent";
import { archiveWorkspace } from "../workspace-archive.service";
import { createLocalWorkspace } from "../workspace-init.service";
import {
  attachParts,
  createChat,
  encodeOrigin,
  getMessages,
  getSessionRaw,
  nameUntitledWorkspace,
  rename,
  setInitialTitles,
  sameOrigin,
  hasOlderMessages,
  hideChat,
  START_RECOVERABLE,
} from "../../db";
import { getDatabase } from "../../lib/database";
import {
  AgentServerDisconnectedError,
  AppError,
  ChatBusyError,
  DifferentTurnMessageError,
} from "../../lib/errors";
import { viewMessage } from "../../lib/message-text";
import { computeWorkspacePath } from "../../middleware/workspace-loader";
import { holdingTurn, setupStop } from "../agent/chat-turn";
import { persistUndeliveredFirstTask } from "../agent/persistence";
import { getLocalAgents } from "../agent/service";
import { forgetStepWaits } from "../agent/step-waits";
import { titlesChanged } from "../agent/titles";
import { QueueLimitError, queuedMessages, enqueueMessage, steerMessage } from "../agent/queue";
import { answer as answerToolRequest, pendingFor } from "../agent/tool-relay";
import { continuedSettings, startSettings, type TurnSettings } from "../agent/turn-settings";
import { sendMessage, stopSession } from "../agent/turns";
import { invalidate, onInvalidate, runAsThisComputer as run } from "../query-engine";
import { describeLoad, readMachineLoad } from "../machine-load";
import { getServerName } from "../server-name";
import { assertMayWrite, refusalFor, storedAssistant } from "../assistants";
import { homeRelative } from "./home-relative";
import { replyFor, waitingOf } from "./waiting";

/** How long a first task waits for its workspace to be ready. */
const SETUP_LIMIT_MS = 30 * 60_000;
/** Workspaces agents started that may be set up at once, on this computer. */
const AGENT_SETUPS = 3;
/** How long a stop waits for its turn to end before it says it is not confirmed. */
const STOP_WAIT_MS = 10_000;

/** A caller of the tools here: an outside caller carrying the app's own, or a session. */
export type Who = OperatorCaller<Caller>;
const PERSON: Origin = { kind: "person" };

const originOf = (caller: Who): Origin =>
  caller.kind === "session"
    ? { kind: "session", sessionId: caller.sessionId }
    : caller.speaksAs === "person"
      ? PERSON
      : { kind: "assistant", id: caller.id, name: caller.name ?? caller.id };

function namedOrigin(caller: Who, entries: () => Entry[]): Origin {
  const by = originOf(caller);
  if (by.kind !== "session") return by;
  const all = entries();
  const own = all.find((entry) => entry.id === by.sessionId);
  return own ? { ...by, name: refOf(own, all) } : by;
}

function readOrigin(text: string | null | undefined): Origin {
  if (!text) return PERSON;
  try {
    return JSON.parse(text) as Origin;
  } catch {
    return PERSON;
  }
}

/** SQLite's `datetime('now')` is UTC without a zone. */
export function epochMs(text: string | null | undefined): number | undefined {
  if (!text) return undefined;
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(" ", "T")}Z`);
  return Number.isNaN(ms) ? undefined : ms;
}

/** One chat (or a workspace's first, before its row exists), as the database has it. */
interface Row {
  workspace_id: string;
  slug: string;
  ws_title: string | null;
  state: string;
  error_message: string | null;
  current_session_id: string | null;
  first_session_id: string | null;
  ws_started_by: string | null;
  ws_updated_at: string | null;
  repository_id: string;
  repo_name: string;
  root_path: string | null;
  session_id: string | null;
  s_status: string | null;
  s_title: string | null;
  agent_harness: string | null;
  s_started_by: string | null;
  last_user_message_at: string | null;
  is_hidden: number | null;
  chat: number | null;
  s_error: string | null;
  error_category: string | null;
  message_count: number | null;
}

const ROWS = `
  SELECT w.id AS workspace_id, w.slug, w.title AS ws_title, w.state, w.error_message,
    w.current_session_id, w.first_session_id, w.started_by AS ws_started_by, w.updated_at AS ws_updated_at,
    r.id AS repository_id, r.name AS repo_name, r.root_path,
    s.id AS session_id, s.status AS s_status, s.title AS s_title, s.agent_harness,
    s.started_by AS s_started_by, s.last_user_message_at, s.is_hidden, s.chat,
    s.error_message AS s_error, s.error_category, s.message_count
  FROM workspaces w JOIN repositories r ON r.id = w.repository_id
  LEFT JOIN sessions s ON s.workspace_id = w.id
  WHERE (s.id IS NOT NULL OR w.first_session_id IS NOT NULL) AND w.kind != 'cloud'`;

function savedOutcome(
  text: string | null
): Pick<SessionTurn, "stopReason" | "error" | "undeliveredSteers"> {
  return text ? JSON.parse(text) : {};
}

function steerReceipts(sessionId: string, turnId: string, queued: readonly string[] = []) {
  const read = getDatabase()
    .prepare<
      [string, string],
      { steer_id: string }
    >("SELECT steer_id FROM messages WHERE session_id = ? AND turn_id = ? AND steer_id IS NOT NULL")
    .all(sessionId, turnId);
  return Object.fromEntries([
    ...queued.map((id) => [id, "queued"] as const),
    ...read.map(({ steer_id }) => [steer_id, "read"] as const),
  ]);
}

/** How a turn ended, from its row: the engine's stop reason, and who stopped it. */
function endedOf(
  row: { outcome: string | null; cancelled_by: string | null },
  outcome = savedOutcome(row.outcome)
) {
  const how: TurnEnded["outcome"] =
    outcome.stopReason === "cancelled"
      ? "cancelled"
      : outcome.stopReason === "error" || outcome.error
        ? "failed"
        : "done";
  return {
    outcome: how,
    ...(how === "cancelled" && row.cancelled_by
      ? { cancelledBy: readOrigin(row.cancelled_by) }
      : {}),
  };
}

/** A first task the host holds while its workspace is being set up. */
interface Held {
  claimed: boolean;
  caller: Who;
  workspaceId: string;
  input: StartInput;
  settings: TurnSettings;
  unwatch: () => void;
  /** When it was held: one held past SETUP_LIMIT_MS is not sent. */
  since: number;
}

/** A turn's facts, as its row has them. */
interface TurnRow {
  turn_id: string;
  started_at: number | null;
  ended_at: number | null;
  outcome: string | null;
  cancelled_by: string | null;
}

export interface DeusHost extends OperatorHost<Caller> {
  /** Run one of the app's operations for the call's caller; a write's access read again just before it. */
  act<O extends AnyOp>(caller: Who, op: O, input: InputOf<O>): Promise<OutputOf<O>>;
}

/** Return the refusal sentence, which OperatorError exposes only in its rendered message. */
export function refusalSentence(error: OperatorError): string {
  return error.message.split("\n", 1)[0]!.replace(/^refused \([a-z_]+\): /, "");
}

/**
 * The app's own refusals (4xx) in the package's words; anything else as it is,
 * for `onError`. An access refusal at a commit reads as the package's own
 * before it (`authorize`): its sentence, then this computer's.
 */
function appRefusal(error: unknown): unknown {
  if (error instanceof DifferentTurnMessageError)
    return new Refused({ code: "unsupported", detail: error.message });
  if (error instanceof QueueLimitError)
    return new Refused({ code: "limit_resources", detail: error.message });
  if (error instanceof AgentServerDisconnectedError)
    return new OperatorError(
      "unsupported",
      "The agent engine is not running on this computer. Nothing was sent or started. Restart Deus before sending the task again."
    );
  if (!(error instanceof AppError) || error.statusCode >= 500) return error;
  return error.statusCode === 403
    ? refuse.access(error.message)
    : new OperatorError("unsupported", `${error.message} Nothing was done.`);
}

/** Run `work`, its app refusals said as refusals. */
export async function refusing<T>(work: () => Promise<T> | T): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw appRefusal(error);
  }
}

/**
 * Where the sessions an outside caller sees are: this computer's own
 * workspaces, never the cloud's. Said in the MCP server's instructions and in
 * `whoami`, since `list_sessions` names no computer.
 */
export const whereSentence = () =>
  `These are the coding agents on the computer ${JSON.stringify(getServerName())} itself: its own workspaces and their chats. Cloud workspaces are not listed here.`;

export function formatFileChange(change: FileChange): string {
  const from = change.previous_path ? ` (renamed from ${quoted(change.previous_path)})` : "";
  return `${quoted(change.file)}${from} +${change.additions} -${change.deletions}`;
}

/** The agents a start may name, as a refusal lists them: `"claude-code" (Claude Code) and …`. */
const AGENT_NAMES = new Intl.ListFormat("en").format(
  Object.entries(HARNESSES).map(([id, { label }]) => `${JSON.stringify(id)} (${label})`)
);

/** A usage limit in words; without `continues`, nothing is said about continuing. */
export function limitNote(limit?: { resetsAt?: number; continues?: boolean }) {
  const resets =
    limit?.resetsAt !== undefined &&
    `resets ${new Date(limit.resetsAt).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  // Without the queue's hold: only the reset, if one was reported, and no word on resuming.
  if (limit?.continues === undefined)
    return resets ? `stopped on a usage limit, ${resets}` : "stopped on a usage limit";
  const reset = resets || "no reset time was reported, the person decides when to resume";
  return `stopped on a usage limit, ${reset}, ${limit.continues ? "continues by itself" : "automatic continuation is off"}`;
}

type QueueSenderName = (origin?: Origin) => string;

function queueSenderNames(origins: (Origin | undefined)[], reader?: Origin): QueueSenderName {
  const ids = new Set(origins.flatMap((o) => (o?.kind === "session" ? [o.sessionId] : [])));
  const refs = ids.size
    ? getDatabase()
        .prepare<[string], { id: string; ref: string }>(
          `
    SELECT s.id, (CASE WHEN EXISTS (
      SELECT 1 FROM workspaces other WHERE other.kind != 'cloud' AND other.id != w.id
        AND other.slug = w.slug COLLATE NOCASE
    ) THEN r.name || '/' ELSE '' END) || w.slug || ':' || s.chat AS ref
    FROM sessions s JOIN workspaces w ON s.workspace_id = w.id JOIN repositories r ON r.id = w.repository_id
    WHERE s.id IN (SELECT value FROM json_each(?)) AND w.kind != 'cloud'
  `
        )
        .all(JSON.stringify([...ids]))
    : [];
  const names = new Map(refs.map(({ id, ref }) => [id, quoted(ref)]));
  return (origin) => {
    if (!origin || origin.kind === "person") return "the person";
    if (reader && sameOrigin(reader, origin)) return "you";
    if (origin.kind === "assistant") return quoted(origin.name);
    return names.get(origin.sessionId) ?? "a chat that is gone";
  };
}

function queueHold(queue: sessions.QueuedMessages, senderName: QueueSenderName) {
  switch (queue.paused) {
    case "stopped":
      return queue.stoppedBy
        ? `held: stopped by ${senderName(queue.stoppedBy)}`
        : "held: stopped without a recorded Stop; only the person can resume it";
    case "failed":
      return "held after an error";
    case "limit":
      return `held: ${limitNote(queue.limit)}`;
    case null:
      return undefined;
  }
}

function queueNote(queue: sessions.QueuedMessages, hold?: string) {
  if (!queue.items.length) return hold;
  const counts = { waiting: 0, sending: 0, steering: 0 };
  for (const row of queue.items) counts[row.state]++;
  const tally = (n: number, state: string) => n && `${n} message${n === 1 ? "" : "s"} ${state}`;
  return [
    tally(counts.waiting, "queued"),
    tally(counts.sending, "being sent"),
    tally(counts.steering, "being steered"),
    hold,
  ]
    .filter(Boolean)
    .join(", ");
}

export function queueView(caller: Who, sessionId: string) {
  const by = originOf(caller);
  const queue = queuedMessages(sessionId);
  const senderName = queueSenderNames(
    [queue.stoppedBy, ...queue.items.map((row) => row.origin)],
    by
  );
  const hold = queueHold(queue, senderName);
  return { items: queue.items, by, senderName, hold, note: queueNote(queue, hold) };
}

/**
 * Every write a session tool makes is checked here, just before it happens: an assistant's
 * access is read again, and a bot's chat only reads (it answers its asker; it never operates chats).
 */
function mayWrite(caller: Who) {
  if (caller.kind === "external") return assertMayWrite(caller.auth);
  if (getSessionRaw(getDatabase(), caller.sessionId)?.bot_id)
    throw new OperatorError(
      "unsupported",
      "A bot does not start, message, stop, rename or archive chats. Nothing was done."
    );
}

/** A chat may be sent to, stopped or answered now: the caller allowed, the chat and its workspace not archived. */
export function mayTouch(caller: Who, sessionId: string) {
  mayWrite(caller);
  const found = getDatabase()
    .prepare(
      "SELECT s.is_hidden, s.bot_id, s.title, w.state, w.kind FROM sessions s JOIN workspaces w ON w.id = s.workspace_id WHERE s.id = ?"
    )
    .get(sessionId) as
    | {
        is_hidden: number;
        bot_id: string | null;
        title: string | null;
        state: string;
        kind: string;
      }
    | undefined;
  if (!found || found.kind === "cloud")
    throw new OperatorError("not_found", "That session is gone. Nothing was done.");
  if (found.is_hidden || found.state === "archived")
    throw new Refused({ code: "archived", sessions: [sessionId] });
  mayReachBotChat(caller, sessionId, found.bot_id);
  return found;
}

export function renameOwnChat(caller: SessionCaller, title: string) {
  const { sessionId } = caller;
  const db = getDatabase();
  const result = db.transaction(() => {
    const { title: previousTitle } = mayTouch(caller, sessionId);
    rename(db, "sessions", sessionId, title);
    const namedWorkspace = nameUntitledWorkspace(db, sessionId, title, false);
    return { previousTitle, namedWorkspace };
  })();
  titlesChanged(sessionId, result.namedWorkspace);
  return result;
}

/**
 * A bot is asked, never messaged, stopped, renamed or archived by another chat: outside an ask its
 * answer reaches no one. The person (the window, a paired device) is not a chat caller. The chat's
 * bot is read here unless given.
 */
export function mayReachBotChat(caller: Who, sessionId: string, botId?: string | null) {
  if (caller.kind !== "session" || caller.sessionId === sessionId) return;
  if (botId === undefined ? getSessionRaw(getDatabase(), sessionId)?.bot_id : botId)
    throw new OperatorError(
      "unsupported",
      "That is a bot's chat. Ask the bot with ask_bot. Nothing was done."
    );
}

function callerNote(caller: Who) {
  if (caller.kind === "session") return coordinatorNote(caller);
  if (caller.auth.kind === "local-app")
    return `access: ${refusalFor(caller.auth, "operate") ? "read" : "operate"}. ${whereSentence()}`;
  if (caller.auth.kind !== "assistant") return whereSentence();
  return `access: ${storedAssistant(caller.auth)?.access ?? "none"}. ${whereSentence()}`;
}

export function createDeusHost(): DeusHost {
  /** First tasks held for workspaces being set up, by the chat's id. */
  const firsts = new Map<string, Held>();

  function act<O extends AnyOp>(caller: Who, op: O, input: InputOf<O>): Promise<OutputOf<O>> {
    if (op.kind === "write") mayWrite(caller);
    return run(op, input);
  }

  /** List only workspaces with a chat or the id reserved for their first chat. */
  function rows(where = "", ...args: unknown[]): Row[] {
    return getDatabase()
      .prepare(`${ROWS} ${where} ORDER BY w.id, COALESCE(s.chat, 1e9), s.id`)
      .all(...args) as Row[];
  }

  /** Each chat's last ended turn, in one read. */
  function lastEnded(ids: readonly string[], includeReceipts = false) {
    const found = getDatabase()
      .prepare(
        `SELECT * FROM (
           SELECT session_id, turn_id, ended_at, outcome, cancelled_by,
             ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY ended_at DESC, end_seq DESC) AS n
           FROM turns WHERE ended_at IS NOT NULL AND session_id IN (SELECT value FROM json_each(?))
         ) WHERE n = 1`
      )
      .all(JSON.stringify(ids)) as {
      session_id: string;
      turn_id: string;
      ended_at: number;
      outcome: string | null;
      cancelled_by: string | null;
    }[];
    return new Map(
      found.map((t) => {
        const outcome = savedOutcome(t.outcome);
        const turn: TurnEnded = {
          turnId: t.turn_id,
          ...endedOf(t, outcome),
          ...(includeReceipts && {
            steers: steerReceipts(t.session_id, t.turn_id, outcome.undeliveredSteers),
          }),
        };
        return [t.session_id, { turn, at: t.ended_at }];
      })
    );
  }

  function statusOf(row: Row, stopped: boolean): SessionStatus {
    const id = row.session_id;
    if (row.state === "archived" || row.is_hidden) return "archived";
    if (!id) return row.state === "error" ? "error" : "setting_up";
    if (firsts.get(id)?.claimed === false) return "setting_up";
    if (pendingFor(id).some((request) => waitingOf(request))) return "needs_input";
    if (holdingTurn(id)) return "working";
    if (row.s_status === "error") return "error";
    return stopped ? "stopped" : "idle";
  }

  /** The entries the rows make: each workspace's chats by their number, its first before its row exists. */
  function entriesOf(found: readonly Row[]): Entry[] {
    const ended = lastEnded(found.flatMap((r) => (r.session_id ? [r.session_id] : [])));
    const counted = new Map<string, number>();
    const limited = new Set<string>();
    const entries = found.flatMap((row): Entry[] => {
      const id = row.session_id ?? row.first_session_id;
      if (!id) return [];
      // Its stored number (made in order, never moved); a chat from before numbers counts on.
      const chat = row.chat ?? (counted.get(row.workspace_id) ?? 0) + 1;
      counted.set(row.workspace_id, chat);
      const last = ended.get(id);
      const stoppedInSetup = setupStop(id);
      const status = statusOf(row, !!stoppedInSetup || last?.turn.outcome === "cancelled");
      const cancelledBy = stoppedInSetup?.by ?? last?.turn.cancelledBy;
      if (status === "error" && row.error_category === "usage_limit") limited.add(id);
      // The workspace's title and time stand in only for a first chat with no row yet.
      const title = row.session_id ? row.s_title : row.ws_title;
      const sent = epochMs(row.session_id ? row.last_user_message_at : row.ws_updated_at);
      const turn = holdingTurn(id);
      const activity =
        status === "working"
          ? (turn?.lastOutputAt ?? turn?.sentAt ?? sent)
          : Math.max(sent ?? 0, last?.at ?? 0);
      const root = computeWorkspacePath({ root_path: row.root_path, slug: row.slug });
      // Why: a failed start, or a first task that could not be delivered (no messages yet).
      const error = !row.session_id
        ? row.error_message
        : status === "error" && !row.message_count
          ? row.s_error
          : null;
      return [
        {
          id,
          project: { id: row.repository_id, name: row.repo_name },
          workspace: { id: row.workspace_id, name: row.slug },
          chat,
          current: row.current_session_id ? row.current_session_id === id : chat === 1,
          status,
          ...(status === "stopped" && cancelledBy ? { cancelledBy } : {}),
          startedBy: readOrigin(row.s_started_by ?? (row.session_id ? null : row.ws_started_by)),
          harness: knownHarness(row.agent_harness),
          ...(title ? { title } : {}),
          ...(activity ? { lastActivityAt: activity } : {}),
          ...(status === "error" && error ? { error: homeRelative(error, "diagnostic") } : {}),
          ...(root ? { root } : {}),
        },
      ];
    });
    const queues = entries.map((entry) => ({ entry, queue: queuedMessages(entry.id) }));
    const senderName = queueSenderNames(queues.map(({ queue }) => queue.stoppedBy));
    for (const { entry, queue } of queues) {
      const hold =
        queueHold(queue, senderName) ??
        (limited.has(entry.id) ? limitNote(queue.limit) : undefined);
      const note = queueNote(queue, hold);
      if (note) entry.note = note;
    }
    return entries;
  }

  /** Every entry, archived ones too (names resolve over them). */
  const everything = () => entriesOf(rows());
  const entryById = (id: string) =>
    entriesOf(
      rows(
        "AND w.id = (SELECT workspace_id FROM sessions WHERE id = ? UNION SELECT id FROM workspaces WHERE first_session_id = ?)",
        id,
        id
      )
    ).find((entry) => entry.id === id);

  /** Workspaces agents started that are being set up now. */
  const agentSetups = () =>
    (
      getDatabase()
        .prepare(
          `SELECT COUNT(*) AS n FROM workspaces WHERE kind != 'cloud'
           AND (state = 'initializing' OR setup_status = 'running')
           AND json_extract(started_by, '$.kind') = 'session'`
        )
        .get() as { n: number }
    ).n;

  // ---- the commit checks: each re-reads, synchronously, right before its write ----

  /**
   * A start may be made now: the call not given up, the caller still allowed, a starting
   * chat not archived, an agent's new workspace under the cap, a chat's workspace ready.
   */
  function mayStart(caller: Who, input: StartInput) {
    // The agent check and the model read were awaited since the package last looked.
    if (caller.signal?.aborted)
      throw new OperatorError(
        "unsupported",
        "The call ended before this was done. Nothing was started."
      );
    mayWrite(caller);
    if (caller.kind === "session" && entryById(caller.sessionId)?.status === "archived")
      throw new Refused({ code: "archived", sessions: [caller.sessionId] });
    if (input.workspace) {
      const w = getDatabase()
        .prepare("SELECT state, first_session_id FROM workspaces WHERE id = ?")
        .get(input.workspace.id) as { state: string; first_session_id: string | null } | undefined;
      const named = w?.first_session_id ? [w.first_session_id] : [];
      if (!w || w.state === "archived") throw new Refused({ code: "archived", sessions: named });
      if (w.state !== "ready")
        throw new Refused({ code: "busy", sessions: named, state: "setting_up" });
    } else if (input.origin.kind === "session" && agentSetups() >= AGENT_SETUPS) {
      throw new Refused({ code: "limit_setting_up", retryAfter: 30 });
    }
  }

  /** A busy refusal lets the operator stop the caller's turns. Check everything a stop cannot change first. */
  function mayArchive(caller: Who, members: readonly Entry[], all: readonly Entry[]) {
    mayWrite(caller);
    const starting = members.find((m) => m.status === "setting_up");
    if (starting) throw new Refused({ code: "busy", sessions: [starting.id], state: "setting_up" });
    const active = members.filter((m) => m.status === "working" || m.status === "needs_input");
    const origin = originOf(caller);
    const others = active.filter((m) => !sameOrigin(m.startedBy, origin));
    if (others.length)
      throw new Refused({
        code: "not_yours",
        sessions: others.map((m) => m.id),
        state: others[0]!.status,
      });

    const ids = new Set(members.map((m) => m.id));
    const children = all.filter(
      (e) =>
        e.status !== "archived" && e.startedBy.kind === "session" && ids.has(e.startedBy.sessionId)
    );
    if (children.length)
      throw new Refused({ code: "has_children", sessions: children.map((c) => c.id) });
    // The operator words the refusal for the first named member and checks each turn before stopping it.
    if (active.length)
      throw new Refused({
        code: "busy",
        sessions: active.map((m) => m.id),
        state: active[0]!.status,
      });
  }

  // ---- the first task ---------------------------------------------------------------

  /**
   * Send a chat's first task as the turn the package minted, with its title;
   * one that cannot be delivered leaves the chat in error, with a safe reason
   * its entry and view show.
   */
  async function sendFirst(
    caller: Who,
    sessionId: string,
    input: StartInput,
    settings: TurnSettings
  ) {
    const first = firsts.get(sessionId);
    if (first) first.claimed = true;
    try {
      mayTouch(caller, sessionId);
      if (input.title && setInitialTitles(getDatabase(), sessionId, input.title, "start"))
        invalidate(["workspaces"]);
      await sendMessage(
        { sessionId, content: input.message, turnId: input.turnId, ...settings },
        input.origin
      );
    } catch (error) {
      const said = appRefusal(error);
      const why = said instanceof OperatorError ? refusalSentence(said) : "";
      undelivered(sessionId, input.turnId, why);
      throw said;
    } finally {
      if (first && firsts.get(sessionId) === first) drop(sessionId);
    }
  }

  /** A competing turn owns the chat even before its first message or while still in app setup. */
  function undelivered(sessionId: string, turnId: string, why: string) {
    if (holdingTurn(sessionId)) return;
    const message = `Its first task could not be delivered.${why ? ` ${why}` : ""}`;
    if (persistUndeliveredFirstTask(sessionId, turnId, message))
      invalidate(["workspaces", "sessions", "session"], { sessionIds: [sessionId] });
  }

  function drop(sessionId: string) {
    firsts.get(sessionId)?.unwatch();
    firsts.delete(sessionId);
  }

  /**
   * Hold the first task until its chat is ready. A failed, archived or over-age
   * start drops it. Stop aborts app setup at once and waits for a start already on the wire.
   */
  function hold(sessionId: string, held: Omit<Held, "unwatch" | "since" | "claimed">) {
    const stop = onInvalidate((resources) => {
      if (resources.includes("workspaces")) look();
    });
    const entry: Held = { ...held, claimed: false, since: Date.now(), unwatch: stop };
    firsts.set(sessionId, entry);
    function look() {
      if (entry.claimed || firsts.get(sessionId) !== entry) return;
      const w = getDatabase()
        .prepare("SELECT state, current_session_id FROM workspaces WHERE id = ?")
        .get(held.workspaceId) as { state: string; current_session_id: string | null } | undefined;
      if (!w || w.state === "archived" || w.state === "error") drop(sessionId);
      else if (w.state === "ready" && w.current_session_id === sessionId) {
        if (Date.now() - entry.since > SETUP_LIMIT_MS) {
          drop(sessionId);
          undelivered(sessionId, held.input.turnId, "Setup took longer than 30 minutes.");
          return;
        }
        void sendFirst(held.caller, sessionId, held.input, held.settings).catch(() => {});
        invalidate(["sessions"], { sessionIds: [sessionId] });
      }
    }
    look();
  }

  /** The chat's turn ended or not, read again at each change, for a stop to confirm. */
  async function ended(sessionId: string, turnId: string): Promise<boolean> {
    if (holdingTurn(sessionId)?.turnId !== turnId) return true;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => finish(false), STOP_WAIT_MS);
      const stop = onInvalidate(() => {
        if (holdingTurn(sessionId)?.turnId !== turnId) finish(true);
      });
      function finish(done: boolean) {
        clearTimeout(timer);
        stop();
        resolve(done);
      }
    });
  }

  /** Stop this turn, by whoever asks, and confirm its end. */
  async function stopTurn(caller: Who, sessionId: string, turnId: string): Promise<CancelOutcome> {
    if (holdingTurn(sessionId)?.turnId !== turnId) return "not_running";
    mayTouch(caller, sessionId);
    const { unconfirmed } = await stopSession({ sessionId }, namedOrigin(caller, everything));
    if (unconfirmed) return "unconfirmed";
    return (await ended(sessionId, turnId)) ? "stopped" : "unconfirmed";
  }

  // ---- reading turns ------------------------------------------------------------------

  /** A chat's turns: those of the page's messages, plus any that ended since `endedAfter` or have no message. */
  function turnsOf(sessionId: string, ids: readonly string[], endedAfter: number | null) {
    // `endedAfter` is the turn end order (`end_seq`) the reader's cursor saw.
    return getDatabase()
      .prepare(
        `SELECT turn_id, started_at, ended_at, outcome, cancelled_by FROM turns t WHERE session_id = ? AND (
           turn_id IN (SELECT value FROM json_each(?))
           OR (? IS NOT NULL AND end_seq > ?)
           OR (? IS NULL AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = t.session_id AND m.turn_id = t.turn_id)))
         ORDER BY COALESCE(started_at, ended_at), turn_id`
      )
      .all(sessionId, JSON.stringify(ids), endedAfter, endedAfter ?? 0, endedAfter) as TurnRow[];
  }

  function deliver<T>(
    caller: Who,
    sessionId: string,
    { turnId, message, origin }: SendInput,
    write: (
      input: Parameters<typeof sendMessage>[0] & { turnId: string },
      origin: Origin
    ) => Promise<T>
  ) {
    return refusing(async () => {
      if (firsts.get(sessionId)?.claimed === false)
        throw new Refused({ code: "busy", detail: "This chat is being set up." });
      const settings = continuedSettings(sessionId, {
        fallback: assignedModel(sessionId),
        tool: "send_message",
      });
      mayTouch(caller, sessionId);
      if (origin.kind === "person") forgetStepWaits(sessionId);
      try {
        return await write({ sessionId, content: message, turnId, ...settings }, origin);
      } catch (error) {
        if (error instanceof ChatBusyError) throw new Refused({ code: "busy" });
        throw error;
      }
    });
  }

  const host: DeusHost = {
    act,

    async list(_caller, filter) {
      const all = everything();
      return filter.includeArchived ? all : all.filter((e) => e.status !== "archived");
    },

    // Every project, one only in the cloud too: a start there says how to put it here.
    async projects() {
      return getDatabase()
        .prepare("SELECT id, name FROM repositories ORDER BY sort_order")
        .all() as { id: string; name: string }[];
    },

    async view(_caller, sessionId, options): Promise<SessionView> {
      const entry = entryById(sessionId);
      if (!entry) throw new OperatorError("not_found", "That session is gone. Nothing was read.");
      const db = getDatabase();
      if (!getSessionRaw(db, sessionId))
        return { status: entry.status, note: entry.note, turns: [], waiting: [] };
      // The cursor is where the read ended: the last message of a turn that has ended (a
      // running turn is read again whole), the last stored end and any setup stop's turn id.
      const after = options.after?.match(/^(\d+)\.(\d+)(?:\.(.+))?$/s);
      if (options.after !== undefined && !after)
        throw new OperatorError("stale_cursor", "That cursor is not this host's.");
      const rows = after
        ? getMessages(db, sessionId, { after: Number(after[1]), limit: 500 })
        : getMessages(db, sessionId, { limit: options.last ?? 20 });
      const messages = attachParts(db, rows);
      const ids = [...new Set(rows.flatMap((m) => (m.turn_id ? [m.turn_id] : [])))];
      const known = turnsOf(sessionId, ids, after ? Number(after[2]) : null);
      // A page's turn with no row yet (its facts not written) still shows its messages.
      const facts: TurnRow[] = [
        ...known,
        ...ids
          .filter((id) => !known.some((t) => t.turn_id === id))
          .map((turn_id) => ({
            turn_id,
            started_at: null,
            ended_at: null,
            outcome: null,
            cancelled_by: null,
          })),
      ];
      const running = holdingTurn(sessionId)?.turnId;
      const prior = setupStop(sessionId);
      const stopped = prior && {
        turnId: prior.turnId,
        cancelledBy: prior.by,
        outcome: "cancelled" as const,
      };
      const last = stopped
        ? { ...stopped, steers: {} }
        : lastEnded([sessionId], true).get(sessionId)?.turn;
      const turns: ViewTurn[] = facts.map((fact) => {
        const outcome = savedOutcome(fact.outcome);
        const how = fact.turn_id === running || !fact.ended_at ? undefined : endedOf(fact, outcome);
        return {
          turnId: fact.turn_id,
          outcome: how?.outcome ?? "running",
          ...(how?.cancelledBy ? { cancelledBy: how.cancelledBy } : {}),
          ...(how?.outcome === "failed" &&
            outcome.error?.message && { error: outcome.error.message }),
          messages: messages.filter((m) => m.turn_id === fact.turn_id).map(viewMessage),
        };
      });
      const stoppedId = stopped?.turnId;
      if (stopped && after?.[3] !== stoppedId && !turns.some((t) => t.turnId === stoppedId))
        turns.push({ ...stopped, messages: [] });
      const read = rows.at(-1)?.seq ?? (after ? Number(after[1]) : 0);
      // Not past the first message of a turn that has not ended: its messages still change.
      const open = (
        db
          .prepare(
            `SELECT MIN(m.seq) AS seq FROM messages m
             LEFT JOIN turns t ON t.session_id = m.session_id AND t.turn_id = m.turn_id
             WHERE m.session_id = ? AND m.turn_id IS NOT NULL AND t.ended_at IS NULL`
          )
          .get(sessionId) as { seq: number | null }
      ).seq;
      const seq = open !== null ? Math.min(read, open - 1) : read;
      const endMark = (
        db.prepare("SELECT MAX(end_seq) AS n FROM turns WHERE session_id = ?").get(sessionId) as {
          n: number | null;
        }
      ).n;
      return {
        status: entry.status,
        note: entry.note,
        turns,
        waiting: pendingFor(sessionId).flatMap((request) => waitingOf(request) ?? []),
        cursor: `${seq}.${endMark ?? 0}${stoppedId ? `.${stoppedId}` : ""}` as never,
        ...(running ? { running } : {}),
        ...(last ? { lastEnded: last } : {}),
        // A read with a cursor continues from it: what precedes the page was read already.
        ...(!after && rows.length && hasOlderMessages(db, sessionId, rows[0]!.seq)
          ? { older: true }
          : {}),
      };
    },

    async turn(_caller, sessionId, turnId): Promise<TurnFact> {
      if (holdingTurn(sessionId)?.turnId === turnId)
        return { state: "running", steers: steerReceipts(sessionId, turnId) };
      const last = setupStop(sessionId);
      if (last?.turnId === turnId)
        return { state: "ended", outcome: "cancelled", cancelledBy: last.by };
      const row = getDatabase()
        .prepare(
          "SELECT ended_at, outcome, cancelled_by FROM turns WHERE session_id = ? AND turn_id = ?"
        )
        .get(sessionId, turnId) as
        | { ended_at: number | null; outcome: string | null; cancelled_by: string | null }
        | undefined;
      if (!row?.ended_at) return { state: "unknown" };
      const outcome = savedOutcome(row.outcome);
      return {
        state: "ended",
        ...endedOf(row, outcome),
        steers: steerReceipts(sessionId, turnId, outcome.undeliveredSteers),
      };
    },

    async send(caller, sessionId, input) {
      await deliver(caller, sessionId, input, sendMessage);
    },

    async steer(caller, sessionId, input) {
      const { outcome } = await deliver(caller, sessionId, input, (message, origin) =>
        steerMessage(message, origin, input.steerId)
      );
      if (outcome === "unconfirmed") throw new Error("The engine did not confirm the steer.");
      return { outcome: outcome === "steered" ? "accepted" : "queued" };
    },

    queue: (caller, sessionId, input) => deliver(caller, sessionId, input, enqueueMessage),

    start: (caller, input) =>
      refusing(async () => {
        const db = getDatabase();
        const repo = db
          .prepare("SELECT root_path, git_origin_url FROM repositories WHERE id = ?")
          .get(input.project.id) as
          | { root_path: string | null; git_origin_url: string | null }
          | undefined;
        if (!repo?.root_path) {
          const origin = repo?.git_origin_url;
          const repository = origin ? (githubRepoSlug(origin) ?? origin) : undefined;
          throw new OperatorError(
            "unsupported",
            `${JSON.stringify(input.project.name)} is a cloud project: it has no folder on this computer, so no session can start here. Nothing was started; add_project puts it on this computer.`,
            repository ? { next: callHint("add_project", { repository }) } : {}
          );
        }
        // The agent, model and thinking level before anything is made.
        // By its id or as people say it ("Claude", "claude code", "Codex").
        const team = caller.kind === "session" ? coordinatorTeam(caller) : undefined;
        const worker = workerModel(team, input);
        const harness =
          worker?.harness ??
          (input.harness === undefined ? DEFAULT_AGENT_HARNESS : harnessNamed(input.harness));
        if (!harness)
          throw new OperatorError(
            "invalid_input",
            `start_session: agent: ${JSON.stringify(input.harness)} does not run here; the agents are ${AGENT_NAMES}. Nothing was started.`
          );
        // A cold CLI check can take seconds. Only a known sign-out refuses a start.
        const status = await Promise.race([
          Promise.resolve().then(() => getLocalAgents().status(harness)),
          delay(3_000, undefined, { ref: false }),
        ]).catch(() => undefined);
        const refusal = status && signedOutStart(status, harness, caller.kind === "session");
        if (refusal) throw new OperatorError("unsupported", refusal);
        const settings = await startSettings(
          harness,
          worker ? { ...input, model: worker.model } : input,
          caller.kind === "session" ? status : undefined
        );
        if (input.workspace) {
          const workspaceId = input.workspace.id;
          // The commit: checked and inserted in one synchronous step.
          if (caller.kind === "session")
            workerModel(coordinatorTeam(caller), { ...input, harness, model: settings.model });
          mayStart(caller, input);
          const sessionId = db.transaction(() =>
            createChat(db, workspaceId, {
              harness,
              startedBy: encodeOrigin(input.origin),
              select: true,
            })
          )();
          invalidate(["workspaces", "sessions"]);
          // Made: a first task that cannot be delivered is the chat's error, not a refusal.
          await sendFirst(caller, sessionId, input, settings).catch(() => {});
          return entryById(sessionId)!;
        }
        mayStart(caller, input);
        const { workspaceId, firstSessionId } = await createLocalWorkspace(
          { repository_id: input.project.id },
          {
            startedBy: input.origin,
            firstHarness: harness,
            admit: () => mayStart(caller, input),
            onInsert: (id) => {
              if (team) assignWorker(team.board.id, id, modelValue(harness, settings.model));
            },
          }
        );
        hold(firstSessionId, { caller, workspaceId, input, settings });
        return entryById(firstSessionId)!;
      }),

    cancel: (caller, sessionId, turnId): Promise<CancelOutcome> =>
      refusing(async () => {
        if (turnId) return stopTurn(caller, sessionId, turnId);
        // A Stop which saw setup may arrive just after the first task claimed the chat.
        const first = firsts.get(sessionId);
        if (!first) return "not_running";
        if (first.claimed) return stopTurn(caller, sessionId, first.input.turnId);
        mayWrite(caller);
        drop(sessionId);
        return "first_task_dropped";
      }),

    respond: (caller, sessionId, answer: Answer) =>
      refusing(() => {
        const request = pendingFor(sessionId).find((r) => r.requestId === answer.requestId);
        if (!request) return { accepted: false };
        const reply = replyFor(request, answer);
        mayTouch(caller, sessionId);
        // The one answering path: the app's card for it is withdrawn, as when a person answers there.
        return { accepted: answerToolRequest(request.requestId, reply) };
      }),

    archive: (caller, target) =>
      refusing(async () => {
        const db = getDatabase();
        if (target.kind === "workspace") {
          const members = () =>
            everything().filter((e) => e.workspace.id === target.id && e.status !== "archived");
          const w = db
            .prepare<[string], { git_branch: string | null; start_recoverable: 0 | 1 }>(
              `SELECT git_branch, ${START_RECOVERABLE("workspaces")} AS start_recoverable
               FROM workspaces WHERE id = ?`
            )
            .get(target.id);
          if (!w)
            throw new OperatorError("not_found", "That workspace is gone. Nothing was archived.");
          // A recoverable start has no chat or computer to keep.
          if (w.start_recoverable) {
            mayArchive(caller, members(), everything());
            await act(caller, workspaces.deleteWorkspace, { workspaceId: target.id });
            return { note: "Its start had failed, so it was removed." };
          }
          // Eligibility read again inside the app's queue, right before the update.
          await archiveWorkspace(
            target.id,
            () => mayArchive(caller, members(), everything()),
            namedOrigin(caller, everything)
          );
          return {
            note: `Its branch${w.git_branch ? ` ${JSON.stringify(w.git_branch)}` : ""} and changes are kept.`,
          };
        }
        const all = everything();
        const entry = all.find((e) => e.id === target.id);
        if (!entry || entry.status === "archived") return {};
        mayReachBotChat(caller, entry.id);
        // The person's chats are the person's to close; one an agent or an assistant started may go.
        if (entry.startedBy.kind === "person")
          throw new Refused({
            code: "unsupported",
            detail:
              "A chat the person started is closed by the person in Deus; archive its workspace instead if that is what was asked.",
          });
        const visible = all.filter(
          (e) => e.workspace.id === entry.workspace.id && e.status !== "archived"
        );
        if (visible.length <= 1)
          throw new Refused({
            code: "unsupported",
            detail: "It is its workspace's last chat; archive the workspace instead.",
          });
        mayArchive(caller, [entry], all);
        db.transaction(() => hideChat(db, entry.id))();
        // Tear down any private agent-browser session owned by the hidden chat.
        void closeBrowserSession(entry.id);
        // The chat's own record too: a "Sent from" chip already drawn stops being a link.
        invalidate(["workspaces", "sessions"]);
        invalidate(["session"], { sessionIds: [entry.id] });
        return { note: "The chat is put away; its workspace stays." };
      }),

    async agents(caller): Promise<AgentEntry[]> {
      const answer = await run(agentAuth, {});
      if (answer.error !== undefined) throw new Error(answer.error);
      const canAsk =
        caller.kind === "session" && !getSessionRaw(getDatabase(), caller.sessionId)?.bot_id;
      return LOCAL_HARNESSES.map((harness) => {
        const { state, detail } = agentReadiness(answer, harness);
        if (canAsk && state === "signed_out")
          return { harness, state, detail: agentStepHint(harness) };
        return { harness, state, ...(detail && { detail }) };
      });
    },

    async models() {
      const lists = await run(agentModels, {}).then(
        (answer) => answer.lists,
        (error) => {
          if (error instanceof AgentServerDisconnectedError) return CATALOG_MODEL_LISTS;
          throw appRefusal(error);
        }
      );
      return lists.flatMap((list) =>
        pickerModels(lists, list.harness).map(
          (m): ModelEntry => ({
            harness: m.harness,
            id: m.id,
            label: m.label,
            thinkingLevels: m.thinking.levels,
            ...(m.thinking.default ? { defaultThinkingLevel: m.thinking.default } : {}),
            ...(m.id === defaultModelId(lists, list.harness) ? { default: true } : {}),
            ...(list.harness === DEFAULT_AGENT_HARNESS ? { defaultHarness: true } : {}),
          })
        )
      );
    },

    authorize(caller, { effect, tool }) {
      // Feedback to the Deus team changes nothing here: an assistant allowed to read may send it.
      const wanted = effect === "read" || tool === "send_feedback" ? "read" : "operate";
      const refusal = refusalFor(caller.auth, wanted);
      return refusal ? { code: "access", detail: refusal } : undefined;
    },

    // whoami adds only the context the caller can act on.
    async describe(caller) {
      const load = await readMachineLoad({ includeDisk: true });
      const working = rows().filter((row) => statusOf(row, false) === "working").length;
      return [callerNote(caller), describeLoad(load, working)].filter(Boolean).join(" ");
    },

    async outcome(caller, entry) {
      try {
        const { files, total_count } = await act(caller, workspaces.diffFiles, {
          workspaceId: entry.workspace.id,
        });
        if (files.length === 0) return "changes: none";
        const shown = files.slice(0, 10).map(formatFileChange);
        const more = (total_count ?? files.length) - shown.length;
        return `changes: ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
      } catch (error) {
        if (error instanceof AppError && error.statusCode < 500) return error.message;
        throw error;
      }
    },

    onChange(listener) {
      let pending: Set<string> | undefined;
      const off = onInvalidate((resources, ctx) => {
        if (
          !resources.some(
            (r) =>
              r === "workspaces" || r === "sessions" || r === "session" || r === "queuedMessages"
          )
        )
          return;
        // A terminal writes its turn before returning unread steers to the queue. Wake after both.
        if (!pending) {
          pending = new Set();
          queueMicrotask(() => {
            const ids = pending;
            pending = undefined;
            if (ids) listener([...ids]);
          });
        }
        for (const id of ctx?.sessionIds?.length ? ctx.sessionIds : everything().map((e) => e.id))
          pending.add(id);
      });
      return () => {
        off();
        pending = undefined;
      };
    },

    policy: {
      startedBy: async (sessionId) =>
        everything().filter(
          (e) =>
            e.status !== "archived" &&
            e.startedBy.kind === "session" &&
            e.startedBy.sessionId === sessionId
        ),
      lineage: async (sessionId) => {
        const all = new Map(everything().map((e) => [e.id, e]));
        const chain: Origin[] = [];
        for (let at = all.get(sessionId); at && chain.length < 10; ) {
          chain.push(at.startedBy);
          at = at.startedBy.kind === "session" ? all.get(at.startedBy.sessionId) : undefined;
        }
        return chain;
      },
      inWorkspace: async (workspaceId) =>
        everything().filter((e) => e.workspace.id === workspaceId && e.status !== "archived"),
    },
  };
  return host;
}
