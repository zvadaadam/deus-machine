import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WireRequestError } from "@zvada/agent-server/client";
import {
  createUserEchoParts,
  echoMessageId,
  steerMessageId,
  WIRE_ERROR_CODES,
  type LifecycleEvent,
  type Origin,
  type TurnCancelResult,
  type TurnEndedEvent,
  type TurnStartParams,
  type TurnStartResult,
  type TurnSteerParams,
  type TurnSteerResult,
} from "@zvada/agent-server/protocol";
import * as api from "@shared/api/sessions";
import { SCHEMA_SQL } from "@shared/schema";
import { serializePastedTextTag } from "@shared/pasted-text";
import * as agent from "../../../src/services/agent/service";
import * as pastedText from "../../../src/services/pasted-text";
import {
  enqueueMessage,
  queuedMessages,
  resumeQueuedMessages,
  steerMessage,
  steerQueuedMessage,
} from "../../../src/services/agent/queue";
import { stopSession } from "../../../src/services/agent/turns";
import type { AgentLinkOptions } from "../../../src/services/agent/client";
import sessionHandlers from "../../../src/api/sessions";
import { Registry } from "../../../src/api/registry";
import { serveOperations } from "../../../src/services/query-engine";
import { sessionTools } from "../../../src/services/session-tools";
import * as toolRelay from "../../../src/services/agent/tool-relay";
import { operations } from "../../helpers";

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

const run = operations(sessionHandlers);
const fromChat: Origin = { kind: "session", sessionId: "lead", name: "Lead" };
const fromPerson: Origin = { kind: "person" };

let db: Database.Database;
let sessionId: string;
let seq: number;

function emit(event: LifecycleEvent) {
  engine.open.mock.calls[0]![0].onEnvelope({ sessionId, seq: ++seq, event });
}

function echo(turnId: string, input: TurnStartParams["input"], origin?: Origin) {
  const messageId = echoMessageId(turnId);
  const stamp = { sessionId, turnId, messageId, timestamp: seq };
  emit({
    type: "message.started",
    ...stamp,
    outputIndex: 0,
    role: "user",
    ...(origin && { origin }),
  });
  for (const [partIndex, part] of createUserEchoParts(input, turnId).entries()) {
    emit({
      type: "message.part",
      ...stamp,
      outputIndex: 0,
      partIndex,
      part: { ...part, sessionId, messageId },
    });
  }
  emit({ type: "message.ended", ...stamp });
}

function end(turnId: string, stopReason: TurnEndedEvent["stopReason"] = "end_turn") {
  emit({ type: "turn.ended", sessionId, turnId, stopReason, timestamp: seq });
}

const msg = (label: string, content = `Message ${label}`) => ({
  sessionId,
  content,
  agentHarness: "codex-app-server" as const,
  model: "gpt-5.3-codex",
});

const send = (id: string, content?: string) =>
  run(api.sendMessage, { ...msg(id, content), turnId: id });
const starts = () => engine.startTurn.mock.calls.map(([p]) => p.turnId);

beforeEach(async () => {
  db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  db.exec(`
    INSERT INTO repositories (id, name, root_path) VALUES ('r', 'repo', '/tmp/repo');
    INSERT INTO workspaces (id, repository_id, slug, state) VALUES ('w', 'r', 'checkout', 'ready');
    INSERT INTO sessions (id, workspace_id, chat) VALUES ('lead', 'w', 1);
  `);
  sessionId = crypto.randomUUID();
  db.prepare("INSERT INTO sessions (id, workspace_id, chat) VALUES (?, 'w', 2)").run(sessionId);
  seq = 0;
  serveOperations(new Registry(sessionHandlers));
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
    echo(turnId, input, origin);
  });
  engine.steerTurn.mockImplementation(async ({ steerId }) => ({
    outcome: "steered",
    steerId: steerId!,
  }));
  engine.cancelTurn.mockImplementation(async (_sid, turnId) => ({
    outcome: "cancelled",
    turnId: turnId ?? "active",
  }));
  await agent.init({});
});

afterEach(async () => {
  vi.useRealTimers();
  toolRelay.clearAll();
  await agent.shutdown();
  db.close();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("queue and steering hardening", () => {
  it("does not fire steerTurn if the turn ends while pasted-text materialization is awaiting", async () => {
    await send("active");
    const materialize = Promise.withResolvers<string>();
    vi.spyOn(pastedText, "materializeLocalChatPastedTexts").mockReturnValueOnce(
      materialize.promise
    );

    const tagged = serializePastedTextTag({
      title: "big.log",
      kind: "LOG",
      lines: 20,
      bytes: 6000,
      content: "x".repeat(6000),
    });
    const steering = run(api.steerMessage, { ...msg("paste", tagged), turnId: "active" });

    // Turn ends before disk materialization resolves.
    end("active");
    materialize.resolve(tagged);

    await expect(steering).resolves.toEqual({ outcome: "queued" });
    expect(engine.steerTurn).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(starts()).toHaveLength(2));
  });

  it("does not fire steerTurn if the turn is stopped while pasted-text materialization is awaiting", async () => {
    await send("active");
    const materialize = Promise.withResolvers<string>();
    vi.spyOn(pastedText, "materializeLocalChatPastedTexts").mockReturnValueOnce(
      materialize.promise
    );

    const tagged = serializePastedTextTag({
      title: "big.log",
      kind: "LOG",
      lines: 20,
      bytes: 6000,
      content: "y".repeat(6000),
    });
    const steering = run(api.steerMessage, { ...msg("paste", tagged), turnId: "active" });

    await stopSession({ sessionId }, fromPerson);
    materialize.resolve(tagged);

    await expect(steering).resolves.toEqual({ outcome: "queued" });
    expect(engine.steerTurn).not.toHaveBeenCalled();
    expect(queuedMessages(sessionId).items).toMatchObject([
      { state: "waiting", held: true, ownTurn: true },
    ]);
  });

  it("rolls back deterministic invalidParams steer errors instead of leaving rows unconfirmed", async () => {
    await send("active");
    engine.steerTurn.mockRejectedValueOnce(
      new WireRequestError(WIRE_ERROR_CODES.invalidParams, "a steer carries input")
    );
    await expect(run(api.steerMessage, { ...msg("bad", "   "), turnId: "active" })).rejects.toThrow(
      "a steer carries input"
    );
    expect(queuedMessages(sessionId).items).toEqual([]);
  });

  it("keeps held agent fallback steers behind unheld person waiting rows", async () => {
    // Establish a person Stop hold with H1 held, then start T2 and queue unheld person row P1.
    await send("T1");
    await enqueueMessage({ ...msg("H1"), turnId: "H1" }, fromChat);
    await stopSession({ sessionId }, fromPerson);
    end("T1", "cancelled");

    await send("T2");
    await send("P1");
    expect(queuedMessages(sessionId).items.map((r) => [r.id, !!r.held])).toEqual([
      ["P1", false],
      ["H1", true],
    ]);

    // Agent steers T2 with a fallback (refused): its held row must land AFTER unheld P1.
    engine.steerTurn.mockResolvedValueOnce({ outcome: "no_active_turn" });
    await expect(
      steerMessage({ ...msg("A-refused"), turnId: "T2" }, fromChat, "A-refused")
    ).resolves.toEqual({ outcome: "queued" });
    expect(queuedMessages(sessionId).items.map((r) => [r.id, !!r.held])).toEqual([
      ["P1", false],
      ["A-refused", true],
      ["H1", true],
    ]);

    // Agent steers T2 and T2 ends without reading it: recovered held steer stays behind P1,
    // and P1 drains first as the next turn.
    await expect(
      steerMessage({ ...msg("A-unread"), turnId: "T2" }, fromChat, "A-unread")
    ).resolves.toEqual({ outcome: "steered" });
    end("T2");
    await vi.waitFor(() => expect(starts()).toEqual(["T1", "T2", "P1"]));
    expect(queuedMessages(sessionId).items.map((r) => [r.id, !!r.held])).toEqual([
      ["A-unread", true],
      ["A-refused", true],
      ["H1", true],
    ]);
  });

  it("does not allow steerQueuedMessage(front) to move a held row ahead of unheld rows", async () => {
    await send("T1");
    await enqueueMessage({ ...msg("H1"), turnId: "H1" }, fromChat);
    await stopSession({ sessionId }, fromPerson);
    end("T1", "cancelled");

    await send("T2");
    await send("P1");
    await expect(steerQueuedMessage(sessionId, "H1", "T2", "front")).resolves.toBe("queued");
    expect(queuedMessages(sessionId).items.map((r) => r.id)).toEqual(["P1", "H1"]);
  });

  it("fences unnamed ChatBusyError with Resume and clears when a competing turn ends", async () => {
    await send("T1");
    end("T1");
    const wire = Promise.withResolvers<void>();
    engine.startTurn.mockReturnValueOnce(wire.promise);
    const lost = expect(send("T2")).rejects.toThrow("lost");
    await vi.waitFor(() => expect(starts()).toEqual(["T1", "T2"]));
    await send("R");
    wire.reject(new Error("lost"));
    await lost;

    // Resuming R hits an unnamed turnActive refusal: queue stays fenced with Resume available.
    engine.startTurn.mockRejectedValueOnce(
      new WireRequestError(WIRE_ERROR_CODES.turnActive, "busy")
    );
    await resumeQueuedMessages(sessionId, fromPerson);
    expect(queuedMessages(sessionId)).toMatchObject({
      paused: "failed",
      items: [{ id: "R", state: "waiting" }],
    });

    // Resume can retry R directly (not answered as "open").
    await expect(resumeQueuedMessages(sessionId, fromPerson)).resolves.toMatchObject({
      outcome: "resumed",
      turnId: "R",
    });
    expect(starts()).toEqual(["T1", "T2", "R", "R"]);
  });

  it("never collapses preserveTurnId agent sends onto earlier waiting rows with identical text", async () => {
    await send("active");
    await enqueueMessage(
      { ...msg("ask-1", "Same prompt"), turnId: "ask-1", preserveTurnId: true },
      fromChat
    );
    await enqueueMessage(
      { ...msg("ask-2", "Same prompt"), turnId: "ask-2", preserveTurnId: true },
      fromChat
    );
    expect(queuedMessages(sessionId).items.map((r) => r.id)).toEqual(["ask-1", "ask-2"]);
  });

  it("calls consumed callbacks on deduplicated terminal acks and chains them on duplicate hits", async () => {
    await send("active");
    const firstConsumed = vi.fn();
    const secondConsumed = vi.fn();
    await enqueueMessage({ ...msg("r1", "Update"), turnId: "r1" }, fromChat, {
      track: () => firstConsumed,
    });
    await enqueueMessage({ ...msg("r2", "Update"), turnId: "r2" }, fromChat, {
      track: () => secondConsumed,
    });

    engine.startTurn.mockResolvedValueOnce({
      sessionId,
      turnId: "r1",
      headSeq: 0,
      deduplicated: true,
      terminal: {
        type: "turn.ended",
        sessionId,
        turnId: "r1",
        stopReason: "end_turn",
        timestamp: Date.now(),
      },
    });
    end("active");
    await vi.waitFor(() => expect(queuedMessages(sessionId).items).toEqual([]));
    expect(firstConsumed).toHaveBeenCalledOnce();
    expect(secondConsumed).toHaveBeenCalledOnce();
  });

  it("clears in-memory queues and timers on agent.shutdown without invoking durable consumed hooks", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 24, 3) });
    await send("active");
    const consumed = vi.fn();
    await enqueueMessage({ ...msg("r1"), turnId: "r1" }, fromChat, { track: () => consumed });
    emit({
      type: "session.limits",
      sessionId,
      turnId: "active",
      status: "limited",
      windows: [{ id: "primary", usedPercent: 100, resetsAt: Date.now() + 120_000 }],
      timestamp: seq,
    });
    emit({
      type: "turn.ended",
      sessionId,
      turnId: "active",
      stopReason: "error",
      error: { category: "usage_limit", message: "limited" },
      timestamp: seq,
    });
    const timersBefore = vi.getTimerCount();
    await run(api.continueAfterLimit, { sessionId, on: true });
    expect(vi.getTimerCount()).toBe(timersBefore + 1);

    await agent.shutdown();
    expect(queuedMessages(sessionId)).toEqual({ paused: null, items: [] });
    expect(vi.getTimerCount()).toBe(timersBefore);
    expect(consumed).not.toHaveBeenCalled();
  });

  it("surfaces held and own-turn flags in read_queue while preserving prefix format", async () => {
    await send("active");
    await enqueueMessage({ ...msg("agent-row"), turnId: "agent-row", ownTurn: true }, fromChat);
    await stopSession({ sessionId }, fromPerson);
    await send("person-after-stop");

    const tools = sessionTools("lead").compose({ name: "deus", tools: [], call: vi.fn() });
    const result = await tools.call(
      "read_queue",
      { session: sessionId },
      {
        sessionId: "lead",
        turnId: "t",
        harness: "claude-code",
        permissionMode: "bypass_permissions",
      },
      new AbortController().signal
    );
    const text = result.content.map((p) => (p.type === "text" ? p.text : "")).join("");
    expect(text).toContain(
      '1. waiting · from the person · "Message person-after-stop" · message "person-after-stop"'
    );
    expect(text).not.toMatch(/person-after-stop.*· held/);
    expect(text).toContain(
      '2. waiting · from you · "Message agent-row" · message "agent-row" · held · own turn'
    );
  });

  it("exposes echo messageId for steering and sending rows (including retried turnIds) and omits it for waiting rows", async () => {
    await send("active");
    await send("waiting-row");
    const steerResult = await steerMessage({ ...msg("steer-now"), turnId: "active" });
    expect(steerResult).toEqual({ outcome: "steered" });
    const steerId = engine.steerTurn.mock.lastCall![0].steerId as string;

    const duringSteer = queuedMessages(sessionId).items;
    expect(duringSteer).toEqual([
      expect.objectContaining({
        state: "steering",
        text: "Message steer-now",
        messageId: `steer-${steerId}`,
      }),
      expect.objectContaining({
        id: "waiting-row",
        state: "waiting",
      }),
    ]);
    expect(duringSteer[1]?.messageId).toBeUndefined();

    // Hold user echoes on subsequent starts so the `sending` state stays observable.
    engine.startTurn.mockImplementation(async ({ turnId }) => {
      emit({ type: "turn.started", sessionId, turnId, timestamp: seq });
    });

    // End turn without reading the steer so it returns to waiting, then fail once and retry sending.
    end("active", "end_turn");
    await vi.waitFor(() => {
      const head = queuedMessages(sessionId).items[0];
      expect(head?.state).toBe("sending");
      expect(head?.messageId).toBe(`echo-${head?.id}`);
    });

    // Fail the first attempt before echo so a retry mints a fresh turnId distinct from row.id.
    const firstHead = queuedMessages(sessionId).items[0]!;
    end(firstHead.id, "error");
    await vi.waitFor(() => expect(queuedMessages(sessionId).items[0]?.state).toBe("waiting"));
    await resumeQueuedMessages(sessionId);
    await vi.waitFor(() => {
      const retried = queuedMessages(sessionId).items[0];
      expect(retried?.state).toBe("sending");
      expect(retried?.id).toBe(firstHead.id);
      const wireTurnId = engine.startTurn.mock.lastCall![0].turnId as string;
      expect(wireTurnId).not.toBe(firstHead.id);
      expect(retried?.messageId).toBe(`echo-${wireTurnId}`);
    });
  });

  it("ignores a late deterministic steerTurn rejection after userEcho already consumed the steer", async () => {
    await send("active");
    const wire = Promise.withResolvers<TurnSteerResult>();
    engine.steerTurn.mockReturnValueOnce(wire.promise);

    const steering = run(api.steerMessage, { ...msg("race"), turnId: "active" });
    await vi.waitFor(() => expect(engine.steerTurn).toHaveBeenCalledOnce());
    const steerId = engine.steerTurn.mock.lastCall![0].steerId as string;

    const messageId = steerMessageId(steerId);
    const stamp = { sessionId, turnId: "active", messageId, timestamp: seq };
    emit({ type: "message.started", ...stamp, outputIndex: 1, role: "user", steerId });
    emit({ type: "message.ended", ...stamp });

    await expect(steering).resolves.toEqual({ outcome: "steered" });
    expect(queuedMessages(sessionId).items).toEqual([]);

    // Wire rejects deterministically after echo already consumed the row: must be a silent no-op.
    wire.reject(new WireRequestError(WIRE_ERROR_CODES.invalidParams, "late reject"));
    await Promise.resolve();
    await Promise.resolve();
    expect(queuedMessages(sessionId).items).toEqual([]);
  });

  it("does not fire steerTurn if a plan approval opens while pasted-text materialization is awaiting", async () => {
    await send("active");
    await send("existing-waiting");

    const materialize = Promise.withResolvers<string>();
    vi.spyOn(pastedText, "materializeLocalChatPastedTexts").mockReturnValueOnce(
      materialize.promise
    );

    const tagged = serializePastedTextTag({
      title: "plan.log",
      kind: "LOG",
      lines: 20,
      bytes: 6000,
      content: "z".repeat(6000),
    });
    const steering = run(api.steerMessage, { ...msg("paste-card", tagged), turnId: "active" });

    // Turn opens a plan approval card while paste materialization is suspended.
    db.prepare("UPDATE sessions SET status = 'needs_plan_response' WHERE id = ?").run(sessionId);
    materialize.resolve(tagged);

    await expect(steering).resolves.toEqual({ outcome: "queued" });
    expect(engine.steerTurn).not.toHaveBeenCalled();
    // Fresh steer falls back behind existing waiting rows, matching synchronous waitingOnCard.
    expect(queuedMessages(sessionId).items.map((r) => [r.id, r.state])).toEqual([
      ["existing-waiting", "waiting"],
      [expect.any(String), "waiting"],
    ]);
  });

  it("does not resurrect an empty usage-limit hold if a delayed Continue fails after agent.shutdown", async () => {
    await send("active");
    emit({
      type: "session.limits",
      sessionId,
      turnId: "active",
      status: "limited",
      windows: [{ id: "primary", usedPercent: 100 }],
      timestamp: seq,
    });
    emit({
      type: "turn.ended",
      sessionId,
      turnId: "active",
      stopReason: "error",
      error: { category: "usage_limit", message: "limited" },
      timestamp: seq,
    });
    expect(queuedMessages(sessionId).paused).toBe("limit");

    const delayedStart = Promise.withResolvers<void>();
    engine.startTurn.mockReturnValueOnce(delayedStart.promise);
    const resuming = resumeQueuedMessages(sessionId, fromPerson);
    await vi.waitFor(() => expect(engine.startTurn).toHaveBeenCalledTimes(2));

    // Shut down engine while Continue is in flight, then reject the in-flight Continue.
    await agent.shutdown();
    delayedStart.reject(new Error("transport closed"));
    await expect(resuming).rejects.toThrow("transport closed");

    expect(queuedMessages(sessionId)).toEqual({ paused: null, items: [] });
  });

  it("isolates throwing coalesced consumed callbacks so every remaining tracker still runs", async () => {
    await send("active");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const secondConsumed = vi.fn();
    await enqueueMessage({ ...msg("c1", "Same"), turnId: "c1" }, fromChat, {
      track: () => () => {
        throw new Error("tracker failed");
      },
    });
    await enqueueMessage({ ...msg("c2", "Same"), turnId: "c2" }, fromChat, {
      track: () => secondConsumed,
    });

    await run(api.removeQueuedMessage, { sessionId, id: "c1" });
    expect(secondConsumed).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
  });
});
