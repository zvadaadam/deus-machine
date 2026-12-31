import { canRetryInNewChat, canRetry, chatHasStarted } from "@shared/session";
import { modelValue } from "@shared/models";
import { workspaceLink } from "@shared/workspace-link";
import { knownHarness } from "@shared/harnesses";
import { inputToText, type Origin } from "@zvada/agent-server/protocol";
import type * as api from "@shared/api/sessions";
import type { ParsedInputOf } from "@shared/api/op";
import { hasPastedTextTag } from "@shared/pasted-text";
import { uuidv7 } from "@shared/lib/uuid";
import { match } from "ts-pattern";
import {
  createChat,
  getSessionRaw,
  getWorkspaceForMiddleware,
  recentTurns,
  rename,
  type SessionRow,
} from "../../db";
import { getDatabase } from "../../lib/database";
import { computeWorkspacePath } from "../../middleware/workspace-loader";
import { materializeLocalChatPastedTexts } from "../pasted-text";
import {
  AgentServerDisconnectedError,
  AppError,
  ChatBusyError,
  ConflictError,
  DifferentTurnMessageError,
  NotFoundError,
  ValidationError,
} from "../../lib/errors";
import { invalidate, onInvalidate } from "../query-engine";
import { getSetting } from "../settings.service";
import { toEngineInput } from "./run-config";
import { getSubscriptions, isConnected, steerTurn } from "./service";
import { chatMoves, terminalLogin } from "@shared/subscriptions";
import { holdingTurn, competingEnd, setupStop, type TurnNotice } from "./chat-turn";
import { persistSessionStatus } from "./persistence";
import { continuedPermissionMode, continuedSettings } from "./turn-settings";
import {
  type LocalSend,
  previousSend,
  requireSameHarness,
  requireChatRoute,
  retryReadSteer,
  sendMessage,
  withdrawSteerRetry,
} from "./turns";
import {
  ChatQueue,
  QueueLimitError,
  type ConsumedHook,
  type Placement,
  type QueueOptions,
  type QueueRow,
  type QueuedMessage,
  type RowSummary,
  type SteerReceipt,
} from "./chat-queue";

export { QueueLimitError };

type Input = ParsedInputOf<typeof api.sendMessage>;
type LocalChat = Pick<
  SessionRow,
  | "status"
  | "agent_harness"
  | "message_count"
  | "last_user_message_at"
  | "gateway_revision"
  | "subscription_id"
  | "error_category"
  | "agent_session_id"
>;

const MINUTE = 60_000;

const queues = new Map<string, ChatQueue>();
let unwatch: (() => void) | undefined;
let clock: NodeJS.Timeout | undefined;
let generation = 0;

function runConsumed(hooks: readonly ConsumedHook[]) {
  for (const hook of hooks) {
    try {
      hook();
    } catch (error) {
      console.warn("[Queue] Consumed tracker hook failed:", error);
    }
  }
}

const OPEN_LOCAL = `FROM sessions s JOIN workspaces w ON w.id = s.workspace_id
  WHERE w.kind = 'worktree' AND w.state != 'archived' AND s.is_hidden = 0`;

function localChat(id: string) {
  const sql = `SELECT s.status, s.agent_harness, s.message_count, s.last_user_message_at,
    s.gateway_revision, s.subscription_id, s.error_category, s.agent_session_id ${OPEN_LOCAL} AND s.id = ?`;
  return getDatabase().prepare<[string], LocalChat>(sql).get(id);
}

function summarize(content: string): RowSummary {
  const input = toEngineInput(content);
  return {
    text: inputToText(input),
    images: typeof input === "string" ? 0 : input.filter((p) => p.type === "image").length,
  };
}

function watchResets() {
  clearTimeout(clock);
  const due = Math.min(...Array.from(queues.values(), (q) => q.continueDueAt(MINUTE)));
  clock = Number.isFinite(due)
    ? setTimeout(checkResets, Math.min(MINUTE, Math.max(0, due - Date.now()))).unref()
    : undefined;
}

function checkResets() {
  const now = Date.now();
  for (const q of queues.values()) {
    const hold = q.currentHold;
    if (hold?.reason === "limit" && q.continueDueAt(MINUTE) <= now) {
      void continueLimited(q, hold.turnId).catch((error) =>
        console.warn("[Queue] Could not continue the chat:", error)
      );
    }
  }
  watchResets();
}

function notify(sessionIds: string[]) {
  watchResets();
  if (!queues.size) {
    unwatch?.();
    unwatch = undefined;
  }
  invalidate(["queuedMessages"], { sessionIds });
}

function changed(q: ChatQueue) {
  if (queues.get(q.sessionId) !== q) return;
  if (!q.reconcile(holdingTurn(q.sessionId)?.turnId)) {
    queues.delete(q.sessionId);
  }
  notify([q.sessionId]);
}

function clearHold(q: ChatQueue) {
  q.clearHold();
  changed(q);
}

function queueFor(sessionId: string): ChatQueue {
  const existing = queues.get(sessionId);
  if (existing) return existing;
  const q = new ChatQueue(sessionId);
  queues.set(sessionId, q);
  // Archive, hide and delete publish a changed list. A turn's scoped updates
  // cannot remove a chat. Check all held queues in one read on list changes.
  unwatch ??= onInvalidate((resources, ctx) => {
    if (!(resources.includes("workspaces") || resources.includes("sessions"))) return;
    if (ctx?.sessionIds?.length) {
      for (const id of ctx.sessionIds) {
        const held = queues.get(id);
        if (
          held?.currentHold?.reason === "limit" &&
          (holdingTurn(id) || localChat(id)?.error_category !== "usage_limit")
        ) {
          clearHold(held);
        }
      }
      return;
    }
    const gone = getDatabase()
      .prepare<[string], { id: string }>(
        `SELECT value AS id FROM json_each(?) WHERE NOT EXISTS (SELECT 1 ${OPEN_LOCAL} AND s.id = value)`
      )
      .all(JSON.stringify([...queues.keys()]));
    if (!gone.length) return;
    for (const { id } of gone) discardQueue(id);
    notify(gone.map(({ id }) => id));
  });
  return q;
}

function discardQueue(id: string) {
  const queue = queues.get(id);
  queues.delete(id);
  if (queue) runConsumed(queue.discard());
}

/** Tear down in-memory queue state and timers on engine shutdown without deleting durable trackers. */
export function resetQueues() {
  generation += 1;
  clearTimeout(clock);
  clock = undefined;
  unwatch?.();
  unwatch = undefined;
  for (const queue of queues.values()) queue.reset();
  queues.clear();
}

function checkQueueRoute(chat: LocalChat, input: Input) {
  const holder = holdingTurn(input.sessionId);
  if (holder?.requested?.switchFrom && holder.phase !== "running")
    throw new ConflictError("Wait for the agent switch to finish.");
  // The first turn binds the harness before its user echo increments the message count.
  if (chatHasStarted(chat) || holder) requireSameHarness(chat.agent_harness, input.agentHarness);
  requireChatRoute(input.sessionId, input.gatewayRevision);
  if (input.gatewayRevision && input.subscriptionId)
    throw new ValidationError("Gateway chats do not use subscriptions.");
  if (!input.gatewayRevision && isConnected())
    getSubscriptions().select(
      input.agentHarness,
      chat,
      input.subscriptionId,
      holdingTurn(input.sessionId)?.requested?.subscriptionId
    );
}

/** The usage-limit hold a turn left, while the queue still holds for that turn. */
export function limitHoldOf(sessionId: string, turnId: string) {
  return queues.get(sessionId)?.limitHoldFor(turnId);
}

export function queuedMessages(sessionId: string): api.QueuedMessages {
  return queues.get(sessionId)?.snapshot() ?? { paused: null, items: [] };
}

function waitForWinner(q: ChatQueue, { competingTurnId }: ChatBusyError) {
  if (competingTurnId && competingEnd(q.sessionId, competingTurnId)) return true;
  q.markBusy(competingTurnId);
  return false;
}

// A busy head waits for the named end, engine-confirmed absence, or Resume.
async function drain(q: ChatQueue | undefined, retryBusy = false) {
  if (!q) return;
  if (retryBusy && q.clearBusy()) changed(q);
  const head = q.nextReady();
  if (!head) return;
  if (!localChat(q.sessionId)) {
    discardQueue(q.sessionId);
    notify([q.sessionId]);
    return;
  }
  if (holdingTurn(q.sessionId)) return;
  const { turnId, requestedTurnId } = q.beginSend(head, uuidv7);
  const admission = sendMessage({ ...head.message, turnId, requestedTurnId }, head.origin);
  changed(q);
  try {
    await admission;
    return { item: head, turnId };
  } catch (error) {
    if (holdingTurn(q.sessionId)?.turnId === turnId) return;
    const busy = error instanceof ChatBusyError;
    const reason = busy
      ? undefined
      : error instanceof AppError
        ? error.message
        : "Could not send this queued message.";
    if (queues.get(q.sessionId) !== q) return;
    const returned = q.returnHead(turnId, busy, reason);
    runConsumed(returned.consumed);
    if (!returned.returned) {
      if (returned.reasonUpdated) changed(q);
      return;
    }
    if (!busy) q.interrupt(turnId, "failure");
    // The competing turn may already have ended while this attempt held the head.
    const winnerEnded = busy && waitForWinner(q, error);
    changed(q);
    if (winnerEnded) void drain(q);
  }
}

function alreadyQueued({ sessionId, turnId, content }: QueuedMessage, origin?: Origin) {
  return queues.get(sessionId)?.findDuplicate(turnId, content, origin);
}

function append(
  message: QueuedMessage,
  origin: Origin | undefined,
  chat: LocalChat,
  start = true,
  options?: QueueOptions
) {
  checkQueueRoute(chat, message);
  const q = queueFor(message.sessionId);
  const { position, inserted } = q.enqueue(message, summarize(message.content), origin, options);
  if (!inserted) return position;
  changed(q);
  if (start) void drain(q);
  return position;
}

/** The operator commits a row at its access check. Only the drain starts it. */
export async function enqueueMessage(
  message: QueuedMessage,
  origin: Origin,
  options?: QueueOptions
) {
  const { sessionId, turnId } = message;
  const queued = alreadyQueued(message, origin);
  if (queued) return { position: queued.position };
  const previous = previousSend(message, turnId, origin);
  if (previous) return previous.then(() => ({}));
  const chat = localChat(sessionId);
  if (!chat) throw new NotFoundError("That chat is gone.");
  return { position: append(message, origin, chat, true, options) };
}

export function isSendPending(sessionId: string, turnId: string) {
  const holder = holdingTurn(sessionId);
  return (
    holder?.turnId === turnId ||
    holder?.requestedTurnId === turnId ||
    queues.get(sessionId)?.hasTurn(turnId) === true
  );
}

export async function sendOrQueue(input: LocalSend) {
  const { sessionId } = input;
  let chat = localChat(sessionId);
  // Never queue a change of agent or strand messages addressed to the previous one.
  if (input.switchFrom) {
    const previous = input.turnId && previousSend(input, input.turnId);
    if (previous) return previous;
    if (!chat || queues.get(sessionId)?.length)
      throw new ConflictError("Switch agents in an open local chat with no queued messages.");
    return sendMessage(input);
  }
  if (!chat) return sendMessage(input);
  const message = { ...input, turnId: input.turnId ?? uuidv7() };
  const queued = { turnId: message.turnId, queued: true as const };
  if (alreadyQueued(message)) return queued;
  const queue = queues.get(sessionId);
  const behind = queue?.hasUnheldWaiting() ?? false;
  const admission =
    behind || holdingTurn(sessionId) ? previousSend(message, message.turnId) : sendMessage(message);
  let start = !behind;
  if (admission) {
    try {
      return await admission;
    } catch (error) {
      if (!(error instanceof ChatBusyError)) throw error;
      chat = localChat(sessionId);
      if (!chat) throw error;
      if (alreadyQueued(message)) return queued;
      start = waitForWinner(queueFor(sessionId), error);
    }
  }
  append(message, undefined, chat, start);
  return queued;
}

type SteerResult = { outcome: "steered" | "queued" | "sent" | "unconfirmed" };

function canSteer(
  q: ChatQueue,
  chat: LocalChat,
  turnId: string | undefined,
  subscriptionId?: string
): turnId is string {
  if (turnId === undefined || q.isAnswered(turnId) || chat.status === "error") return false;
  const turn = holdingTurn(q.sessionId);
  return (
    turn?.turnId === turnId &&
    turn.phase !== "preparing" &&
    (!subscriptionId || turn.requested?.subscriptionId === subscriptionId)
  );
}

function waitingOnCard(chat: LocalChat, sessionId: string, turnId?: string) {
  const owner = holdingTurn(sessionId);
  if (!owner || (turnId !== undefined && turnId !== owner.turnId)) return;
  if (chat.status === "needs_response") return "question";
  if (chat.status === "needs_plan_response") return "plan";
}

/** A receipt belongs to its named turn. The row stays in its slot while the wire answers. */
function steerInto(
  q: ChatQueue,
  item: QueueRow,
  chat: LocalChat,
  turnId: string,
  unread: Placement
) {
  const id = item.ownTurn ? item.message.turnId : uuidv7();
  const live = q.beginSteer(item, turnId, unread, id);
  changed(q);
  void admit().then(live.answer.resolve, live.answer.reject);
  return live.answer.promise;

  async function admit(): Promise<SteerReceipt> {
    let delivered = item.message.content;
    if (hasPastedTextTag(delivered)) {
      try {
        const db = getDatabase();
        const session = getSessionRaw(db, q.sessionId);
        const workspace = session ? getWorkspaceForMiddleware(db, session.workspace_id) : undefined;
        const cwd =
          workspace && workspace.kind !== "cloud" ? computeWorkspacePath(workspace) : undefined;
        delivered = await materializeLocalChatPastedTexts(delivered, cwd);
      } catch (error) {
        const rolled = q.rollbackSteer(item, live);
        runConsumed(rolled.consumed);
        if (rolled.rolledBack) changed(q);
        throw error;
      }
      // The turn may have ended, opened a card, been stopped, or the chat archived while materializing pastes.
      if (item.phase !== live) return live.answer.promise;
      if (queues.get(q.sessionId) !== q) return "queued";
      const current = localChat(q.sessionId);
      const card = current ? waitingOnCard(current, q.sessionId, turnId) : undefined;
      if (!current || card || !canSteer(q, current, turnId, item.message.subscriptionId)) {
        if (q.refuseSteer(item, live)) {
          if (card && item.ownTurn) q.reappend(item);
          changed(q);
        }
        return card ?? "refused";
      }
    }
    const result = await steerTurn(chat.agent_harness, {
      sessionId: q.sessionId,
      turnId,
      steerId: id,
      input: toEngineInput(delivered),
      ...(item.origin && { origin: item.origin }),
    }).catch((error: unknown) => {
      const deterministic =
        error instanceof DifferentTurnMessageError ||
        error instanceof AgentServerDisconnectedError ||
        error instanceof ValidationError;
      if (deterministic) {
        const rolled = q.rollbackSteer(item, live);
        runConsumed(rolled.consumed);
        if (rolled.rolledBack) {
          changed(q);
          throw error;
        }
      }
    });
    if (item.phase !== live) return live.answer.promise;
    if (queues.get(q.sessionId) !== q) return "queued";
    if (!result) return "unconfirmed";
    if (result.outcome === "steered") return "acknowledged";
    if (q.refuseSteer(item, live)) changed(q);
    return "refused";
  }
}

function freshOutcome(receipt: SteerReceipt): SteerResult {
  if (receipt === "unconfirmed") return { outcome: receipt };
  return { outcome: receipt === "acknowledged" || receipt === "read" ? "steered" : "queued" };
}

export async function steerMessage(
  { turnId, ...input }: ParsedInputOf<typeof api.steerMessage>,
  origin?: Origin,
  steerId?: string
): Promise<SteerResult> {
  const { sessionId } = input;
  const chat = localChat(sessionId);
  const message = { ...input, turnId: steerId ?? uuidv7() };
  if (steerId !== undefined) {
    const held = alreadyQueued(message, origin)?.row;
    if (held) {
      if (held.ownTurn && held.steerRef && held.steerRef.turnId !== turnId)
        throw new DifferentTurnMessageError();
      const live =
        held.phase.state === "steering" && held.phase.id === steerId ? held.phase : undefined;
      return freshOutcome(live ? await live.answer.promise : "queued");
    }
    const sent = previousSend(message, steerId, origin);
    if (sent) return sent.then(() => ({ outcome: "queued" }) as const);
    const read = retryReadSteer({ ...input, turnId }, steerId, origin);
    if (read) {
      await read;
      return { outcome: "steered" };
    }
    // Removing a row removes the id a later retry could match. Once the host answers,
    // an RPC timeout at the caller does not make the package retry.
  }
  if (!chat) {
    await sendMessage(steerId === undefined ? input : message, origin);
    return { outcome: "sent" };
  }
  checkQueueRoute(chat, input);
  const q = queueFor(sessionId);
  const item = q.createRow(message, summarize(message.content), origin, true);
  const onCard = Boolean(waitingOnCard(chat, sessionId, turnId));
  q.insertFreshSteer(item, turnId, onCard);
  if (onCard) {
    changed(q);
    return { outcome: "queued" };
  }
  if (canSteer(q, chat, turnId, item.message.subscriptionId)) {
    const receipt = await steerInto(q, item, chat, turnId, "front");
    if (receipt !== "refused") return freshOutcome(receipt);
  } else changed(q);
  return { outcome: (await drain(q))?.item === item ? "sent" : "queued" };
}

export async function steerQueuedMessage(
  sessionId: string,
  id: string,
  turnId: string | undefined,
  fallback: Placement
) {
  const q = queues.get(sessionId);
  const item = q?.row(id);
  if (!q || !item || item.phase.state === "sending") return "gone";
  if (item.phase.state === "steering") return item.phase.answer.promise;
  const { ownTurn } = item;
  const chat = localChat(sessionId);
  if (!chat) return "gone";
  checkQueueRoute(chat, item.message);
  let waiting: "queued" | "own_turn" | "refused" = ownTurn ? "own_turn" : "queued";
  const card = waitingOnCard(chat, sessionId, turnId);
  if (card) return ownTurn ? "own_turn" : card;
  if (!ownTurn && !item.held && canSteer(q, chat, turnId, item.message.subscriptionId)) {
    const receipt = await steerInto(q, item, chat, turnId, fallback);
    if (receipt !== "refused") return receipt;
    waiting = "refused";
  }
  // The window arrow puts an untaken row first. An agent's send_now keeps its place.
  if (fallback === "front" && q.waitingRow(id) === item && !item.held) {
    q.putFirst([item]);
    changed(q);
  }
  return (await drain(q))?.item === item ? "sent" : waiting;
}

export function queuedMessage(sessionId: string, id: string) {
  const item = queues.get(sessionId)?.waitingRow(id);
  return { content: item?.message.content ?? null };
}

export function moveQueuedMessage(sessionId: string, id: string, before: string | null) {
  const q = queues.get(sessionId);
  if (!q?.move(id, before)) return { moved: false };
  changed(q);
  return { moved: true };
}

export function removeQueuedMessage(sessionId: string, id: string) {
  const q = queues.get(sessionId);
  if (!q) return { removed: false };
  const result = q.removeWaiting(id);
  runConsumed(result.consumed);
  if (!result.removed) return { removed: false };
  changed(q);
  return { removed: true };
}

const sendContinue = (sessionId: string, subscriptionId?: string) =>
  sendMessage({ sessionId, content: "Continue.", ...continuedSettings(sessionId), subscriptionId });

async function continueLimited(q: ChatQueue, turnId: string, subscriptionId?: string) {
  const id = q.sessionId;
  const runGeneration = generation;
  const currentHold = q.currentHold;
  const hold =
    currentHold?.reason === "limit" && currentHold.turnId === turnId ? currentHold : undefined;
  const heldRows = q.heldRowsSnapshot();
  const chat = localChat(id);
  if (chat?.status !== "error" || chat.error_category !== "usage_limit" || holdingTurn(id)) {
    clearHold(q);
    return;
  }
  if (recentTurns(getDatabase(), id, 1)[0]?.turnId !== turnId) {
    clearHold(q);
    return;
  }
  if (!q.length && !knownHarness(chat.agent_harness)) {
    clearHold(q);
    return;
  }
  const priorSession = getSessionRaw(getDatabase(), id);
  const stopBefore = setupStop(id);
  const restore = () => {
    if (
      runGeneration !== generation ||
      (!hold && !subscriptionId) ||
      holdingTurn(id) ||
      setupStop(id) !== stopBefore
    )
      return;
    const current = localChat(id);
    if (!current || recentTurns(getDatabase(), id, 1)[0]?.turnId !== turnId) return;
    const existing = queues.get(id);
    if (existing?.currentHold?.reason === "stopped") return;
    if (priorSession && current.error_category !== "usage_limit") {
      persistSessionStatus(
        id,
        priorSession.status,
        priorSession.error_message,
        priorSession.error_category
      );
      invalidate(["workspaces", "sessions", "session"], { sessionIds: [id] });
    }
    if (!hold) return;
    const target = existing ?? queueFor(id);
    target.restoreLimitHold(hold, heldRows);
    changed(target);
  };
  if (!isConnected()) {
    restore();
    throw new AgentServerDisconnectedError();
  }
  if (q.length) {
    // A held head is the continuation. Explicitly picked later accounts stay put.
    // Rebind before drain: a fast echo can start the next row before the ack.
    const changedRows = new Map<QueuedMessage, string | undefined>();
    if (subscriptionId) {
      const prior = chat.subscription_id ?? terminalLogin("codex-app-server");
      for (const { message } of heldRows) {
        if (changedRows.size && message.subscriptionId !== prior) continue;
        changedRows.set(message, message.subscriptionId);
        message.subscriptionId = subscriptionId;
      }
    }
    clearHold(q);
    const started = await drain(q, true);
    if (!started) {
      for (const [message, previous] of changedRows) message.subscriptionId = previous;
      restore();
    }
    return started;
  }
  try {
    const started = await sendContinue(id, subscriptionId);
    if (q.currentHold === hold) clearHold(q);
    return started;
  } catch (error) {
    restore();
    throw error;
  }
}

/** A card authorizes one new turn on the chosen account, never an automatic retry. */
export async function continueOnSubscription(sessionId: string, id: string, turnId?: string) {
  const chat = localChat(sessionId);
  const [last] = recentTurns(getDatabase(), sessionId, 1);
  const q = queues.get(sessionId);
  const hold = q?.currentHold;
  if (
    !chat ||
    chat.gateway_revision ||
    holdingTurn(sessionId) ||
    chat.status !== "error" ||
    chat.error_category !== "usage_limit" ||
    last?.stopReason !== "error" ||
    (turnId && last.turnId !== turnId) ||
    (hold && (hold.reason !== "limit" || hold.turnId !== last.turnId))
  )
    throw new ConflictError("This chat is no longer waiting at that usage limit.");
  const harness = knownHarness(chat.agent_harness);
  if (!harness || !chatMoves(harness, chat.subscription_id))
    throw new ConflictError("Open a new chat to continue on another subscription.");
  getSubscriptions().requireAlternative(harness, chat, id, continuedSettings(sessionId).model);
  const started = await continueLimited(q ?? new ChatQueue(sessionId), last.turnId, id);
  if (!started)
    throw new ConflictError("The continuation did not start. Check the queued message.");
  return {};
}

export async function resumeQueuedMessages(sessionId: string, by?: Origin) {
  const q = queues.get(sessionId);
  if (!q) return { outcome: "open" } as const;
  return match(q.checkResume(by, Date.now()))
    .with({ action: "open" }, () => ({ outcome: "open" }) as const)
    .with({ action: "person_only" }, () => ({ outcome: "person_only" }) as const)
    .with({ action: "before_reset" }, () => ({ outcome: "before_reset" }) as const)
    .with({ action: "continue_limit" }, async ({ turnId }) => ({
      outcome: "resumed" as const,
      turnId: (await continueLimited(q, turnId))?.turnId,
    }))
    .with({ action: "drain" }, async ({ retryBusy }) => {
      clearHold(q);
      return { outcome: "resumed" as const, turnId: (await drain(q, retryBusy))?.turnId };
    })
    .exhaustive();
}

/** The person's Resume or Retry. A failed turn with nothing queued leaves no hold to release. */
export async function resumeOrRetry(sessionId: string) {
  const { outcome } = await resumeQueuedMessages(sessionId);
  if (outcome !== "open" || queues.get(sessionId)?.length || holdingTurn(sessionId)) return;
  const chat = localChat(sessionId);
  const [latest] = recentTurns(getDatabase(), sessionId, 1);
  if (chat && canRetry(chat, latest)) await sendContinue(sessionId);
}

/**
 * A new chat takes over a failed turn with the chat's name, agent, model, thinking and mode. Its agent
 * reads the failed chat itself. The message goes through the new chat's queue, so one that
 * cannot start waits there with its reason.
 */
export function retryInNewChat(sessionId: string, subscriptionId?: string) {
  const db = getDatabase();
  const failed = localChat(sessionId) && getSessionRaw(db, sessionId);
  const [latest] = recentTurns(db, sessionId, 1);
  const atLimit =
    subscriptionId &&
    failed?.status === "error" &&
    failed.error_category === "usage_limit" &&
    !failed.bot_id &&
    latest?.stopReason === "error";
  if (!failed || holdingTurn(sessionId) || (!atLimit && !canRetryInNewChat(failed, latest)))
    throw new ConflictError("This chat has no failed turn to retry.");
  const { workspace_id: workspaceId } = failed;
  const settings = {
    ...continuedSettings(sessionId),
    permissionMode: continuedPermissionMode(sessionId),
    subscriptionId: subscriptionId ?? failed.subscription_id ?? undefined,
  };
  if (settings.subscriptionId) {
    if (settings.gatewayRevision)
      throw new ConflictError("Gateway chats do not use subscriptions.");
    if (atLimit)
      getSubscriptions().requireAlternative(
        settings.agentHarness,
        failed,
        settings.subscriptionId,
        settings.model
      );
    else getSubscriptions().select(settings.agentHarness, undefined, settings.subscriptionId);
  }
  const id = db.transaction(() => {
    const chat = createChat(db, workspaceId, { harness: settings.agentHarness, select: true });
    if (failed.title) rename(db, "sessions", chat, failed.title);
    return chat;
  })();
  invalidate(["workspaces", "sessions"]);
  const content = `Continue the work from ${workspaceLink({ workspaceId, sessionId })}, which stopped with an error.

Read that chat with read_session first: what was asked, what is done and what is left. Its file changes are in this workspace. Then go on from where it stopped.`;
  append({ sessionId: id, turnId: uuidv7(), content, ...settings }, undefined, localChat(id)!);
  const original = queues.get(sessionId);
  if (atLimit && original?.setLimitContinues(false)) changed(original);
  const { agentHarness, model, gatewayRevision, thinkingLevel, permissionMode } = settings;
  return {
    sessionId: id,
    model: model && modelValue(agentHarness, model, gatewayRevision),
    thinkingLevel,
    planMode: permissionMode === "plan",
  };
}

export function continueAfterLimit(sessionId: string, on: boolean) {
  const q = queues.get(sessionId);
  const hold = q?.currentHold;
  if (!q || hold?.reason !== "limit" || hold.limit.resetsAt === undefined)
    throw new ConflictError("This chat has no reported reset time.");
  if (on && hold.limit.resetsAt <= Date.now())
    return continueLimited(q, hold.turnId).then(() => ({}));
  q.setLimitContinues(on);
  changed(q);
  return {};
}

export function userEcho(sessionId: string, turnId: string, steerId?: string) {
  const q = queues.get(sessionId);
  if (!q) return;
  const { matched, withdrawTurnId, consumed } = q.consumeEcho(turnId, steerId);
  runConsumed(consumed);
  if (!matched) return;
  if (withdrawTurnId) {
    void withdrawSteerRetry(sessionId, withdrawTurnId).then((withdrawn) => {
      if (withdrawn) void drain(q);
    });
  }
  changed(q);
}

export function recoverSteers(id: string, turnId: string, missingHead = false) {
  const q = queues.get(id);
  if (!q) return;
  const { kept, consumed } = q.recoverSteers(turnId, missingHead);
  runConsumed(consumed);
  return kept;
}

/** A live turn can still echo. Once it is gone, return its unread steers to the queue. */
export function onTurnNotice(id: string, event: TurnNotice) {
  if (event.type === "engine_idle") return void drain(queues.get(id), true);
  if (event.type === "deduplicated") {
    const q = queues.get(id);
    if (!q) return;
    const removed = q.removeBySentTurn(event.turnId);
    runConsumed(removed.consumed);
    const clearedBusy = q.clearBusyFor(event.turnId);
    if (removed.removed || clearedBusy) changed(q);
    void drain(q, clearedBusy);
    return;
  }
  const keepEmpty =
    event.type === "end" ? event.held && event.limit : event.type === "stop" || !event.gone;
  const q = queues.get(id) ?? (keepEmpty && localChat(id) ? queueFor(id) : undefined);
  if (!q) return;
  if (event.type === "stop") {
    q.stop(event.turnId, event.by);
    changed(q);
    return;
  }
  const gone = event.type === "end" || event.gone;
  const turnId = event.turnId;
  if (gone && turnId) {
    const recovered = q.recoverSteers(turnId);
    runConsumed(recovered.consumed);
  }
  const missingHead = gone && turnId !== undefined ? q.returnHead(turnId) : undefined;
  if (missingHead) runConsumed(missingHead.consumed);
  const missingEcho = missingHead?.returned === true;
  if (event.type === "interrupted") q.interrupt(turnId, event.cause, event.by);
  else if (event.held && event.limit) {
    q.setLimitHold(event.turnId, event.limit, getSetting("continue_after_usage_limit") === true);
  } else if (event.held || missingEcho) {
    if (event.cancelled) q.interrupt(turnId, "cancelled", event.by);
    else if (missingEcho || event.outcome?.status === "error") q.interrupt(turnId, "failure");
  }
  changed(q);
  const winnerEnded = event.type === "end" && q.matchesBusy(event.turnId);
  if (winnerEnded || (event.type === "end" ? event.outcome : gone)) void drain(q, winnerEnded);
}
