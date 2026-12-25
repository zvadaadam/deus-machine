import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSteerEchoParts,
  createUserEchoParts,
  echoMessageId,
  steerMessageId,
  type LifecycleEvent,
  type Origin,
  type TurnCancelResult,
  type TurnEndedEvent,
  type TurnStartParams,
  type TurnStartResult,
  type TurnSteerParams,
  type TurnSteerResult,
} from "@zvada/agent-server/protocol";
import { SCHEMA_SQL } from "@shared/schema";
import * as chatTurns from "../../../src/services/agent/chat-turn";
import * as agent from "../../../src/services/agent/service";
import {
  QueueLimitError,
  continueAfterLimit,
  enqueueMessage,
  moveQueuedMessage,
  onTurnNotice,
  queuedMessages,
  removeQueuedMessage,
  resumeQueuedMessages,
  sendOrQueue,
  steerMessage,
  steerQueuedMessage,
} from "../../../src/services/agent/queue";
import { stopSession } from "../../../src/services/agent/turns";
import type { AgentLinkOptions } from "../../../src/services/agent/client";
import { invalidate } from "../../../src/services/query-engine";
import * as toolRelay from "../../../src/services/agent/tool-relay";

const engine = vi.hoisted(() => ({
  open: vi.fn<(options: AgentLinkOptions) => unknown>(),
  startTurn:
    vi.fn<(params: TurnStartParams & { turnId: string }) => Promise<TurnStartResult | void>>(),
  steerTurn: vi.fn<(params: TurnSteerParams) => Promise<TurnSteerResult>>(),
  cancelTurn: vi.fn<(sessionId: string, turnId?: string) => Promise<TurnCancelResult>>(),
  respondElicitation: vi.fn(),
  respondPermission: vi.fn(),
}));

vi.mock("../../../src/services/agent/client", () => ({ AgentLink: { open: engine.open } }));
vi.mock("../../../src/lib/database", () => ({
  getDatabase: () => db,
  DB_PATH: ":memory:",
  canonicalDatabaseFile: () => ":memory:",
}));
vi.mock("../../../src/services/integrations", () => ({
  resolveTurnApps: vi.fn(async () => ({ servers: {}, skipped: [] })),
}));
vi.mock("../../../src/services/pr-snapshot.service", () => ({
  refreshPrSnapshotForSession: () => {},
}));

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

const fromPerson: Origin = { kind: "person" };
const fromChat: Origin = { kind: "session", sessionId: "lead", name: "Lead" };
const fromAssistant: Origin = { kind: "assistant", id: "reviewer", name: "Reviewer" };

let db: Database.Database;
let sessionId: string;
let seq: number;
let steerMode: "accept" | "refuse" = "accept";

function emit(event: LifecycleEvent) {
  engine.open.mock.calls[0]![0].onEnvelope({ sessionId, seq: ++seq, event });
}

function echo(turnId: string, input: TurnStartParams["input"], steerId?: string, origin?: Origin) {
  const messageId = steerId === undefined ? echoMessageId(turnId) : steerMessageId(steerId);
  const stamp = { sessionId, turnId, messageId, timestamp: seq };
  const outputIndex = steerId === undefined ? 0 : 2;
  emit({
    type: "message.started",
    ...stamp,
    outputIndex,
    role: "user",
    steerId,
    ...(origin && { origin }),
  });
  const parts =
    steerId === undefined
      ? createUserEchoParts(input, turnId)
      : createSteerEchoParts(input, steerId);
  for (const [partIndex, part] of parts.entries()) {
    emit({
      type: "message.part",
      ...stamp,
      outputIndex,
      partIndex,
      part: { ...part, sessionId, messageId },
    });
  }
  emit({ type: "message.ended", ...stamp });
}

function endTurn(
  turnId: string,
  stopReason: TurnEndedEvent["stopReason"] = "end_turn",
  undeliveredSteers?: string[]
) {
  emit({ type: "turn.ended", sessionId, turnId, stopReason, undeliveredSteers, timestamp: seq });
}

function emitUsageLimit(turnId: string, resetsAt?: number) {
  emit({
    type: "error",
    sessionId,
    turnId,
    message: "Usage limit reached",
    category: "usage_limit",
    recoverable: true,
    ...(resetsAt !== undefined ? { retryAt: resetsAt } : {}),
    timestamp: seq,
  });
  endTurn(turnId, "error");
}

async function resetSession() {
  toolRelay.clearAll();
  await agent.shutdown();
  if (db?.open) {
    db.exec(`
      DELETE FROM parts;
      DELETE FROM messages;
      DELETE FROM turns;
      DELETE FROM sessions;
    `);
    invalidate(["sessions"]);
  } else {
    db = new Database(":memory:");
    db.exec(SCHEMA_SQL);
    db.exec(`
      INSERT INTO repositories (id, name, root_path) VALUES ('r', 'repo', '/tmp/repo');
      INSERT INTO workspaces (id, repository_id, slug, state) VALUES ('w', 'r', 'checkout', 'ready');
    `);
  }
  vi.clearAllMocks();
  steerMode = "accept";
  sessionId = crypto.randomUUID();
  db.prepare("INSERT INTO sessions (id, workspace_id) VALUES (?, 'w')").run(sessionId);
  seq = 0;

  engine.open.mockReturnValue({
    startTurn: engine.startTurn,
    cancelTurn: engine.cancelTurn,
    engine: {
      steerTurn: engine.steerTurn,
      respondElicitation: engine.respondElicitation,
      respondPermission: engine.respondPermission,
      onAuthUpdated: () => () => {},
      onCliProgress: () => () => {},
      prepareClis: async () => [],
    },
    getAgents: () => [{ type: "codex-app-server", capabilities: { images: true } }],
    isConnected: () => true,
    close: () => {},
  });

  engine.startTurn.mockImplementation(async ({ turnId, input, origin }) => {
    emit({ type: "turn.started", sessionId, turnId, timestamp: seq });
    echo(turnId, input, undefined, origin);
  });

  engine.steerTurn.mockImplementation(async ({ steerId }) => {
    if (steerMode === "refuse")
      return { outcome: "rejected", reason: "busy" } as unknown as TurnSteerResult;
    return { outcome: "steered", steerId: steerId! };
  });

  engine.cancelTurn.mockImplementation(async (_sid, turnId) => ({
    outcome: "cancelled",
    turnId: turnId ?? chatTurns.holdingTurn(sessionId)?.turnId ?? "none",
  }));

  await agent.init({});
}

/**
 * Core invariants documented in apps/backend/src/services/agent/queue.ts (lines 80-90).
 * Checked after EVERY transition in both randomized simulation and bounded BFS.
 */
function assertQueueInvariants(ctx: string) {
  const view = queuedMessages(sessionId);

  // 1. Capacity bounds: <= 20 total, <= 5 agent/assistant messages
  expect(view.items.length, `total cap: ${ctx}`).toBeLessThanOrEqual(20);
  const agentCount = view.items.filter((row) => row.origin !== undefined).length;
  expect(agentCount, `agent cap: ${ctx}`).toBeLessThanOrEqual(5);

  // 2. Unique IDs & at most one row currently sending
  const ids = view.items.map((r) => r.id);
  expect(new Set(ids).size, `unique ids: ${ctx}`).toBe(ids.length);
  const sending = view.items.filter((r) => r.state === "sending");
  expect(sending.length, `at most one sending head: ${ctx}`).toBeLessThanOrEqual(1);

  // 3. Only a usage limit can hold an empty queue
  if (view.items.length === 0 && view.paused !== null) {
    expect(view.paused, `only limit may hold empty queue: ${ctx}`).toBe("limit");
  }

  // 4. Hold metadata consistency
  if (view.paused === "limit") {
    expect(view.limit, `limit hold must expose limit details: ${ctx}`).toBeDefined();
  } else {
    expect(view.limit, `non-limit hold must not expose limit details: ${ctx}`).toBeUndefined();
  }
  if (view.paused !== "stopped") {
    expect(view.stoppedBy, `stoppedBy only applies to stopped hold: ${ctx}`).toBeUndefined();
  }

  // 5. Any held row must be accompanied by a standing hold
  const hasHeld = view.items.some((r) => r.held);
  if (hasHeld) {
    expect(view.paused, `held rows must have a standing hold: ${ctx}`).not.toBeNull();
  }
}

/** A held waiting row must never transition into sending or steering without being released first. */
function assertHeldRowsDidNotStart(
  before: ReturnType<typeof queuedMessages>,
  after: ReturnType<typeof queuedMessages>,
  ctx: string
) {
  const heldWaitingBefore = new Set(
    before.items.filter((r) => r.held && r.state === "waiting").map((r) => r.id)
  );
  for (const row of after.items) {
    if (row.held && heldWaitingBefore.has(row.id)) {
      expect(row.state, `held waiting row ${row.id} started without release: ${ctx}`).toBe(
        "waiting"
      );
    }
  }
}

describe("Agent queue model-based state-machine & bounded exhaustive checks", () => {
  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    await resetSession();
  });

  afterEach(async () => {
    vi.useRealTimers();
    toolRelay.clearAll();
    await agent.shutdown();
    if (db?.open) {
      db.exec("DELETE FROM sessions");
      invalidate(["sessions"]);
      db.close();
    }
    vi.resetAllMocks();
  });

  it("holds all queue, steer, hold-priority, and authorization invariants across 80 seeded 35-step schedules", async () => {
    let msgCounter = 0;
    const nextMsg = (tag: string) => ({
      sessionId,
      turnId: `${tag}-${++msgCounter}`,
      content: `Prompt ${tag}-${msgCounter}`,
      agentHarness: "codex-app-server" as const,
      model: "gpt-5.3-codex",
    });

    for (let seed = 1; seed <= 80; seed++) {
      if (seed > 1) await resetSession();
      const rng = mulberry32(seed);
      const trace: string[] = [];

      for (let step = 0; step < 35; step++) {
        const before = queuedMessages(sessionId);
        const holder = chatTurns.holdingTurn(sessionId);
        const roll = rng();
        const ctx = `seed=${seed} step=${step} trace=${trace.slice(-8).join(" -> ")}`;

        if (roll < 0.16) {
          // Person send (or queue if busy)
          const msg = nextMsg("p");
          trace.push(`personSend(${msg.turnId})`);
          try {
            const res = await sendOrQueue(msg);
            await flushMicrotasks();
            if ("queued" in res && res.queued) {
              const after = queuedMessages(sessionId);
              const added = after.items.find((r) => r.id === msg.turnId);
              // A fresh person send is NEVER marked held
              if (added) expect(added.held, `person send marked held: ${ctx}`).toBeUndefined();
            }
          } catch (err) {
            expect(
              err instanceof QueueLimitError,
              `unexpected personSend error: ${err} (${ctx})`
            ).toBe(true);
          }
        } else if (roll < 0.3) {
          // Agent or assistant enqueue
          const origin = rng() < 0.5 ? fromChat : fromAssistant;
          const msg = nextMsg("a");
          const hadStandingHold = before.paused !== null;
          trace.push(`agentEnqueue(${origin.kind},${msg.turnId})`);
          try {
            await enqueueMessage(msg, origin);
            await flushMicrotasks();
            if (hadStandingHold) {
              const after = queuedMessages(sessionId);
              const added = after.items.find((r) => r.id === msg.turnId);
              // While a standing hold exists, an agent/assistant send MUST join the hold
              if (added && after.paused !== null) {
                expect(added.held, `agent send bypassed standing hold: ${ctx}`).toBe(true);
              }
            }
          } catch (err) {
            expect(
              err instanceof QueueLimitError,
              `unexpected agentEnqueue error: ${err} (${ctx})`
            ).toBe(true);
          }
        } else if (roll < 0.39) {
          // Fresh steer (accept or refuse)
          steerMode = rng() < 0.7 ? "accept" : "refuse";
          const msg = nextMsg("s");
          const targetTurn = holder?.phase !== "preparing" ? holder?.turnId : undefined;
          const origin = rng() < 0.6 ? undefined : fromChat;
          trace.push(`steer(${steerMode},${origin?.kind ?? "person"})`);
          try {
            await steerMessage({ ...msg, turnId: targetTurn }, origin, msg.turnId);
            await flushMicrotasks();
          } catch (err) {
            expect(err instanceof QueueLimitError, `unexpected steer error: ${err} (${ctx})`).toBe(
              true
            );
          }
        } else if (roll < 0.45) {
          // Steer an existing waiting row
          const waiting = before.items.filter((r) => r.state === "waiting");
          if (waiting.length > 0) {
            const target = pick(rng, waiting);
            const fallback = rng() < 0.5 ? "front" : "in_place";
            const targetTurn = holder?.phase !== "preparing" ? holder?.turnId : undefined;
            trace.push(`steerRow(${target.id},${fallback})`);
            await steerQueuedMessage(sessionId, target.id, targetTurn, fallback);
            await flushMicrotasks();
          }
        } else if (roll < 0.52) {
          // Reorder waiting rows
          const waiting = before.items.filter((r) => r.state === "waiting");
          if (waiting.length >= 2) {
            const a = pick(rng, waiting);
            const b = rng() < 0.3 ? null : pick(rng, waiting).id;
            trace.push(`move(${a.id}->${b})`);
            moveQueuedMessage(sessionId, a.id, b);
          }
        } else if (roll < 0.58) {
          // Remove a waiting row
          const waiting = before.items.filter((r) => r.state === "waiting");
          if (waiting.length > 0) {
            const target = pick(rng, waiting);
            trace.push(`remove(${target.id})`);
            const res = removeQueuedMessage(sessionId, target.id);
            expect(res.removed, ctx).toBe(true);
          }
        } else if (roll < 0.67 && holder) {
          // Stop the active turn (by person, by agent, or unattributed)
          const byRoll = rng();
          const by = byRoll < 0.4 ? fromPerson : byRoll < 0.8 ? fromChat : undefined;
          trace.push(`stop(${by?.kind ?? "none"})`);
          await stopSession({ sessionId }, by);
          await flushMicrotasks();
        } else if (roll < 0.82 && holder) {
          // End the holding turn with various outcomes
          const endRoll = rng();
          if (endRoll < 0.35) {
            trace.push(`end(ok:${holder.turnId})`);
            endTurn(holder.turnId, "end_turn");
          } else if (endRoll < 0.55) {
            trace.push(`end(error:${holder.turnId})`);
            endTurn(holder.turnId, "error");
          } else if (endRoll < 0.75) {
            trace.push(`end(cancelled:${holder.turnId})`);
            endTurn(holder.turnId, "cancelled");
          } else if (endRoll < 0.88) {
            const resetsAt = Date.now() + 120_000;
            trace.push(`end(limit_future:${holder.turnId})`);
            emitUsageLimit(holder.turnId, resetsAt);
          } else {
            trace.push(`end(limit_no_reset:${holder.turnId})`);
            emitUsageLimit(holder.turnId, undefined);
          }
          await flushMicrotasks();
        } else if (roll < 0.9) {
          // Resume by agent — check authorization invariants strictly!
          trace.push("resume(agent)");
          const res = await resumeQueuedMessages(sessionId, fromChat);
          await flushMicrotasks();
          if (
            before.paused === "stopped" &&
            before.stoppedBy?.kind !== "session" &&
            before.stoppedBy?.kind !== "assistant"
          ) {
            expect(res.outcome, `agent resumed person/unattributed stop: ${ctx}`).toBe(
              "person_only"
            );
          }
          if (before.paused === "limit") {
            if (before.limit?.resetsAt === undefined) {
              expect(res.outcome, `agent resumed reset-less limit: ${ctx}`).toBe("person_only");
            } else if (before.limit.resetsAt > Date.now()) {
              expect(res.outcome, `agent resumed limit before reset: ${ctx}`).toBe("before_reset");
            }
          }
        } else if (roll < 0.96) {
          // Resume by person — must release every held row
          trace.push("resume(person)");
          const res = await resumeQueuedMessages(sessionId, fromPerson);
          await flushMicrotasks();
          if (res.outcome === "resumed") {
            const after = queuedMessages(sessionId);
            // Unless a newly drained turn immediately failed, no row remains held
            if (after.paused === null) {
              expect(
                after.items.every((r) => !r.held),
                `held row left after person resume: ${ctx}`
              ).toBe(true);
            }
          }
        } else {
          // Advance fake clock (exercises usage-limit scheduled continues + reset transitions)
          if (before.paused === "limit" && before.limit?.resetsAt !== undefined && rng() < 0.5) {
            trace.push("continueAfterLimit(true)");
            await Promise.resolve(continueAfterLimit(sessionId, true)).catch(() => {});
          }
          trace.push("tick(90s)");
          await vi.advanceTimersByTimeAsync(90_000);
          await flushMicrotasks();
        }

        // Priority invariant: person stop is NEVER downgraded to failed or agent stop
        // unless the hold was explicitly cleared/resumed or all held rows were removed.
        const after = queuedMessages(sessionId);
        const stillHasHeld = after.items.some((r) => r.held);
        if (
          before.paused === "stopped" &&
          before.stoppedBy?.kind === "person" &&
          stillHasHeld &&
          !trace.at(-1)!.startsWith("resume(person)")
        ) {
          expect(after.paused, `person stop downgraded: ${ctx}`).toBe("stopped");
          expect(after.stoppedBy?.kind, `person stop attribution lost: ${ctx}`).toBe("person");
        }

        assertHeldRowsDidNotStart(before, after, ctx);
        assertQueueInvariants(ctx);
      }
    }
  });

  it("exhaustively explores reachable hold/stop/limit/resume state transitions up to depth 3 (bounded BFS)", async () => {
    // Pure BFS over the real queue.ts hold state machine:
    // Start with an active turn + 1 queued row, then exhaustively apply every
    // hold/interrupt/stop/limit/send/resume transition up to depth 3, verifying
    // invariants and priority rules on every single reachable path (not random sampling).
    type Action =
      | "stop_person"
      | "stop_agent"
      | "stop_none"
      | "interrupt_fail"
      | "end_limit_no_reset"
      | "end_limit_future"
      | "person_send"
      | "agent_send"
      | "resume_agent"
      | "resume_person";

    const actions: Action[] = [
      "stop_person",
      "stop_agent",
      "stop_none",
      "interrupt_fail",
      "end_limit_no_reset",
      "end_limit_future",
      "person_send",
      "agent_send",
      "resume_agent",
      "resume_person",
    ];

    function stateSignature(): string {
      const view = queuedMessages(sessionId);
      const holdSig =
        view.paused === "stopped"
          ? `stopped:${view.stoppedBy?.kind ?? "none"}`
          : view.paused === "limit"
            ? `limit:${view.limit?.resetsAt === undefined ? "none" : "future"}`
            : String(view.paused);
      const rowSig = view.items
        .map((r) => `${r.origin ? "a" : "p"}:${r.held ? "H" : "U"}:${r.state}`)
        .join(",");
      return `${holdSig}|${rowSig}`;
    }

    async function replay(path: Action[]): Promise<string> {
      await resetSession();
      // Establish a holding turn + one waiting row
      await sendOrQueue({
        sessionId,
        turnId: "t0",
        content: "initial",
        agentHarness: "codex-app-server",
        model: "gpt-5.3-codex",
      });
      await sendOrQueue({
        sessionId,
        turnId: "q0",
        content: "queued-0",
        agentHarness: "codex-app-server",
        model: "gpt-5.3-codex",
      });
      await flushMicrotasks();

      let seqId = 0;
      for (const action of path) {
        const before = queuedMessages(sessionId);
        const turnId = chatTurns.holdingTurn(sessionId)?.turnId ?? "t0";
        const ctx = `bfs=${path.join(" -> ")} (at ${action})`;

        switch (action) {
          case "stop_person":
            onTurnNotice(sessionId, { type: "stop", turnId, by: fromPerson });
            break;
          case "stop_agent":
            onTurnNotice(sessionId, { type: "stop", turnId, by: fromChat });
            break;
          case "stop_none":
            onTurnNotice(sessionId, { type: "end", turnId, held: true, cancelled: true });
            break;
          case "interrupt_fail":
            onTurnNotice(sessionId, { type: "interrupted", turnId, cause: "failure", gone: false });
            break;
          case "end_limit_no_reset":
            onTurnNotice(sessionId, {
              type: "end",
              turnId,
              held: true,
              cancelled: false,
              limit: {},
            });
            break;
          case "end_limit_future":
            onTurnNotice(sessionId, {
              type: "end",
              turnId,
              held: true,
              cancelled: false,
              limit: { resetsAt: Date.now() + 60_000 },
            });
            break;
          case "person_send":
            await sendOrQueue({
              sessionId,
              turnId: `p-${++seqId}`,
              content: `p-${seqId}`,
              agentHarness: "codex-app-server",
              model: "gpt-5.3-codex",
            });
            break;
          case "agent_send":
            await enqueueMessage(
              {
                sessionId,
                turnId: `a-${++seqId}`,
                content: `a-${seqId}`,
                agentHarness: "codex-app-server",
                model: "gpt-5.3-codex",
              },
              fromChat
            );
            break;
          case "resume_agent": {
            const res = await resumeQueuedMessages(sessionId, fromChat);
            if (
              before.paused === "stopped" &&
              before.stoppedBy?.kind !== "session" &&
              before.stoppedBy?.kind !== "assistant"
            ) {
              expect(res.outcome, ctx).toBe("person_only");
            }
            if (before.paused === "limit") {
              expect(res.outcome, ctx).toBe(
                before.limit?.resetsAt === undefined ? "person_only" : "before_reset"
              );
            }
            break;
          }
          case "resume_person":
            await resumeQueuedMessages(sessionId, fromPerson);
            break;
        }
        await flushMicrotasks();

        const after = queuedMessages(sessionId);
        // Priority monotonicity: person stop is NEVER overwritten by agent stop, failure, or limit
        if (
          action !== "resume_person" &&
          before.paused === "stopped" &&
          before.stoppedBy?.kind === "person" &&
          after.items.some((r) => r.held)
        ) {
          expect(after.paused, ctx).toBe("stopped");
          expect(after.stoppedBy?.kind, ctx).toBe("person");
        }
        assertHeldRowsDidNotStart(before, after, ctx);
        assertQueueInvariants(ctx);
      }
      return stateSignature();
    }

    const visited = new Set<string>();
    const frontier: Action[][] = [[]];
    visited.add(await replay([]));

    const MAX_DEPTH = 3;
    let transitionsExplored = 0;

    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      const nextFrontier: Action[][] = [];
      for (const prefix of frontier) {
        for (const action of actions) {
          const candidate = [...prefix, action];
          transitionsExplored++;
          const sig = await replay(candidate);
          if (!visited.has(sig)) {
            visited.add(sig);
            nextFrontier.push(candidate);
          }
        }
      }
      frontier.length = 0;
      frontier.push(...nextFrontier);
    }

    // Confirm we actually explored a rich state space of unique hold/row combinations
    expect(visited.size).toBeGreaterThan(25);
    expect(transitionsExplored).toBeGreaterThan(100);
  }, 15_000);
});
