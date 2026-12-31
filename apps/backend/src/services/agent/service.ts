// Composition root for agent-server communication, initialized once at startup by server.ts.
//
//   turns and queue → service
//                       ├── client         (AgentLink to the in-process engine)
//                       ├── event-handler  (persistence and WebSocket events)
//                       ├── queue          (turn notices and user echoes)
//                       ├── run-config     (turn parameters)
//                       └── tool-relay     (questions and plans for the window)
//
// init connects the four turn notices when it creates the event handler, including on an agentless host.

import type { ThinkingLevel } from "@shared/protocol";
import type { AgentHarness } from "@shared/enums";
import { HARNESSES, LOCAL_HARNESSES } from "@shared/harnesses";
import { WireRequestError } from "@zvada/agent-server/client";
import type { HostToolSource } from "@zvada/agent-server/core";
import { echoMessageId, WIRE_ERROR_CODES } from "@zvada/agent-server/protocol";
import type {
  ElicitationOutcome,
  ElicitationRequestedEvent,
  PermissionOutcome,
  PermissionRequestedEvent,
  TurnCancelResult,
  TurnStartResult,
  TurnSteerParams,
} from "@zvada/agent-server/protocol";
import {
  allowOnce,
  askableQuestions,
  cardOutcome,
  cardQuestions,
  isPlanRequest,
  planAnswer,
} from "@shared/agent-asks";
import { isUnknownEvent } from "@shared/protocol-types";
import { hasAgentMessages } from "./agent-messages";
import { prepareGatewayTurn } from "../gateways/turn";
import { requireRevision } from "../gateways/connections";
import {
  holdingTurn,
  lastTurn,
  wireTurn,
  forgetChatTurns,
  connectTurnNotices,
  tellWatch,
  type TurnWatch,
} from "./chat-turn";
import { onTurnNotice, recoverSteers, resetQueues, userEcho } from "./queue";
import { AgentLink } from "./client";
import { LocalAgents } from "./local-agents";
import { Subscriptions } from "./subscriptions";
import { initCloudDriver, shutdownCloudDriver } from "./cloud/driver";
import { createAgentEventHandler, type AgentEventHandler } from "./event-handler";
import { forgetTurnContext, fromEngine, recentChatText } from "./turn-context";
import { forgetTitleAttempts, nameChat, titleCompletion } from "./titles";
import {
  buildTurnStartParams,
  toEngineInput,
  withoutImageParts,
  type DeusTurnOptions,
} from "./run-config";
import { toolRequests } from "@shared/api/sessions";
import { cancelSessionRelays, isPrompt, pendingFor, relay } from "./tool-relay";
import { usesWindowBrowser } from "../agent-browser";
import { resolveTurnApps } from "../integrations";
import {
  persistSessionNeedsPlanResponse,
  persistSessionNeedsResponse,
  persistSessionBackToWorking,
  settleInterruptedSessions,
} from "./persistence";
import { invalidate } from "../query-engine";
import { openWith } from "../streams";
import { agentDeviceFor } from "../device-hub";
import { openDevice } from "../device-hub/open-device";
import { setupForTurn } from "../project-environment.service";
import { handleAutomationToolRequest } from "../automations";
import { handleArtifactToolRequest } from "../artifacts";
import { getDatabase } from "../../lib/database";
import { getSessionById } from "../../db";
import {
  AgentServerDisconnectedError,
  DifferentTurnMessageError,
  NotFoundError,
  ValidationError,
} from "../../lib/errors";
import { readStringParam, requireParam } from "../../lib/query-params";

// ---- Singleton ----

let link: AgentLink | null = null;
let localAgents: LocalAgents | null = null;
let events: AgentEventHandler | null = null;

type SessionTools = (sessionId: string) => {
  instructions: string;
  /** Its messages are another feature's deliveries, so the chat is told to rename itself. */
  namesItself: boolean;
  /** A bot's brief and rules, or how to ask one: these can change inside a conversation. */
  botInstructions?: string;
  /** Folders beside the workspace the chat's agent may also edit. */
  directories?: string[];
  compose(base: HostToolSource): HostToolSource;
};
let toolkit: SessionTools | undefined;
/** The agent, model and thinking a chat always runs on, whoever sends (a bot's chat); none for most. */
type ChatSettings = (
  sessionId: string
) => { agentHarness: AgentHarness; model: string; thinkingLevel?: ThinkingLevel } | undefined;
let chatSettings: ChatSettings | undefined;

/** What a send to this chat runs on whatever it names, applied where every send is admitted. */
export const ownSettings = (sessionId: string) => chatSettings?.(sessionId);

/** Start the engine and connect the event handler to it. Call once at startup. */
export async function init({
  agentless = false,
  sessionTools,
  settings,
  turnWatch,
}: {
  agentless?: boolean;
  sessionTools?: SessionTools;
  settings?: ChatSettings;
  turnWatch?: TurnWatch;
} = {}): Promise<void> {
  if (link || events) {
    console.warn("[AgentService] Already initialized, skipping");
    return;
  }
  toolkit = sessionTools;
  chatSettings = settings;
  const handler = createAgentEventHandler();
  connectTurnNotices({
    queue: onTurnNotice,
    recover: recoverSteers,
    withdrawCards: (id, turnId) => cancelSessionRelays(id, "turn interrupted", turnId),
    stored: handler.turnStored,
    watch: turnWatch,
  });
  events = handler;
  if (agentless) {
    console.warn("[AgentService] Starting in explicit agentless mode (AGENT_ALLOW_AGENTLESS=true)");
    return;
  }
  // Before the engine can admit a turn: none of the turns the database still
  // shows as running survived the last process (see settleInterruptedSessions).
  const settled = settleInterruptedSessions();
  if (!settled.ok) {
    // Startup goes on: those chats stay as they were until someone stops them.
    console.error(
      "[AgentService] Could not settle the chats a restart interrupted:",
      settled.error
    );
  } else if (settled.value.length > 0) {
    console.log(`[AgentService] Settled ${settled.value.length} chat(s) a restart interrupted`);
    invalidate(["workspaces", "sessions", "session"], { sessionIds: settled.value });
  }
  // A client that starts following a chat while its agent waits on a question
  // or a plan (a window opened late, a phone) is shown it at once; one that
  // follows every chat (a window's card host) is shown every chat's.
  // Prompts only: a request a client answers by itself (a diff, a terminal's
  // output) was sent to the clients following then, and would run twice.
  openWith(toolRequests, ({ sessionId }) => {
    const pending = pendingFor(sessionId);
    return [
      { type: "pending" as const, requestIds: pending.map((request) => request.requestId) },
      ...pending
        .filter((request) => isPrompt(request.method))
        .map((request) => ({ type: "request" as const, request })),
    ];
  });
  // Cloud sessions feed the SAME handler — one fold, one persistence path,
  // two transports.
  initCloudDriver(handler);

  link = await AgentLink.open({
    onEnvelope: (received) => {
      const envelope = fromEngine(received);
      if (!envelope) return;
      const { event, sessionId } = envelope;
      const known = !isUnknownEvent(event);
      // Withdraw this turn's cards before publishing its end and admitting its successor.
      if (known && event.type === "turn.ended")
        cancelSessionRelays(sessionId, "turn ended", event.turnId);
      if (known && event.type === "session.limits") {
        const owner = holdingTurn(sessionId);
        const last = lastTurn(sessionId);
        const id =
          owner?.turnId === event.turnId
            ? owner.requested?.subscriptionId
            : last?.turnId === event.turnId
              ? last.subscriptionId
              : undefined;
        if (id) localAgents?.subscriptions?.limits(id, event);
      }
      handler.handle(envelope);
      if (!known) return;
      if (event.type === "message.started" && event.role === "user" && event.steerId !== undefined)
        userEcho(sessionId, event.turnId, event.steerId);
      if (
        event.type === "message.part" &&
        event.messageId === echoMessageId(event.turnId) &&
        event.part.type === "text"
      )
        invalidate(["session"], { sessionIds: [sessionId] });
      // The sending head stays until its text is published. A message end carries only ids.
      if (event.type === "message.ended" && event.messageId === echoMessageId(event.turnId))
        userEcho(sessionId, event.turnId);
      if (event.type === "permission.requested") void answerPermission(event);
      if (event.type === "elicitation.requested") void answerElicitation(event);
    },
    onEventGap: (gap) =>
      void handler.handleEventGap(gap, (turnId) => link?.cancelTurn(gap.sessionId, turnId)),
    onToolRequest: (method, params) => handleToolRequest(method, params),
    // Every chat here can operate the others (LLP 0019), through the engine's delivery.
    sessionTools: (id, own) => toolkit?.(id).compose(own) ?? own,
  });
  localAgents = new LocalAgents(
    link.engine,
    link.refreshCliLaunchers,
    new Subscriptions(link.engine)
  );
  // Let the server announce readiness before checking for installs.
  setImmediate(prepareUsedClis, localAgents);
  console.log(
    `[AgentService] Engine started, agents: [${link
      .getAgents()
      .map((a) => a.type)
      .join(", ")}]`
  );
}

// Preparing marks a build used. Match the engine's idle pruning window so old chats let it expire.
const CLI_IDLE_MS = 14 * 86_400_000;

function prepareUsedClis(agents: LocalAgents): void {
  if (agents !== localAgents) return;
  try {
    const used = getDatabase()
      .prepare<[string], { agent_harness: string }>(
        `SELECT DISTINCT s.agent_harness FROM sessions s
         JOIN workspaces w ON w.id = s.workspace_id
         WHERE w.kind = 'worktree' AND s.last_user_message_at > ?`
      )
      .all(new Date(Date.now() - CLI_IDLE_MS).toISOString());
    for (const harness of LOCAL_HARNESSES)
      if (used.some((row) => row.agent_harness === harness)) agents.prepareCli(harness);
  } catch (error) {
    console.warn("[AgentService] Could not prepare local agents at startup:", error);
  }
}

/** Stop the engine: turns under way are cancelled, the agent CLIs stopped. */
export async function shutdown(): Promise<void> {
  shutdownCloudDriver();
  const disposing = localAgents?.dispose();
  localAgents = null;
  const closing = link;
  link = null;
  events = null;
  await Promise.all([closing?.close(), disposing]);
  forgetChatTurns();
  forgetTurnContext();
  forgetTitleAttempts();
  resetQueues();
}

// ---- Public API ----

/**
 * Start a turn on the agent-server (quick-ack; completion arrives as the
 * turn.ended lifecycle event). Throws on rejection (WireRequestError with
 * typed codes) or when disconnected.
 */
export async function startTurn(
  sessionId: string,
  turnId: string,
  agentHarness: AgentHarness,
  prompt: string,
  options: Omit<DeusTurnOptions, "agentMessages"> & { signal?: AbortSignal }
): Promise<TurnStartResult> {
  if (!link) throw new Error("Agent service not initialized");
  const { signal, ...run } = options;
  signal?.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const onAbort = () => stopped.reject(signal?.reason);
  signal?.addEventListener("abort", onAbort);
  const holder = holdingTurn(sessionId);
  const gateway = holder?.turnId === turnId ? holder.gateway : undefined;
  const id = holder?.turnId === turnId ? holder.requested?.subscriptionId : undefined;
  const switching = holder?.turnId === turnId && !!holder.requested?.switchFrom;
  const agents = getLocalAgents();
  const [apps, subscription] = await Promise.race([
    Promise.all([
      turnApps(agentHarness),
      id ? getSubscriptions().prepareTurn(id, sessionId, !!run.resume) : undefined,
      gateway && prepareGatewayTurn(gateway, run.thinkingLevel, signal),
      switching && agents.prepareSwitch(agentHarness, signal, id),
    ]),
    stopped.promise,
  ]).finally(() => signal?.removeEventListener("abort", onAbort));
  // Stop can arrive after the apps resolve and before this turn is registered.
  signal?.throwIfAborted();
  const row = getSessionById(getDatabase(), sessionId);
  if (!row) {
    throw new NotFoundError("This chat no longer exists.");
  }
  const device = agentDeviceFor(sessionId);
  const tools = toolkit?.(sessionId);
  const capabilities = capabilitiesOf(agentHarness);
  const completion = titleCompletion(
    row,
    { gateway: !!gateway, addedLogin: !!subscription?.folder, namesItself: tools?.namesItself },
    capabilities?.complete
  );
  const input = toEngineInput(prompt);
  // An admitted switch can fail before session.created. Keep the handoff on a retry
  // until the new agent has a native conversation to resume.
  const needsHistory =
    !run.resume &&
    row.message_count > 0 &&
    !gateway &&
    !row.bot_id &&
    HARNESSES[agentHarness].supportsAgentSwitch;
  const params = buildTurnStartParams(sessionId, turnId, agentHarness, input, {
    ...run,
    previousMessages: needsHistory ? recentChatText(sessionId) : undefined,
    ...(gateway && { thinkingLevel: gateway.thinkingLevel }),
    ...apps,
    ...(subscription?.home && { env: { ...run.env, CODEX_HOME: subscription.home } }),
    agentMessages: hasAgentMessages(sessionId),
    toolInstructions: tools?.instructions,
    botInstructions: tools?.botInstructions,
    additionalDirectories: tools?.directories,
    askToRename: !row.bot_id && !(completion && agents.usesOwnLogin(agentHarness)),
    setup: setupForTurn(sessionId),
    windowBrowser: usesWindowBrowser(sessionId),
    agentDeviceSession: device.session,
    device: device.target,
    supportsImages: capabilities?.images,
  });
  // Wire before the request: the engine can publish the first event in the same tick as its answer.
  if (gateway) {
    requireRevision(gateway.binding.revision);
    params.config.retryPolicy = "failFast";
  }
  // The in-memory engine binds an id to one harness until session/close.
  // Closing the old agent is still setup. Stop can withdraw the send until turn/start.
  if (switching) {
    await link.engine.closeSession(sessionId);
    signal?.throwIfAborted();
  }
  wireTurn(sessionId, turnId, subscription);
  const engine = link.engine;
  const title = completion && {
    model: completion.fastModel,
    loginVersion: agents.loginVersion(agentHarness),
  };
  const ack = await link.startTurn(params);
  if (title && !ack?.deduplicated && !ack?.terminal)
    void nameChat(engine, agents, sessionId, agentHarness, input, title);
  return ack;
}

function capabilitiesOf(harness: string) {
  return link?.getAgents().find((a) => a.type === harness)?.capabilities;
}

export async function steerTurn(harness: string, params: TurnSteerParams) {
  if (!link) throw new AgentServerDisconnectedError();
  try {
    return await link.engine.steerTurn({
      ...params,
      input: capabilitiesOf(harness)?.images ? params.input : withoutImageParts(params.input),
    });
  } catch (error) {
    if (error instanceof WireRequestError && error.code === WIRE_ERROR_CODES.turnConflict)
      throw new DifferentTurnMessageError();
    if (error instanceof WireRequestError && error.code === WIRE_ERROR_CODES.invalidParams)
      throw new ValidationError(error.message || "Invalid steer message.");
    throw error;
  }
}

/**
 * The installed apps' MCP servers for a local turn: every project inherits
 * them. Codex gets them in its thread's own config, under names its user's
 * own configuration does not have (`appServerName`). The chat's Deus tools
 * are the engine's to deliver (`hostTools`).
 */
async function turnApps(harness: AgentHarness): Promise<Pick<DeusTurnOptions, "mcpServers">> {
  const { servers, skipped } = await resolveTurnApps(harness);
  if (skipped.length) {
    console.log(
      `[AgentService] Apps not in this turn: ${skipped.map((s) => `${s.appId} (${s.reason})`).join(", ")}`
    );
  }
  return { mcpServers: servers };
}

/**
 * Cancel a session's active turn (best-effort, idempotent).
 *
 * The outcome is RETURNED, not swallowed: `unconfirmed` means the interrupt
 * was dispatched but never acknowledged, so the agent may still be writing
 * files. PROTOCOL §8 is explicit that this is not a cancel, and the caller has
 * to decide what the session's status becomes — `turn.ended` stays the source
 * of truth.
 */
export async function stopSession(params: {
  sessionId: string;
  turnId?: string;
}): Promise<TurnCancelResult> {
  if (!link) throw new Error("Agent service not initialized");
  const result = await link.cancelTurn(params.sessionId, params.turnId);
  if (result.outcome === "cancelled")
    cancelSessionRelays(params.sessionId, "turn stopped", result.turnId);
  if (result.outcome === "unconfirmed") {
    console.warn(`[AgentService] cancel unconfirmed for session=${params.sessionId}`);
  }
  return result;
}

/** Check if the agent link is connected. */
export function isConnected(): boolean {
  return link?.isConnected() ?? false;
}

/**
 * What the engine asks Deus: a plan is the user's to approve, on the plan card
 * (`exitPlanMode`, as the UI knows it); a tool's approval is allowed.
 */
async function answerPermission(event: PermissionRequestedEvent): Promise<void> {
  const outcome = isPlanRequest(event.options) ? await askPlan(event) : allowOnce(event.options);
  try {
    await link?.engine.respondPermission(event.sessionId, event.requestId, outcome);
  } catch (error) {
    console.warn("[AgentService] Permission answer failed:", error);
  }
}

async function askPlan(event: PermissionRequestedEvent): Promise<PermissionOutcome> {
  if (event.turnId !== holdingTurn(event.sessionId)?.turnId) return { outcome: "cancelled" };
  try {
    const answer = (await handleToolRequest("exitPlanMode", {
      sessionId: event.sessionId,
      toolInput: event.toolCall?.rawInput ?? {},
    })) as { approved?: unknown; feedback?: unknown } | undefined;
    const feedback = typeof answer?.feedback === "string" ? answer.feedback.trim() : "";
    return planAnswer(answer?.approved === true, feedback || undefined);
  } catch {
    // The card went away unanswered (the turn stopped, the relay was cleared).
    return { outcome: "cancelled" };
  }
}

/**
 * The agent's questions go to the question card (`askUserQuestion`, as the UI
 * knows it); what else an MCP server asks for (a form, a URL) Deus has no card
 * for, and declines.
 */
async function answerElicitation(event: ElicitationRequestedEvent): Promise<void> {
  const outcome = await askQuestions(event);
  try {
    await link?.engine.respondElicitation(event.sessionId, event.requestId, outcome);
  } catch (error) {
    console.warn("[AgentService] Question answer failed:", error);
  }
}

async function askQuestions(event: ElicitationRequestedEvent): Promise<ElicitationOutcome> {
  if (event.turnId !== holdingTurn(event.sessionId)?.turnId) return { action: "cancel" };
  const questions = event.mode === "question" ? askableQuestions(event.questions) : [];
  if (questions.length === 0) return { action: "decline" };
  try {
    const answer = await handleToolRequest("askUserQuestion", {
      sessionId: event.sessionId,
      questions: cardQuestions(questions),
    });
    return cardOutcome(questions, answer);
  } catch {
    // The card went away unanswered (the turn stopped, the relay was cleared).
    return { action: "cancel" };
  }
}

/** The local agents' CLIs and logins, once the agent-server is connected. */
export function getSubscriptions() {
  const subscriptions = localAgents?.subscriptions;
  if (!subscriptions) throw new AgentServerDisconnectedError();
  return subscriptions;
}

export function getLocalAgents(): LocalAgents {
  if (!localAgents) throw new AgentServerDisconnectedError();
  return localAgents;
}

// ----------------------------------------------------------------------------
// Tool dispatch (the engine's deus MCP tools → backend)
// ----------------------------------------------------------------------------

/** Handle one tool round-trip from the agent's in-process deus MCP suite. */
async function handleToolRequest(
  method: string,
  params: Record<string, unknown>
): Promise<unknown> {
  // Automations: answered entirely in the backend (no frontend relay) by the
  // SAME service the q:mutate arms use — one service, two callers.
  if (method === "automation/update") {
    return handleAutomationToolRequest(params);
  }
  // Interactive HTML artifacts: publish, templates CRUD — answered in the backend.
  if (method === "artifact/rpc") {
    return handleArtifactToolRequest(params);
  }
  if (method === "deviceOpen") {
    return openDevice(
      requireParam(params, "sessionId", method),
      readStringParam(params, "model"),
      params.signal instanceof AbortSignal ? params.signal : undefined
    );
  }
  // A simulator recording joins the workspace's agent-device session.
  if (method === "agentDevice") {
    const { session, target } = agentDeviceFor(requireParam(params, "sessionId", method));
    return { session, udid: target?.platform === "ios" ? target.id : null };
  }

  const sessionId = requireParam(params, "sessionId", method);
  const turnId = holdingTurn(sessionId)?.turnId;
  const requestId = crypto.randomUUID();
  const isUserFacing = isPrompt(method);
  const sessionResources = ["workspaces", "sessions", "session"] as const;

  // User-facing methods: update session status so the sidebar shows
  // "needs input" instead of "working".
  if (method === "exitPlanMode") {
    const result = persistSessionNeedsPlanResponse(sessionId);
    if (result.ok) invalidate([...sessionResources], { sessionIds: [sessionId] });
  } else if (method === "askUserQuestion") {
    const result = persistSessionNeedsResponse(sessionId);
    if (result.ok) invalidate([...sessionResources], { sessionIds: [sessionId] });
  }
  if (isUserFacing && turnId !== undefined) tellWatch((watch) => watch.asked(sessionId, turnId));

  try {
    return await relay({
      requestId,
      sessionId,
      turnId,
      method,
      params,
      // User-facing methods wait indefinitely; auto-responding keep 2-min timeout
      timeoutMs: isUserFacing ? 24 * 60 * 60 * 1000 : 120_000,
    });
  } finally {
    if (isUserFacing && turnId !== undefined && holdingTurn(sessionId)?.turnId === turnId) {
      const result = persistSessionBackToWorking(sessionId);
      if (result.ok) invalidate([...sessionResources], { sessionIds: [sessionId] });
    }
  }
}
