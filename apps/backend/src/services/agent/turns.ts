// backend/src/services/agent/turns.ts
// Strict turn admission and cancellation, shared by the composer, its queue and the operator.
// The engine's echo writes the user's message. The caller keeps the prompt until admission.

import { createHash } from "node:crypto";
import { refusalData, WireRequestError } from "@zvada/agent-server/client";
import {
  credentialFormat,
  takesHeldCredential,
  WIRE_ERROR_CODES,
  type AgentInput,
  type Origin,
} from "@zvada/agent-server/protocol";
import type * as api from "@shared/api/sessions";
import type { ParsedInputOf } from "@shared/api/op";
import { uuidv7 } from "@shared/lib/uuid";
import { readPermissionMode, readThinkingLevel } from "@shared/protocol";
import { readCloudTurnSelection, type CloudTurnSelection } from "@shared/cloud-models";
import { canPlan, canSwitchAgent, HARNESSES } from "@shared/harnesses";
import { hasPastedTextTag } from "@shared/pasted-text";
import { ACTIVE_TURN_STATUSES } from "@shared/enums";
import { chatHasStarted } from "@shared/session";
import { requireRevision } from "../gateways/connections";
import { getDatabase } from "../../lib/database";
import {
  AgentServerDisconnectedError,
  ChatBusyError,
  GatewayError,
  ConflictError,
  DifferentTurnMessageError,
  NotFoundError,
  ValidationError,
} from "../../lib/errors";
import {
  encodeOrigin,
  findTurnId,
  getSessionRaw,
  getTurn,
  getWorkspaceForMiddleware,
  receivedUserTurns,
} from "../../db";
import { computeWorkspacePath } from "../../middleware/workspace-loader";
import { persistLastUserMessageAt, persistSessionStatus } from "./persistence";
import { invalidate } from "../query-engine";
import {
  admitTurn,
  claimTurn,
  holdingTurn,
  competingEnd,
  refuseTurn,
  releaseTurn,
  askStop,
  turnNotices,
} from "./chat-turn";
import * as agentService from "./service";
import { toEngineInput, withoutImageParts } from "./run-config";
import { dryRunMaterializeAgentInput, materializeLocalChatPastedTexts } from "../pasted-text";
import {
  startCloudTurn,
  cancelCloudTurn,
  isCloudSession,
  hasLiveCloudSession,
  announceCloudEnv,
  pushCloudSessionFacts,
} from "./cloud/driver";
import { continuedPermissionMode } from "./turn-settings";
import { refreshWorkspaceGithubToken } from "../cloud-workspace-init.service";
import { rollbackSendWake, setCloudWakeStage, watchCloudReports } from "../workspace-lifecycle";

// ---- sendMessage ----

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** The sends of a turn id this process has asked the engine for, per database, by session and turn, for a while. */
type Admission = { content: string; origin: string | null; done: Promise<{ turnId: string }> };
const admissionsOf = new WeakMap<object, Map<string, Admission>>();
const ADMISSION_KEPT_MS = 10 * 60_000;

const STEER_READ = new ConflictError("The agent already read this message.");

export async function withdrawSteerRetry(sessionId: string, turnId: string) {
  const turn = holdingTurn(sessionId);
  if (turn?.turnId !== turnId || turn.phase !== "preparing" || !turn.setup) return false;
  turn.setup.controller.abort(STEER_READ);
  await turn.setup.done;
  return true;
}

export function requireChatRoute(
  sessionId: string,
  requestedRevision: string | undefined,
  chat = getSessionRaw(getDatabase(), sessionId)
) {
  if (!chat) return;
  const holder = holdingTurn(sessionId);
  const revision = holder ? holder.gateway?.binding.revision : (chat.gateway_revision ?? undefined);
  if (revision === requestedRevision) return;
  // An accepted native turn can lose its first echo and start acknowledgement.
  if (
    holder ||
    chatHasStarted(chat) ||
    getDatabase().prepare("SELECT 1 FROM turns WHERE session_id = ? LIMIT 1").get(sessionId)
  )
    throw new ConflictError(
      "This chat uses a different provider connection. Open a new chat to switch."
    );
}

export function requireSameHarness(current: string, requested: string): void {
  if (current !== requested)
    throw new ConflictError(
      `Cannot switch agent from ${current} to ${requested} on a session with messages. Open a new chat tab instead.`
    );
}

function matchesStoredParts(
  stored: Record<string, unknown>[],
  input: AgentInput,
  kind: "turn" | "steer"
) {
  const received = stored.some((part) => part.type === "image") ? input : withoutImageParts(input);
  if (typeof received === "string") {
    if (stored.some((part) => part.type !== "text")) return false;
    const text = stored.map((part) => part.text).join("");
    return kind === "turn" ? text.trim() === received.trim() : text === received;
  }
  return (
    received.length === stored.length &&
    received.every((part, i) => {
      const echo = stored[i];
      if (part.type !== echo?.type) return false;
      if (part.type === "text") return part.text === echo.text;
      return (
        part.mimeType === echo.mimeType &&
        part.data === echo.data &&
        part.url === echo.url &&
        (part.type !== "file" || part.filename === echo.filename)
      );
    })
  );
}

/** Compare the content the echo kept, independent of the ids assigned to its parts. */
function resolveEchoInput(
  messageId: string,
  input: AgentInput,
  kind: "turn" | "steer"
): AgentInput | null {
  const stored = getDatabase()
    .prepare<[string], { data: string }>("SELECT data FROM parts WHERE message_id = ? ORDER BY seq")
    .all(messageId)
    .map(({ data }) => JSON.parse(data) as Record<string, unknown>);
  if (matchesStoredParts(stored, input, kind)) return input;
  const materialized = dryRunMaterializeAgentInput(input);
  if (materialized !== input && matchesStoredParts(stored, materialized, kind)) {
    return materialized;
  }
  return null;
}

function matchesEcho(messageId: string, input: AgentInput, kind: "turn" | "steer") {
  return resolveEchoInput(messageId, input, kind) !== null;
}

/** A durable read receipt belongs to one turn and sender. A live turn knows the input it took. */
export function retryReadSteer(
  { sessionId, turnId, content, agentHarness }: ParsedInputOf<typeof api.steerMessage>,
  steerId: string,
  origin?: Origin
) {
  const echo = getDatabase()
    .prepare<
      [string, string],
      { id: string; turn_id: string; origin: string | null }
    >("SELECT id, turn_id, origin FROM messages WHERE session_id = ? AND steer_id = ?")
    .get(sessionId, steerId);
  if (!echo) return;
  if (echo.turn_id !== turnId || echo.origin !== encodeOrigin(origin))
    throw new DifferentTurnMessageError();
  const input = toEngineInput(content);
  if (holdingTurn(sessionId)?.turnId === turnId) {
    const delivered = resolveEchoInput(echo.id, input, "steer") ?? input;
    return agentService.steerTurn(agentHarness, {
      sessionId,
      turnId,
      steerId,
      input: delivered,
      origin,
    });
  }
  if (!matchesEcho(echo.id, input, "steer")) throw new DifferentTurnMessageError();
  return true;
}

/** A sender that tracks the first user echo needs its own turn, including through the queue. */
export type LocalSend = ParsedInputOf<typeof api.sendMessage> & {
  preserveTurnId?: true;
  /** It runs only as its own turn, never as a steer; `preserveTurnId` implies it and also keeps the id. */
  ownTurn?: true;
  /** With no mode named, it runs in the chat's mode when it starts, not with full access. */
  continuesMode?: true;
  /** Original queued turn id when a retry runs under a fresh engine turn id. */
  requestedTurnId?: string;
};

/** An external post keeps its turn id across queue loss and a change of recipient. */
export function requireUnusedTurn(sessionId: string, turnId: string) {
  if (getTurn(getDatabase(), sessionId, turnId))
    throw new ConflictError(
      "This post's turn already ended in the chat. Open the chat to see what happened, or post it again."
    );
}

/** Replay an admission without starting another turn. */
export function previousSend(input: LocalSend, turnId: string, origin?: Origin) {
  const db = getDatabase();
  if (
    input.preserveTurnId &&
    holdingTurn(input.sessionId)?.turnId !== turnId &&
    !receivedUserTurns(db, [{ sessionId: input.sessionId, turnId }]).has(turnId)
  ) {
    requireUnusedTurn(input.sessionId, turnId);
    return;
  }
  const known = admissionsOf.get(db)?.get(`${input.sessionId}\0${turnId}`);
  if (known) {
    if (known.content !== digest(input.content) || known.origin !== encodeOrigin(origin))
      throw new DifferentTurnMessageError();
    return known.done;
  }
  const storedTurnId = findTurnId(db, input.sessionId, turnId);
  if (!storedTurnId) return;
  const echo = db
    .prepare<[string, string], { id: string; origin: string | null; kind: string }>(
      `SELECT m.id, m.origin, w.kind FROM messages m
       JOIN sessions s ON s.id = m.session_id JOIN workspaces w ON w.id = s.workspace_id
       WHERE m.session_id = ? AND m.turn_id = ? AND m.role = 'user' ORDER BY m.seq LIMIT 1`
    )
    .get(input.sessionId, storedTurnId);
  if (echo) {
    const received = echo.kind === "cloud" ? input.content : toEngineInput(input.content);
    if (echo.origin !== encodeOrigin(origin) || !matchesEcho(echo.id, received, "turn"))
      throw new DifferentTurnMessageError();
  }
  return Promise.resolve({ turnId: storedTurnId });
}

/**
 * Start a turn in a session. Rejects when the turn
 * is not admitted. The same turn id asked again (a caller retrying a send
 * whose answer it lost) answers as the first did, once that one's admission
 * is known: success only for the same request (text and sender), a pending
 * one awaited, a failed one failed; a different request under that id is a
 * conflict. Its state is left as it is.
 */
export async function sendMessage(input: LocalSend, origin?: Origin): Promise<{ turnId: string }> {
  const turnId = input.turnId;
  if (!turnId) return sendMessageOnce(input, origin);
  const previous = previousSend(input, turnId, origin);
  if (previous) return previous;
  const alias =
    input.requestedTurnId && input.requestedTurnId !== turnId ? input.requestedTurnId : undefined;
  const keys = [`${input.sessionId}\0${turnId}`];
  if (alias) keys.push(`${input.sessionId}\0${alias}`);
  // Its text kept as a digest: a send with images would otherwise sit in memory for minutes.
  const request = { content: digest(input.content), origin: encodeOrigin(origin) };
  const db = getDatabase();
  let admissions = admissionsOf.get(db);
  if (!admissions) admissionsOf.set(db, (admissions = new Map()));
  const done = sendMessageOnce(input, origin);
  for (const key of keys) admissions.set(key, { ...request, done });
  // A send that failed was not admitted: a retry runs anew.
  const kept = admissions;
  const drop = () => {
    for (const key of keys) {
      if (kept.get(key)?.done === done) kept.delete(key);
    }
  };
  done.catch(drop);
  setTimeout(drop, ADMISSION_KEPT_MS).unref?.();
  return done;
}

async function sendMessageOnce(
  sent: LocalSend,
  /** Who sent it when not the person: the operator's host passes it; the operation's input never carries one. */
  origin?: Origin
): Promise<{ turnId: string }> {
  // A bot's chat runs on its bot's agent and model whatever the send names, never through a gateway.
  const own = agentService.ownSettings(sent.sessionId);
  const input = own ? { ...sent, ...own, gatewayRevision: undefined } : sent;
  const { sessionId, content, model, agentHarness } = input;
  const permissionMode =
    readPermissionMode(input.permissionMode) ??
    (input.continuesMode ? continuedPermissionMode(sessionId) : undefined);
  if (input.permissionMode !== undefined && permissionMode === undefined) {
    throw new ValidationError("Unsupported permission mode");
  }

  const db = getDatabase();
  const session = getSessionRaw(db, sessionId);

  if (session?.is_hidden) throw new ConflictError("That chat is archived; it takes no messages.");
  // The workspace decides the transport and local cwd before a send changes the chat.
  const workspace = session ? getWorkspaceForMiddleware(db, session.workspace_id) : undefined;
  const isCloud = workspace?.kind === "cloud";
  const { switchFrom } = input;
  if (switchFrom) {
    if (
      origin ||
      own ||
      workspace?.kind !== "worktree" ||
      !session ||
      session.bot_id ||
      session.gateway_revision ||
      input.gatewayRevision ||
      !chatHasStarted(session) ||
      session.agent_harness !== switchFrom ||
      !canSwitchAgent(switchFrom, agentHarness)
    )
      throw new ConflictError(
        "This chat can't switch agents. Check the selected model and try again."
      );
  } else if (session && chatHasStarted(session)) {
    requireSameHarness(session.agent_harness, agentHarness);
  }
  const holder = holdingTurn(sessionId);
  if (holder && holder.phase !== "running")
    throw new ChatBusyError("The agent is starting another turn — wait for it to begin.");
  // Another client can start a cloud turn before this backend receives its events.
  if (
    holder ||
    ((isCloud || switchFrom) && session && ACTIVE_TURN_STATUSES.includes(session.status))
  ) {
    throw new ChatBusyError(
      session?.status === "needs_response" || session?.status === "needs_plan_response"
        ? "The agent is waiting for your response — answer the pending prompt first."
        : "The agent is still working — wait for the current turn to finish."
    );
  }
  if (session) requireChatRoute(sessionId, input.gatewayRevision, session);
  if (isCloud && input.gatewayRevision) throw new ValidationError("Gateways run on this computer.");
  let gateway;
  if (input.gatewayRevision) {
    if (!takesHeldCredential(agentHarness))
      throw new GatewayError("Gateways run Claude Code and Codex on this computer.", "no_route");
    const { ref, revision } = requireRevision(input.gatewayRevision);
    gateway = {
      binding: { ref, revision, format: credentialFormat(agentHarness) },
      execution: { harness: agentHarness, model },
    };
  }
  if ((isCloud || gateway) && input.subscriptionId)
    throw new ValidationError("Subscriptions are for local chats without a gateway.");
  const connected = !isCloud && agentService.isConnected();
  const subscriptionId =
    !connected || gateway
      ? undefined
      : agentService.getSubscriptions().select(
          agentHarness,
          // The stored subscription is the previous agent's.
          switchFrom ? undefined : session,
          input.subscriptionId
        );
  const cwd = workspace && !isCloud ? computeWorkspacePath(workspace) : undefined;

  // AGNT chooses no harness, model or thinking level and refuses a turn that
  // leaves one out. Read all three in the platform's vocabulary here, before
  // every write below, so a send without them is refused in words instead of
  // failing on the socket after the session flipped to working.
  let cloudSelection: CloudTurnSelection | undefined;
  if (isCloud) {
    const read = readCloudTurnSelection({
      harness: agentHarness,
      model,
      thinkingLevel: input.thinkingLevel,
    });
    if (!read.ok) throw new ValidationError(read.message);
    cloudSelection = read.selection;
  } else if (permissionMode === "plan" && !canPlan(agentHarness, workspace?.kind)) {
    throw new ValidationError(`${HARNESSES[agentHarness].label} does not offer plan mode.`);
  }

  // Until the first user echo, message_count is still zero. Check the holder before binding
  // the harness so a second send cannot switch it underneath the first turn.
  if (
    !switchFrom &&
    session &&
    session.message_count === 0 &&
    session.agent_harness !== agentHarness
  ) {
    const result = db
      .prepare(
        `
        UPDATE sessions
        SET agent_harness = ?, updated_at = datetime('now')
        WHERE id = ? AND message_count = 0
      `
      )
      .run(agentHarness, sessionId);

    if (result.changes === 0) {
      const current = getSessionRaw(db, sessionId);
      if (current) requireSameHarness(current.agent_harness, agentHarness);
    } else if (isCloud) {
      // The driver's connect-time harness stamp already ran for this session
      // under its DEFAULT harness: the workspace pipeline pre-opens the socket
      // before any choice is made, and that open socket short-circuits every
      // later `ensureCloudSession`. Restamp the choice now, or discovery keeps
      // listing the session as Claude and the web seeds the wrong agent.
      pushCloudSessionFacts(sessionId, { harness: agentHarness });
    }
  }

  // The window matches its optimistic message to the engine's echo by this id on both transports.
  const turnId = input.turnId ?? uuidv7();
  const sentAt = Date.now();
  const start = isCloud ? undefined : Promise.withResolvers<void>();
  const prior =
    session && ([session.status, session.error_message, session.error_category] as const);
  const setup = start && { controller: new AbortController(), done: start.promise, prior };
  // Nothing awaits between the holder check above and this claim, so no other send can take the chat.
  const requestedTurnId =
    input.requestedTurnId && input.requestedTurnId !== turnId ? input.requestedTurnId : undefined;
  if (setup)
    claimTurn(
      sessionId,
      turnId,
      setup,
      sentAt,
      gateway,
      {
        harness: agentHarness,
        subscriptionId,
        switchFrom,
        model,
        thinkingLevel: input.thinkingLevel,
        permissionMode,
      },
      requestedTurnId
    );
  const working = persistSessionStatus(sessionId, "working");
  if (!working.ok) {
    refuseTurn(sessionId, turnId);
    throw new Error(working.error);
  }
  invalidate(["workspaces", "sessions", "session"], { sessionIds: [sessionId] });

  if (isCloud && cloudSelection) {
    // Cloud lane (its selection was read above, so this is every cloud send).
    // agnt queues overlapping sends instead of rejecting, so the driver
    // enforces deus's one-live-turn contract itself; every throw here fails
    // the write — the same rejection contract as the wire path
    // below, for the same lost-prompt reason.
    // Above the try: the catch's honest revert needs to know which stage the
    // optimistic Waking flip replaced.
    const asleepStage =
      workspace?.init_stage === "paused" || workspace?.init_stage === "stopped"
        ? workspace.init_stage
        : null;
    const latest = asleepStage && workspace ? watchCloudReports(workspace.id) : undefined;
    try {
      // A send WAKES a sleeping sandbox, and its App token expires in an hour
      // — so the wake chip is not the only path that needs a fresh mint.
      // The row alone is not enough: `init_stage` only becomes "paused" once
      // a snapshot lands, so after a backend restart it reads NULL for a
      // sandbox that is genuinely asleep. No open channel = state unknown =
      // refresh. On a live sandbox this stays off the hot path.
      //
      // Both lanes: refreshWorkspaceGithubToken re-mints and rewrites the DO's
      // secret map for inline workspaces (agntCreateWorkspace on the existing
      // id) and re-upserts the environment-scoped secret for named ones.
      if (asleepStage && workspace) {
        // The wake takes tens of seconds (mint + reprovision/resume) and the
        // real agnt state frames only start once the workspace DO picks the
        // turn up — announce NOW so the send is never met with silence. The
        // chip flips to "Waking" (init_stage resuming) and the chat shows the
        // env line immediately; real frames replace both within seconds.
        setCloudWakeStage(workspace.id, "resuming");
        announceCloudEnv(workspace.id, sessionId, {
          status: "resuming",
          step: asleepStage === "stopped" ? "Restarting sandbox" : "Waking sandbox",
        });
      }
      if (!hasLiveCloudSession(sessionId) || asleepStage) {
        await refreshWorkspaceGithubToken(workspace);
      }
      // permissionMode/maxTurns/additionalDirectories/resume have no cloud
      // channel equivalent (permissions auto-allow like the local policy;
      // resume is agnt-internal) — the harness, model and thinking DO travel.
      await startCloudTurn(sessionId, turnId, content, cloudSelection);
    } catch (err) {
      // A report can confirm resuming. A wake on another device can clear it without a report.
      if (asleepStage && workspace && !latest?.() && rollbackSendWake(workspace.id, asleepStage)) {
        announceCloudEnv(workspace.id, sessionId, {
          status: asleepStage,
          reason: "wake failed — try again",
        });
      }
      if (!holdingTurn(sessionId)) {
        const error = startError(err);
        persistSessionStatus(sessionId, "error", error.message, error.category);
        invalidate(["workspaces", "sessions", "session"], { sessionIds: [sessionId] });
      }
      throw err;
    }
  } else if (setup) {
    try {
      if (!connected) throw new AgentServerDisconnectedError();
      if (!cwd) throw new ConflictError("Session has no resolvable workspace");
      const deliveredContent = hasPastedTextTag(content)
        ? await materializeLocalChatPastedTexts(content, cwd)
        : content;
      setup.controller.signal.throwIfAborted();
      const ack = await agentService.startTurn(sessionId, turnId, agentHarness, deliveredContent, {
        cwd,
        signal: setup.controller.signal,
        model,
        thinkingLevel: readThinkingLevel(input.thinkingLevel),
        permissionMode,
        resume: switchFrom ? undefined : session?.agent_session_id || undefined,
        ...(origin ? { origin } : {}),
      });
      if (ack?.terminal) {
        releaseTurn(sessionId, turnId, { type: "deduplicated", terminal: ack.terminal });
        turnNotices().queue(sessionId, { type: "deduplicated", turnId });
        return { turnId };
      }
      admitTurn(sessionId, turnId);
    } catch (err) {
      if (setup.controller.signal.aborted && err === setup.controller.signal.reason) {
        if (err === STEER_READ) releaseTurn(sessionId, turnId, { type: "withdrawn" });
        throw err;
      }
      if (err instanceof WireRequestError && err.code === WIRE_ERROR_CODES.turnActive) {
        const winner = refusalData(err, "turnActive")?.turnId;
        const end = competingEnd(sessionId, winner);
        // The competing engine turn supplies its own end, including when it beat the busy answer.
        if (refuseTurn(sessionId, turnId) && end) turnNotices().queue(sessionId, end);
        throw new ChatBusyError(
          "The agent is still working — wait for the current turn to finish.",
          winner
        );
      }
      // A refused switch left the previous agent's conversation intact.
      refuseTurn(sessionId, turnId, switchFrom ? undefined : startError(err));
      throw err;
    } finally {
      start.resolve();
    }
  }

  // The sidebar orders by this date, and checkout cleanup skips a workspace once it has a prompt.
  // A refused send must leave the previous date in place.
  if (persistLastUserMessageAt(sessionId, new Date(sentAt).toISOString()).ok)
    invalidate(["workspaces", "sessions"], { sessionIds: [sessionId] });

  return { turnId };
}

// ---- stopSession ----

export async function stopSession(
  { sessionId }: ParsedInputOf<typeof api.stopSession>,
  /** Who stops it, kept on the turn so a reader can say who did. */
  by: Origin = { kind: "person" }
): Promise<{ unconfirmed: boolean }> {
  if (!getSessionRaw(getDatabase(), sessionId)) throw new NotFoundError("Session not found");

  const turn = holdingTurn(sessionId);
  const answer = askStop(sessionId, by);
  const turnId = turn?.turnId;
  if (turn?.setup) {
    const { setup } = turn;
    if (turn.phase === "preparing") {
      setup.controller.abort(new ConflictError("Stopped before it started."));
      releaseTurn(sessionId, turn.turnId, { type: "cancelled" });
    }
    // Once on the wire, the start can still succeed. Only cancel it if it survives the answer.
    await setup.done;
    if (holdingTurn(sessionId) !== turn) return answer({ outcome: "released" });
  }
  let result: Awaited<ReturnType<typeof agentService.stopSession>> | undefined;
  try {
    if (isCloudSession(sessionId)) result = await cancelCloudTurn(sessionId, turnId);
    else if (agentService.isConnected())
      result = await agentService.stopSession({ sessionId, turnId });
  } catch (err) {
    console.error("[CommandHandler] Could not stop the turn:", err);
  }
  return answer(result);
}

function startError(err: unknown) {
  if (err instanceof GatewayError || err instanceof ConflictError || err instanceof ValidationError)
    return { message: err.message, category: "invalid_request" };
  const message =
    err instanceof WireRequestError
      ? err.message || "Agent rejected the message"
      : `Agent server communication failed: ${err instanceof Error ? err.message : String(err)}`;
  return { message, category: "internal" };
}
