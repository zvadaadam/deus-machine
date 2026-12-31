// backend/src/services/agent/event-facts.ts
// What one lifecycle event means to DEUS, apart from the rows.
//
// Two things live here, together, because both have exactly two consumers: the
// shipped handler and `apps/backend/cli.ts`, the harness that exists to verify
// it. A harness that verifies a re-implementation verifies nothing — and the
// CLI's own copy of this dispatch had already drifted: it never reset the
// per-turn error dedupe at `turn.started`, so a two-turn run silently swallowed
// the second turn's terminal error and still reported PASS.
//
//   describeEvent      — the one line a human reads per envelope.
//   applySessionFacts  — the session bookkeeping and the two session columns
//                        no `ConversationChange` accounts for.
//
// Neither invalidates a subscription, pushes a frame or refreshes a PR
// snapshot: those are the product's and stay in the handler. The writes come
// back so the caller can invalidate them (backend) or print them (CLI).

import { match } from "ts-pattern";
import { classifyError } from "@zvada/agent-server/protocol";
import type { ConversationState, ConversationTurn, ErrorInfo } from "@zvada/agent-server/protocol";
import type { GatewayAttribution } from "./chat-turn";
import { isGenericTurnFailure } from "@shared/lib/send-refusal";
import { isUnknownEvent, type AnyLifecycleEvent } from "@shared/protocol-types";
import {
  type AgentSwitch,
  persistAgentSessionId,
  persistAgentSwitch,
  persistPlanLeft,
  persistSessionStatus,
  type SessionProjection,
  type TurnOutcomeWrite,
  type WriteResult,
} from "./persistence";

// ---- Session facts ----

export interface SessionFacts {
  /** One terminal error per turn: turn.ended(error) must not double-report. */
  errorReported: boolean;
  /** Last non-recoverable standalone error recorded for this turn (for gateway specificity). */
  reportedError?: { category: string; message: string; hasReason: boolean; retryAt?: number };
  /** Reset times by window, from this turn's own limit reports. */
  limitResets?: Map<string, number>;
  /** A native terminal can be successful even when its transcript is incomplete. */
  deliveryFailure?: { turnId: string; message: string };
}

/** A write `applySessionFacts` performed. */
export interface SessionFactWrite {
  fact: "agent-session-id" | "plan-left" | "session-error" | "session-working";
  result: WriteResult<void>;
}

type Owner = {
  turnId: string;
  gateway?: GatewayAttribution;
  installFailed?: true;
  unsavedSwitch?: AgentSwitch;
};
function sessionErrorCategory(error: ErrorInfo, owner?: Owner) {
  if (owner?.installFailed) return "_install";
  if (owner?.gateway) {
    if (error.category === "rate_limit" || error.category === "usage_limit") return "usage_limit";
    if (error.reason === "credentialRefused") return "_gateway";
  }
  return error.category;
}

function gatewayErrorSpecificity(category: string | undefined, hasReason: boolean): number {
  if (category === "_gateway" || category === "usage_limit" || hasReason) return 3;
  if (!category || category === "internal" || category === "unknown" || category === "process_exit")
    return 1;
  return 2;
}

/** The terminal state an ended turn leaves the session in. */
function turnOutcome(
  turn: ConversationTurn,
  alreadyReported: boolean,
  owner?: Owner,
  priorError?: SessionFacts["reportedError"]
): TurnOutcomeWrite {
  if (turn.stopReason === "error") {
    // A standalone `error` event already wrote the status + message; the
    // terminal event must not overwrite it with a vaguer one.
    if (alreadyReported && (!owner?.gateway || owner.installFailed)) return { status: "error" };
    const message = turn.error?.message ?? "Agent turn failed";
    const category = sessionErrorCategory(
      turn.error ?? { message, category: classifyError(new Error(message)) },
      owner
    );
    if (alreadyReported && owner?.gateway && priorError) {
      const priorRank = gatewayErrorSpecificity(priorError.category, priorError.hasReason);
      const nextHasReason = Boolean(turn.error?.reason);
      const nextRank = gatewayErrorSpecificity(category, nextHasReason);
      const upgrades =
        nextRank > priorRank || (nextRank === priorRank && nextHasReason && !priorError.hasReason);
      if (!upgrades) return { status: "error" };
    }
    return {
      status: "error",
      error: {
        message,
        category,
      },
    };
  }
  // end_turn, max_tokens, refusal, max_turn_requests and any adapter
  // extension: the turn is over and the session is idle. The outcome itself
  // survives in the turn outcome for the UI to explain.
  return { status: "idle" };
}

/** Compute the session outcome for persistChanges while advancing this turn's error and delivery reports. */
export function turnOutcomeFor(
  facts: SessionFacts,
  owner: Owner | undefined,
  turn: ConversationTurn
): TurnOutcomeWrite | undefined {
  if (owner !== undefined && owner.turnId !== turn.turnId) return;
  const failure = facts.deliveryFailure?.turnId === turn.turnId ? facts.deliveryFailure : undefined;
  const outcome: TurnOutcomeWrite = failure
    ? {
        status: "error",
        error: { category: "network", message: failure.message },
      }
    : turnOutcome(turn, facts.errorReported, owner, facts.reportedError);
  if (failure) facts.deliveryFailure = undefined;
  if (outcome.status === "error") facts.errorReported = true;
  return outcome;
}

/**
 * The session-scoped consequences of one event: the flags above, plus the two
 * columns the fold reports no change for because they are deus's rather than
 * the conversation's.
 *
 * A `session.ended` is deliberately absent — dropping the session's entry is
 * the owner of the map's decision, not this state's.
 */
export function applySessionFacts(
  facts: SessionFacts,
  owner: Owner | undefined,
  sessionId: string,
  event: AnyLifecycleEvent,
  conversation: ConversationState,
  deferred?: { prior?: SessionProjection }
): SessionFactWrite[] {
  if (isUnknownEvent(event)) return [];
  const turnId = "turnId" in event ? event.turnId : undefined;
  const otherError =
    event.type === "error" && (deferred || event._meta?.cloudErrorCode === "MESSAGE_SEND_FAILED");
  if (owner !== undefined && turnId !== undefined && turnId !== owner.turnId && !otherError)
    return [];

  return match(event)
    .with({ type: "session.created" }, (e): SessionFactWrite[] => {
      if (e.resumed === false) {
        // The harness was asked to continue a conversation and started a fresh
        // one instead: the context is gone. Silently swallowing this is how
        // "the agent forgot everything" becomes invisible.
        console.warn(
          `[AgentEvent] session ${sessionId} did NOT resume — the harness started a fresh session (context lost)`
        );
      }
      // If the admission write failed, save the new agent and its id together.
      // Never pair the previous agent with the new agent's resume id.
      const result = owner?.unsavedSwitch
        ? persistAgentSwitch(sessionId, owner.unsavedSwitch, e.nativeSessionId)
        : persistAgentSessionId(sessionId, e.nativeSessionId);
      return [{ fact: "agent-session-id", result }];
    })
    .with({ type: "turn.ended" }, (): SessionFactWrite[] => {
      // Startup can fail before session.created gets a chance to retry the switch.
      if (!owner?.unsavedSwitch || conversation.nativeSessionId) return [];
      return [
        { fact: "agent-session-id", result: persistAgentSwitch(sessionId, owner.unsavedSwitch) },
      ];
    })
    .with({ type: "turn.started" }, (e): SessionFactWrite[] => {
      if (
        owner?.turnId !== e.turnId ||
        conversation.turns.find((t) => t.turnId === e.turnId)?.status === "ended"
      )
        return [];
      facts.errorReported = false;
      facts.reportedError = undefined;
      return [{ fact: "session-working", result: persistSessionStatus(sessionId, "working") }];
    })
    .with({ type: "session.mode" }, (e): SessionFactWrite[] => [
      { fact: "plan-left", result: persistPlanLeft(sessionId, e.turnId, e.permissionMode) },
    ])
    .with({ type: "session.limits" }, (e) => {
      if (owner?.turnId !== e.turnId) return [];
      for (const window of e.windows) {
        const status = window.status ?? ((window.usedPercent ?? 0) >= 100 ? e.status : undefined);
        if (status === "limited" && window.resetsAt !== undefined)
          (facts.limitResets ??= new Map()).set(window.id, window.resetsAt);
        else facts.limitResets?.delete(window.id);
      }
      return [];
    })
    .with({ type: "error" }, (e): SessionFactWrite[] => {
      // A recoverable error means the turn CONTINUES (retry/backoff in
      // flight). Promoting one would flip the UI to an error state while the
      // agent is still working AND suppress the real terminal error through
      // the dedupe flag. This swallow is load-bearing.
      if (e.recoverable) return [];
      // Cloud session.error follows turn.ended. Only suppress the platform's
      // generic wrapper; deferred engine errors can carry better details than
      // a watchdog or workspace failure's terminal ErrorInfo.
      const turn = conversation.turns.find((turn) => turn.turnId === e.turnId);
      if (
        isGenericTurnFailure(e._meta?.cloudErrorCode) &&
        turn?.status === "ended" &&
        turn.stopReason === "error" &&
        turn.error
      )
        return [];
      facts.errorReported = true;
      const category = sessionErrorCategory(e, owner);
      facts.reportedError = {
        category,
        message: e.message,
        hasReason: Boolean(e.reason),
        retryAt: e.retryAt,
      };
      if (deferred) {
        deferred.prior = ["error", e.message, category];
        return [];
      }
      const result = persistSessionStatus(sessionId, "error", e.message, category);
      return [{ fact: "session-error", result }];
    })
    .otherwise(() => []);
}

// ---- Description ----

/**
 * One lifecycle event → the detail a log line carries after its type.
 *
 * The single `.exhaustive()` over the union lives here: the day the engine
 * adds a member, this is what stops compiling, and every log sink learns to
 * describe it at once instead of printing a bare type.
 */
export function describeEvent(event: AnyLifecycleEvent): string {
  if (isUnknownEvent(event)) {
    return `unknown type ${JSON.stringify(event.raw).slice(0, 80)}`;
  }
  return match(event)
    .with(
      { type: "session.created" },
      (e) =>
        `native=${e.nativeSessionId} harness=${e.harness}${e.resumed === false ? " resumed=false" : ""}`
    )
    .with({ type: "session.ended" }, (e) => `reason=${e.reason}`)
    .with({ type: "turn.started" }, (e) => `turn=${e.turnId}`)
    .with(
      { type: "turn.ended" },
      (e) => `turn=${e.turnId} stopReason=${e.stopReason} cost=${e.cost ?? 0}`
    )
    .with(
      { type: "message.started" },
      (e) => `message=${e.messageId} role=${e.role} turn=${e.turnId}`
    )
    .with({ type: "message.part" }, (e) => `${e.part.type} partId=${e.part.id}`)
    .with({ type: "message.part.delta" }, (e) => `${e.delta.type} partId=${e.partId}`)
    .with({ type: "message.ended" }, (e) => `message=${e.messageId}`)
    .with(
      { type: "session.usage" },
      (e) => `used=${e.used}${e.size !== undefined ? `/${e.size}` : ""}`
    )
    .with({ type: "session.compaction" }, (e) => `id=${e.compactionId} status=${e.status}`)
    .with({ type: "session.limits" }, (e) => `windows=${e.windows.length}`)
    .with({ type: "session.mode" }, (e) => `permissionMode=${e.permissionMode}`)
    .with(
      { type: "error" },
      (e) =>
        `category=${e.category}${e.recoverable ? " (recoverable — the turn continues)" : ""} ${e.message}`
    )
    .with({ type: "permission.requested" }, (e) => `requestId=${e.requestId} "${e.title}"`)
    .with({ type: "permission.resolved" }, (e) => `requestId=${e.requestId}`)
    .with({ type: "elicitation.requested" }, (e) => `requestId=${e.requestId} mode=${e.mode}`)
    .with(
      { type: "elicitation.resolved" },
      (e) => `requestId=${e.requestId} action=${e.outcome.action}`
    )
    .with({ type: "raw" }, (e) => `harness=${e.harness}`)
    .exhaustive();
}
