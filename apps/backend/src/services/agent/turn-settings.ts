// backend/src/services/agent/turn-settings.ts
// The settings an operator's first message or follow-up takes to the engine.

import { OperatorError, type StartInput } from "@zvada/agent-server/operator";
import type { AgentAuthAnswer } from "@shared/agent-auth";
import { agentReadiness, agentStepHint } from "@shared/agent-readiness";
import { agentModels } from "@shared/api/settings";
import type { AgentHarness } from "@shared/enums";
import { HARNESSES, knownHarness } from "@shared/harnesses";
import {
  CATALOG_MODEL_LISTS,
  DEFAULT_THINKING_LEVEL,
  composerThinking,
  continuedThinkingLevel,
  findModel,
  latestTurnExecution,
  defaultModelId,
  type HarnessModels,
} from "@shared/models";
import { readThinkingLevel, type ThinkingLevel } from "@shared/protocol";
import { runAsThisComputer as run } from "../query-engine";
import { getSessionRaw, getTurn, recentTurns } from "../../db";
import { getDatabase } from "../../lib/database";
import { AgentServerDisconnectedError, ConflictError, NotFoundError } from "../../lib/errors";
import { holdingTurn, setupStop } from "./chat-turn";
import { getSetting } from "../settings.service";

export interface TurnSettings {
  agentHarness: AgentHarness;
  model: string;
  thinkingLevel: ThinkingLevel;
  gatewayRevision?: string;
}

function defaultThinking() {
  return readThinkingLevel(getSetting("default_thinking_level")) ?? DEFAULT_THINKING_LEVEL;
}

/** Only a choice left to Deus can come from the catalog when the list cannot be read. */
async function chooseModel(harness: AgentHarness, input: StartInput, status?: AgentAuthAnswer) {
  let lists: readonly HarnessModels[];
  try {
    lists = (await run(agentModels, { harness, workspaceId: input.workspace?.id })).lists;
  } catch (error) {
    if (!input.model && !input.thinkingLevel) {
      const model = defaultModelId(CATALOG_MODEL_LISTS, harness);
      if (model) return { model };
    }
    if (error instanceof AgentServerDisconnectedError) throw error;
    return { reason: "the model list could not be read right now." };
  }
  const own = lists.find((list) => list.harness === harness);
  const fallback = defaultModelId(lists, harness);
  if (!fallback) {
    const why = own?.error ? ` (${JSON.stringify(own.error)})` : "";
    const agent = status && !status.error && agentReadiness(status, harness);
    const next =
      agent &&
      (agent.state === "signed_out" ||
        (agent.state === "unknown" &&
          (agent.status === "first-turn" || agent.status === "install-failed")))
        ? agentStepHint(harness)
        : "Ask the person to check the agent in Settings → AI Providers.";
    return {
      reason: `no models are available to choose for ${HARNESSES[harness].label}${why}. ${next}`,
    };
  }
  const model = input.model ?? fallback;
  const row = findModel(lists, harness, model)?.row;
  const levels = own?.source === "live" ? row?.thinking.levels : undefined;
  return { model, row, levels };
}

export async function startSettings(
  harness: AgentHarness,
  input: StartInput,
  status?: AgentAuthAnswer
): Promise<TurnSettings> {
  const pick = await chooseModel(harness, input, status);
  if (pick.reason !== undefined)
    throw new OperatorError("unsupported", `start_session: ${pick.reason} Nothing was started.`);
  const { model, row, levels } = pick;
  if (input.model && !row)
    throw new OperatorError(
      "invalid_input",
      `start_session: model: ${JSON.stringify(input.model)} is not one ${harness} offers here; list_models names them. Nothing was started.`
    );
  const level = input.thinkingLevel;
  if (
    level &&
    levels &&
    !levels.includes(level) &&
    !(level === "off" && HARNESSES[harness].acceptsUnlistedOff)
  )
    throw new OperatorError(
      "invalid_input",
      `start_session: thinking: ${JSON.stringify(level)} is not a level ${model} offers; ${levels.length ? `its levels are ${levels.map((l) => JSON.stringify(l)).join(", ")}` : "it has no thinking levels"}. Nothing was started.`
    );
  const fallback = defaultThinking();
  return {
    agentHarness: harness,
    model,
    thinkingLevel: level ?? composerThinking(fallback, levels, fallback),
  };
}

/** An explicit model is for this send. A fallback is only for a chat without a recorded choice. */
export function continuedSettings(
  sessionId: string,
  choice: { model?: string; fallback?: string; tool?: string } = {}
): TurnSettings & { continuesMode: true } {
  const db = getDatabase();
  const session = getSessionRaw(db, sessionId);
  if (!session) {
    if (!choice.tool) throw new NotFoundError("This chat is gone.");
    throw new OperatorError("not_found", "That session is gone. Nothing was sent.");
  }
  const harness = knownHarness(session.agent_harness);
  if (!harness) {
    const agent = JSON.stringify(session.agent_harness);
    if (!choice.tool) throw new ConflictError(`This chat's agent ${agent} does not run here.`);
    throw new OperatorError(
      "unsupported",
      `${choice.tool}: this chat's agent ${agent} does not run here. Nothing was sent.`
    );
  }
  const active = holdingTurn(sessionId);
  const turns = recentTurns(db, sessionId);
  const recorded = active && turns.find((turn) => turn.turnId === active.turnId)?.execution;
  // Between admission and turn.started, the holder owns the requested settings.
  const requested = !recorded?.model ? active?.requested : undefined;
  // The operator does not pass its cutoff, so with no fallback a send uses the catalog, the only list that needs no read.
  const gateway = active?.gateway;
  const gatewayRevision = gateway?.binding.revision ?? session.gateway_revision;
  const latest = recorded?.model ? recorded : latestTurnExecution(harness, turns);
  const model =
    choice.model ??
    requested?.model ??
    gateway?.execution.model ??
    latest?.model ??
    (gatewayRevision
      ? undefined
      : (choice.fallback ?? defaultModelId(CATALOG_MODEL_LISTS, harness)));
  if (!model) {
    const label = HARNESSES[harness].label;
    if (!choice.tool)
      throw new ConflictError(
        `This chat has no model recorded. Choose a model for ${label} in the chat and send your message again.`
      );
    throw new OperatorError(
      "unsupported",
      `${choice.tool}: this chat has no recorded model. Ask the person to choose a model for ${label} in the chat, or use start_session with a model. Nothing was sent.`
    );
  }
  return {
    agentHarness: harness,
    model,
    continuesMode: true,
    ...(gatewayRevision && { gatewayRevision }),
    thinkingLevel:
      readThinkingLevel(requested?.thinkingLevel) ??
      continuedThinkingLevel(latest) ??
      defaultThinking(),
  };
}

/**
 * A chat is in Plan mode or has full access. Its mode is the active turn's as soon as it is
 * requested, else that of the latest turn: one stopped in app setup, or one that recorded a mode.
 * Undefined when no turn names one, which a send runs with full access.
 */
export function continuedPermissionMode(sessionId: string) {
  const db = getDatabase();
  const active = holdingTurn(sessionId);
  const latest = active
    ? (getTurn(db, sessionId, active.turnId)?.execution ?? active.requested)
    : (setupStop(sessionId)?.requested ??
      recentTurns(db, sessionId).find((turn) => turn.execution?.permissionMode)?.execution);
  const mode = latest?.permissionMode;
  // An approved plan leaves the harness in a mode between the two, which Deus does not offer.
  if (!mode) return undefined;
  return mode === "plan" ? "plan" : "bypass_permissions";
}
