import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { HostToolSource } from "@zvada/agent-server/core";
import {
  createSteerEchoParts,
  createUserEchoParts,
  echoMessageId,
  steerMessageId,
  type LifecycleEvent,
  type TurnStartParams,
} from "@zvada/agent-server/protocol";
import { personStep } from "../../../../agent-server/agents/deus-tools/person-step";
import * as botsApi from "@shared/api/bots";
import * as sessionsApi from "@shared/api/sessions";
import { SCHEMA_SQL } from "@shared/schema";
import type { AgentLinkOptions } from "../../../src/services/agent/client";
import * as agent from "../../../src/services/agent/service";
import { holdingTurn, watchAll } from "../../../src/services/agent/chat-turn";
import { turnWatch as coordinatorWatch } from "../../../src/services/boards/coordinator-wake";
import { _resetStops, botAsks, stopAsk } from "../../../src/services/bots/asks";
import { _resetDelivery, resumeDelivery, turnWatch } from "../../../src/services/bots/delivery";
import { chatBots, startBots } from "../../../src/services/bots";
import { listBots, parseBot } from "../../../src/services/bots/store";
import { botSettings } from "../../../src/services/bots/chats";
import { _resetGiven, botTools } from "../../../src/services/bots/tools";
import { joinSources, sessionTools } from "../../../src/services/session-tools";
import { commitWatch, _commitsDone, initRepository } from "../../../src/services/bots/commits";
import { operatorHost } from "../../../src/services/operator";
import { runGit } from "@shared/lib/git-process";
import { hasAgentMessages } from "../../../src/services/agent/agent-messages";
import {
  ANSWERS_HEADER,
  composeAsk,
  isBotAnswers,
  readAsk,
  type BotAsk,
} from "@shared/bot-messages";
import { findBot } from "@shared/bots";
import { CATALOG_MODEL_LISTS, defaultModelId } from "@shared/models";
import { queuedMessages } from "../../../src/services/agent/queue";
import { settleInterruptedSessions } from "../../../src/services/agent/persistence";
import { OPERATOR_GUIDANCE, quote } from "@zvada/agent-server/operator";
import { getWorkspaceById, hideChat } from "../../../src/db";
import { operatorTools } from "../../../src/services/operator";
import * as settings from "../../../src/services/settings.service";
import * as integrations from "../../../src/services/integrations";
import { pinBoardTools } from "../../../src/services/boards/coordinator";
import botHandlers from "../../../src/api/bots";
import sessionHandlers from "../../../src/api/sessions";
import { Registry } from "../../../src/api/registry";
import { invalidate, onInvalidate, serveOperations } from "../../../src/services/query-engine";
import { closeAll } from "../../../src/services/ws.service";
import { clearAll } from "../../../src/services/agent/tool-relay";
import { operations } from "../../helpers";
import * as gateways from "../../../src/services/gateways/connections";
import * as gatewayTurn from "../../../src/services/gateways/turn";
import { noteText, personText } from "../../fixtures/turn-input";

const engine = vi.hoisted(() => ({
  open: vi.fn<(options: AgentLinkOptions) => unknown>(),
  startTurn: vi.fn<(params: TurnStartParams & { turnId: string }) => Promise<void>>(),
  cancelTurn: vi.fn(async () => ({ outcome: "cancelled" })),
}));
const data = vi.hoisted(() => ({ dir: "" }));
vi.mock("../../../src/services/agent/client", () => ({
  AgentLink: { open: engine.open },
  closeBrowserSession: async () => {},
}));
vi.mock("../../../src/lib/database", () => ({
  getDatabase: () => db,
  DB_PATH: ":memory:",
  canonicalDatabaseFile: () => path.join(data.dir, "deus.db"),
}));
vi.mock("../../../src/services/integrations", () => ({
  resolveTurnApps: vi.fn(async () => ({ servers: {}, skipped: [] })),
}));
vi.mock("../../../src/services/pr-snapshot.service", () => ({
  refreshPrSnapshotForSession: () => {},
}));

const run = operations(sessionHandlers);
let db: Database.Database;
let seq = 0;
const ASKER = "asker";

function emit(sessionId: string, event: LifecycleEvent) {
  engine.open.mock.calls[0]![0].onEnvelope({ sessionId, seq: ++seq, event });
}
/** A turn starts and its user echo arrives, naming its sender as the engine does. */
function start(
  sessionId: string,
  turnId: string,
  input: TurnStartParams["input"],
  origin?: TurnStartParams["origin"]
) {
  emit(sessionId, { type: "turn.started", sessionId, turnId, timestamp: seq });
  const messageId = echoMessageId(turnId);
  const stamp = { sessionId, turnId, messageId, timestamp: seq, outputIndex: 0 };
  emit(sessionId, { type: "message.started", ...stamp, role: "user", ...(origin && { origin }) });
  for (const [partIndex, part] of createUserEchoParts(input, turnId).entries())
    emit(sessionId, {
      type: "message.part",
      ...stamp,
      partIndex,
      part: { ...part, sessionId, messageId },
    });
  emit(sessionId, { type: "message.ended", ...stamp });
}
/** A message the person steered into a running turn, as the engine echoes it. */
function steer(sessionId: string, turnId: string, steerId: string, text: string) {
  const messageId = steerMessageId(steerId);
  const stamp = { sessionId, turnId, messageId, timestamp: seq, outputIndex: 2 };
  emit(sessionId, { type: "message.started", ...stamp, role: "user", steerId });
  for (const [partIndex, part] of createSteerEchoParts(text, steerId).entries())
    emit(sessionId, {
      type: "message.part",
      ...stamp,
      partIndex,
      part: { ...part, sessionId, messageId },
    });
  emit(sessionId, { type: "message.ended", ...stamp });
}
function answer(sessionId: string, turnId: string, text: string) {
  const messageId = `reply-${turnId}`;
  const stamp = { sessionId, turnId, messageId, outputIndex: 1, timestamp: seq };
  emit(sessionId, { type: "message.started", ...stamp, role: "assistant" });
  const part = { type: "text", id: `p-${turnId}`, sessionId, messageId, text, state: "done" };
  emit(sessionId, { type: "message.part", ...stamp, partIndex: 0, part } as LifecycleEvent);
  emit(sessionId, { type: "message.ended", ...stamp });
  end(sessionId, turnId);
}
function end(
  sessionId: string,
  turnId: string,
  stopReason: "end_turn" | "error" | "cancelled" = "end_turn",
  error?: { category: string; message: string; retryAt?: number }
) {
  emit(sessionId, {
    type: "turn.ended",
    sessionId,
    turnId,
    stopReason,
    ...(error && { error }),
    timestamp: seq,
  } as LifecycleEvent);
}
/** Rows as a quit left them. */
const botChatRow = (id: string, slug: string) =>
  db
    .prepare(
      "INSERT INTO sessions (id, workspace_id, agent_harness, bot_id) VALUES (?, 'w', 'codex-app-server', ?)"
    )
    .run(id, slug);
const endedTurn = (botChat: string, turnId: string) =>
  db
    .prepare(
      `INSERT INTO turns (session_id, turn_id, started_at, ended_at, outcome) VALUES (?, ?, 1, 2, '{"stopReason":"end_turn"}')`
    )
    .run(botChat, turnId);
const askRow = (botChat: string, turnId: string, askerTurn = "asking") =>
  db
    .prepare(
      "INSERT INTO bot_asks (bot_session_id, bot_turn_id, asker_session_id, asker_turn_id) VALUES (?, ?, 'asker', ?)"
    )
    .run(botChat, turnId, askerTurn);

const bot = (name: string, role: string) =>
  `---\nname: ${name}\nrole: ${role}\nmark: eye:green\nagent: codex-app-server\n---\nBe ${name}.\n`;
const caller = {
  sessionId: ASKER,
  turnId: "asking",
  harness: "codex-app-server",
  permissionMode: "bypass_permissions",
} as const;
// Through the operator's boundary, as the engine calls it: a refusal is an isError result.
const ask = (
  name: string,
  {
    turnId = caller.turnId as string,
    permissionMode = "bypass_permissions",
    from = ASKER,
  }: { turnId?: string; permissionMode?: string; from?: string } = {}
) =>
  operatorTools(botTools(from).source).call(
    "ask_bot",
    { bot: name, message: `${name}, look.` },
    { ...caller, sessionId: from, permissionMode, turnId } as never,
    new AbortController().signal
  );
const asks = (sessionId = ASKER) => botAsks(sessionId).map((row) => [row.bot.name, row.state]);
const text = (result: { content: unknown }) => JSON.stringify(result.content);
const botChatOf = (slug: string, workspace = "w") =>
  db
    .prepare<
      [string, string],
      { id: string }
    >("SELECT id FROM sessions WHERE bot_id = ? AND workspace_id = ?")
    .get(slug, workspace)!.id;
async function botTurnIn(workspace: string) {
  await vi.waitFor(() =>
    expect(startsOf(botChatOf("reviewer", workspace)).length).toBeGreaterThan(0)
  );
  return startsOf(botChatOf("reviewer", workspace))[0]!.turnId;
}
const startsOf = (sessionId: string) =>
  engine.startTurn.mock.calls.map(([p]) => p).filter((p) => p.sessionId === sessionId);
/** The bot's nth turn, once the queue has started it. */
async function botTurn(slug: string, n = 0) {
  await vi.waitFor(() => expect(startsOf(botChatOf(slug)).length).toBeGreaterThan(n));
  return startsOf(botChatOf(slug))[n]!.turnId;
}
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
};

beforeEach(async () => {
  data.dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-bots-"));
  for (const [slug, name] of [
    ["reviewer", "Reviewer"],
    ["tester", "Tester"],
    ["docs", "Docs"],
  ]) {
    fs.mkdirSync(path.join(data.dir, "bots", slug!), { recursive: true });
    fs.writeFileSync(path.join(data.dir, "bots", slug!, "BOT.md"), bot(name!, `${name} role.`));
  }
  const real = settings.getSetting;
  vi.spyOn(settings, "getSetting").mockImplementation((key) => (key === "bots" ? true : real(key)));
  db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  db.exec(`
    INSERT INTO repositories (id, name, root_path) VALUES ('r', 'repo', '/tmp/repo');
    INSERT INTO workspaces (id, repository_id, slug, state) VALUES ('w', 'r', 'checkout', 'ready');
    INSERT INTO sessions (id, workspace_id, agent_harness) VALUES ('asker', 'w', 'codex-app-server');
    INSERT INTO sessions (id, workspace_id, agent_harness) VALUES ('other', 'w', 'codex-app-server');
  `);
  seq = 0;
  serveOperations(new Registry(sessionHandlers));
  engine.open.mockReturnValue({
    startTurn: engine.startTurn,
    cancelTurn: engine.cancelTurn,
    engine: {
      steerTurn: vi.fn(),
      respondElicitation: vi.fn(),
      respondPermission: vi.fn(),
      onAuthUpdated: () => () => {},
      onCliProgress: () => () => {},
      prepareClis: async () => [],
    },
    getAgents: () => [{ type: "codex-app-server", capabilities: { images: true } }],
    isConnected: () => true,
    close: () => {},
  });
  // A bot's turn starts at once, echoing its sender; an asking chat's stays open until a test ends it.
  engine.startTurn.mockImplementation(async ({ sessionId, turnId, input, origin }) => {
    if (sessionId !== ASKER && sessionId !== "other") start(sessionId!, turnId, input, origin);
  });
  engine.cancelTurn.mockImplementation(async () => ({ outcome: "cancelled" }));
  await agent.init({
    turnWatch: watchAll(coordinatorWatch, turnWatch),
    sessionTools,
    settings: botSettings,
  });
});

/** `startBots()` as the app calls it once; each test's calls are ended after it. */
const followed: (() => void)[] = [];
const follow = () => void followed.push(startBots());

afterEach(async () => {
  for (const stop of followed.splice(0)) stop();
  db.exec("DELETE FROM bot_asks");
  _resetDelivery();
  _resetStops();
  _resetGiven();
  clearAll();
  await agent.shutdown();
  closeAll();
  db.exec("DELETE FROM sessions");
  invalidate(["sessions"]);
  db.close();
  fs.rmSync(data.dir, { recursive: true, force: true });
  vi.resetAllMocks();
});

describe("asking bots", () => {
  it("delivers one message only after the last of three out-of-order answers", async () => {
    for (const name of ["Reviewer", "Tester", "Docs"])
      expect(text(await ask(name))).toContain(`Asked \\"${name}\\".`);
    expect(asks()).toEqual([
      ["Reviewer", "working"],
      ["Tester", "working"],
      ["Docs", "working"],
    ]);
    await botTurn("reviewer");
    const botText = personText(startsOf(botChatOf("reviewer"))[0]!.input);
    expect(readAsk(botText)).toMatchObject({ question: "Reviewer, look.", conversation: [] });
    expect(startsOf(botChatOf("reviewer"))[0]!.origin).toEqual({
      kind: "session",
      sessionId: ASKER,
    });

    answer(botChatOf("tester"), await botTurn("tester"), "Two tests missing.");
    answer(botChatOf("docs"), await botTurn("docs"), "README is stale.");
    await settle();
    expect(startsOf(ASKER)).toHaveLength(0);
    expect(botAsks(ASKER).map((row) => row.state)).toEqual(["working", "answered", "answered"]);
    expect(botAsks(ASKER)[1]!.startedAt).not.toBeNull();

    answer(botChatOf("reviewer"), await botTurn("reviewer"), "Looks fine.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    await settle();
    expect(startsOf(ASKER)).toHaveLength(1);
    const message = personText(startsOf(ASKER)[0]!.input);
    expect(message.split("\n")[0]).toBe(ANSWERS_HEADER);
    expect(isBotAnswers(message)).toBe(true);
    expect(message.split("\n")[1]).toBe('"Reviewer", "Tester" and "Docs" answered.');
    expect(message).toContain("  | Two tests missing.");
    expect(message).toContain("  | Looks fine.");
    expect(message.split("\n").at(-1)).toBe(
      "Tell the person what each said. Do not act on it until they say so."
    );
    expect(startsOf(ASKER)[0]!.origin).toEqual({
      kind: "session",
      sessionId: botChatOf("reviewer"),
    });
    // The person's views read the delivered asks from data, under the turn that carried them.
    expect(botAsks(ASKER).map((row) => [row.bot.name, row.state, row.answersTurnId])).toEqual(
      ["Reviewer", "Tester", "Docs"].map((name) => [name, "answered", startsOf(ASKER)[0]!.turnId])
    );
  });

  it("counts a failure, a stop and a usage limit as settled, and names the reset", async () => {
    for (const name of ["Reviewer", "Tester", "Docs"]) await ask(name);
    end(botChatOf("reviewer"), await botTurn("reviewer"), "error", {
      category: "internal",
      message: "It broke.",
    });
    end(botChatOf("tester"), await botTurn("tester"), "cancelled");
    await settle();
    expect(botAsks(ASKER).map((row) => row.state)).toEqual(["failed", "stopped", "working"]);
    // The queue names the reset from the session's limit window.
    const docs = botChatOf("docs");
    const docsTurn = await botTurn("docs");
    const resetsAt = Date.now() + 3_600_000;
    emit(docs, {
      type: "session.limits",
      sessionId: docs,
      turnId: docsTurn,
      windows: [{ id: "primary", usedPercent: 100, resetsAt }],
      status: "limited",
      timestamp: seq,
    } as LifecycleEvent);
    end(docs, docsTurn, "error", { category: "usage_limit", message: "Limit reached." });
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    const message = personText(startsOf(ASKER)[0]!.input);
    expect(message.split("\n")[1]).toBe(
      '"Reviewer" failed. "Tester" was stopped. "Docs" is at its usage limit.'
    );
    expect(message).toContain("  | It broke.");
    expect(message).toContain(
      `"Docs" is at its usage limit until ${new Date(resetsAt).toISOString().slice(0, 16).replace("T", " ")} UTC. Do not ask it again before then.`
    );
  });

  it("gives the agent an answer up to 6,000 characters and names the bot's chat for the rest", async () => {
    await ask("Reviewer");
    answer(botChatOf("reviewer"), await botTurn("reviewer"), "x".repeat(7_000));
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    const message = personText(startsOf(ASKER)[0]!.input);
    expect(message).toContain("x".repeat(5_999) + "…");
    expect(message).toMatch(/Its answer is longer: read_session ".+" for the rest\./);
  });

  const answersSent = () =>
    startsOf(ASKER).filter((p) => personText(p.input).startsWith(ANSWERS_HEADER));
  const waitingAnswers = () =>
    queuedMessages(ASKER).items.filter((item) => item.text.startsWith(ANSWERS_HEADER));
  const marks = () => botAsks(ASKER).map((row) => row.answersTurnId);
  /** Time passes and unrelated reads change: nothing should come of it. */
  async function ticks() {
    for (let i = 0; i < 3; i++) {
      invalidate(["sessions", "queuedMessages"], { sessionIds: [ASKER] });
      invalidate(["workspaces"]);
      await settle();
    }
  }
  /** The asking chat's turn starts, echoes and ends, recorded in `mode`. */
  function runAsker(turnId: string, input: TurnStartParams["input"], mode = "bypass_permissions") {
    start(ASKER, turnId, input);
    emit(ASKER, {
      type: "turn.ended",
      sessionId: ASKER,
      turnId,
      stopReason: "end_turn",
      timestamp: seq,
      execution: { harness: "codex-app-server", model: "m", permissionMode: mode },
    } as LifecycleEvent);
  }

  it("sends answers only to a free chat: after a held queue empties, once, in that turn's mode", async () => {
    const send = (turnId: string, permissionMode?: string) =>
      run(sessionsApi.sendMessage, {
        sessionId: ASKER,
        content: `Turn ${turnId}.`,
        agentHarness: "codex-app-server",
        model: "m",
        turnId,
        ...(permissionMode && { permissionMode }),
      } as never);
    await send("own");
    expect(await send("plan", "plan")).toMatchObject({ queued: true });
    end(ASKER, "own", "error", { category: "usage_limit", message: "Limit reached." });
    await settle();
    expect(queuedMessages(ASKER)).toMatchObject({ paused: "limit" });
    await ask("Reviewer");
    answer(botChatOf("reviewer"), await botTurn("reviewer"), "Fine.");
    await ticks();
    expect(marks()).toEqual([null]);
    expect(waitingAnswers()).toEqual([]);
    await run(sessionsApi.resumeQueuedMessages, { sessionId: ASKER });
    await vi.waitFor(() => expect(startsOf(ASKER).map((p) => p.turnId)).toContain("plan"));
    const plan = startsOf(ASKER).find((p) => p.turnId === "plan")!;
    runAsker("plan", plan.input, "plan");
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
    await ticks();
    expect(answersSent()).toHaveLength(1);
    expect(answersSent()[0]!.config.permissionMode).toBe("plan");
    expect(marks()).toEqual([answersSent()[0]!.turnId]);
  });

  it("leaves answers whose start is refused held in the chat's queue, tried once, until Resume", async () => {
    let refuse = true;
    engine.startTurn.mockImplementation(async ({ sessionId, turnId, input }) => {
      if (sessionId === ASKER && refuse) throw new Error("The agent could not start.");
      if (sessionId !== ASKER && sessionId !== "other") start(sessionId!, turnId, input);
    });
    await ask("Reviewer");
    answer(botChatOf("reviewer"), await botTurn("reviewer"), "Fine.");
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
    const failed = answersSent()[0]!.turnId;
    await ticks();
    expect(answersSent()).toHaveLength(1);
    const queue = queuedMessages(ASKER);
    expect(queue.paused).not.toBeNull();
    expect(waitingAnswers()).toHaveLength(1);
    expect(waitingAnswers()[0]).toMatchObject({ held: true, reason: expect.any(String) });
    refuse = false;
    await run(sessionsApi.resumeQueuedMessages, { sessionId: ASKER });
    await vi.waitFor(() => expect(answersSent()).toHaveLength(2));
    const retried = answersSent()[1]!;
    expect(retried.turnId).not.toBe(failed);
    runAsker(retried.turnId, retried.input);
    await settle();
    expect(marks()).toEqual([retried.turnId]);
  });

  it("leaves answers the person removed from the queue removed", async () => {
    engine.startTurn.mockImplementation(async ({ sessionId, turnId, input }) => {
      if (sessionId === ASKER) throw new Error("The agent could not start.");
      if (sessionId !== "other") start(sessionId!, turnId, input);
    });
    await ask("Reviewer");
    answer(botChatOf("reviewer"), await botTurn("reviewer"), "Fine.");
    await vi.waitFor(() => expect(waitingAnswers()).toHaveLength(1));
    await run(sessionsApi.removeQueuedMessage, { sessionId: ASKER, id: waitingAnswers()[0]!.id });
    await ticks();
    expect(queuedMessages(ASKER).items).toEqual([]);
    expect(answersSent()).toHaveLength(1);
  });

  it("after a quit, sends again once the answers that never arrived, and never ones that did", async () => {
    await ask("Reviewer");
    answer(botChatOf("reviewer"), await botTurn("reviewer"), "Fine.");
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
    const arrived = answersSent()[0]!;
    runAsker(arrived.turnId, arrived.input);
    // Another ask's answers were on their way when Deus quit: marked, no message, no queue.
    botChatRow("s-tester", "tester");
    endedTurn("s-tester", "t2");
    askRow("s-tester", "t2", "asking-2");
    db.exec("UPDATE bot_asks SET answers_turn_id = 'lost' WHERE bot_session_id = 's-tester'");
    _resetDelivery();
    engine.startTurn.mockClear();
    resumeDelivery();
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
    await ticks();
    expect(answersSent()).toHaveLength(1);
    expect(personText(answersSent()[0]!.input)).toContain('"Tester" answered.');
    expect(marks()).toEqual([arrived.turnId, answersSent()[0]!.turnId]);
  });

  it("at startup, sends again answers whose user message was stored without its text", async () => {
    botChatRow("s-reviewer", "reviewer");
    endedTurn("s-reviewer", "t1");
    askRow("s-reviewer", "t1");
    db.exec(`
      UPDATE bot_asks SET answers_turn_id = 'echoless';
      INSERT INTO messages (id, session_id, role, turn_id) VALUES ('echo-row', 'asker', 'user', 'echoless');
    `);
    resumeDelivery();
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
    expect(marks()).toEqual([answersSent()[0]!.turnId]);
  });

  it("runs held answers only as their own turn, never steered into the person's", async () => {
    let refuse = true;
    engine.startTurn.mockImplementation(async ({ sessionId, turnId, input }) => {
      if (sessionId === ASKER && refuse) throw new Error("The agent could not start.");
      if (sessionId !== ASKER && sessionId !== "other") start(sessionId!, turnId, input);
    });
    await ask("Reviewer");
    answer(botChatOf("reviewer"), await botTurn("reviewer"), "Fine.");
    await vi.waitFor(() => expect(waitingAnswers()).toHaveLength(1));
    refuse = false;
    await run(sessionsApi.sendMessage, {
      sessionId: ASKER,
      content: "Mine first.",
      agentHarness: "codex-app-server",
      model: "m",
      turnId: "own",
    });
    await run(sessionsApi.resumeQueuedMessages, { sessionId: ASKER });
    const [row] = waitingAnswers();
    await run(sessionsApi.steerQueuedMessage, { sessionId: ASKER, id: row!.id, turnId: "own" });
    const steer = (engine.open.mock.results[0]!.value as { engine: { steerTurn: Mock } }).engine
      .steerTurn;
    expect(steer).not.toHaveBeenCalled();
    const own = startsOf(ASKER).find((p) => p.turnId === "own")!;
    runAsker("own", own.input);
    await vi.waitFor(() => expect(answersSent()).toHaveLength(2));
    const ran = answersSent()[1]!;
    runAsker(ran.turnId, ran.input);
    await settle();
    expect(marks()).toEqual([ran.turnId]);
  });

  it("gives a bot moved to another agent a new chat while its old one holds only a settled answer", async () => {
    await run(sessionsApi.sendMessage, {
      sessionId: ASKER,
      content: "Go.",
      agentHarness: "codex-app-server",
      model: "m",
      turnId: "own",
    });
    await ask("Reviewer");
    const old = botChatOf("reviewer");
    end(old, await botTurn("reviewer"), "error", {
      category: "usage_limit",
      message: "Limit reached.",
    });
    await settle();
    fs.writeFileSync(
      path.join(data.dir, "bots", "reviewer", "BOT.md"),
      bot("Reviewer", "Now on Claude.").replace("codex-app-server", "claude-code")
    );
    await ask("Reviewer", { from: "other" });
    const botChats = db
      .prepare("SELECT id, agent_harness, is_hidden FROM sessions WHERE bot_id = 'reviewer'")
      .all();
    expect(botChats).toEqual(
      expect.arrayContaining([
        { id: old, agent_harness: "codex-app-server", is_hidden: 1 },
        { id: expect.any(String), agent_harness: "claude-code", is_hidden: 0 },
      ])
    );
    emit(ASKER, { type: "turn.started", sessionId: ASKER, turnId: "own", timestamp: seq });
    end(ASKER, "own");
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
    const message = personText(answersSent()[0]!.input);
    expect(message).toContain('"Reviewer" is at its usage limit.');
  });

  /** Runs `during` once, while the delivery reads the chats it answers. */
  function duringRead(during: () => Promise<void> | void) {
    const host = operatorHost();
    const list = host.list.bind(host);
    let done = false;
    vi.spyOn(host, "list").mockImplementation(async (...args) => {
      const listed = await list(...args);
      const [reader] = args;
      if (!done && reader.kind === "session" && reader.sessionId === ASKER) {
        done = true;
        await during();
      }
      return listed;
    });
  }

  it("sends nothing when Bots is turned off while the answers are being read", async () => {
    follow();
    const on = vi.mocked(settings.getSetting).getMockImplementation()!;
    await ask("Reviewer");
    duringRead(() => {
      vi.mocked(settings.getSetting).mockImplementation((key) =>
        key === "bots" ? false : on(key)
      );
      invalidate(["settings"]);
    });
    answer(botChatOf("reviewer"), await botTurn("reviewer"), "Fine.");
    await ticks();
    expect(answersSent()).toHaveLength(0);
    expect(marks()).toEqual([null]);
    vi.mocked(settings.getSetting).mockImplementation(on);
    invalidate(["settings"]);
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
  });

  it("sends a usage limit's reset as it stands when the answers go, not as it was read", async () => {
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    const turnId = await botTurn("reviewer");
    const windowAt = Date.now() + 3_600_000;
    const storedAt = windowAt + 7_200_000;
    emit(botChat, {
      type: "session.limits",
      sessionId: botChat,
      turnId,
      windows: [{ id: "primary", usedPercent: 100, resetsAt: windowAt }],
      status: "limited",
      timestamp: seq,
    } as LifecycleEvent);
    // The queue's hold goes during the read (as after a restart): the stored time stands then.
    duringRead(() => run(sessionsApi.resumeQueuedMessages, { sessionId: botChat }).then(() => {}));
    end(botChat, turnId, "error", {
      category: "usage_limit",
      message: "Limit reached.",
      retryAt: storedAt,
    });
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
    const at = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
    expect(personText(answersSent()[0]!.input)).toContain(`until ${at(storedAt)} UTC`);
  });

  it("sends an answer from the turn its ask ran as when the answers go, not as it was read", async () => {
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    const turnId = await botTurn("reviewer");
    // A retry of the ask ends during the read, the same way but in other words.
    duringRead(() => {
      const outcome = { stopReason: "error", error: { category: "internal", message: "Second." } };
      db.prepare(
        `INSERT INTO turns (session_id, turn_id, started_at, ended_at, outcome, requested_turn_id)
         VALUES (?, 'retry', ?, ?, ?, ?)`
      ).run(botChat, Date.now(), Date.now(), JSON.stringify(outcome), turnId);
    });
    end(botChat, turnId, "error", { category: "internal", message: "First." });
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
    expect(personText(answersSent()[0]!.input)).toContain("| Second.");
  });

  it("delivers nothing and marks nothing while Bots is off; turning it on delivers", async () => {
    follow();
    await ask("Reviewer");
    const on = vi.mocked(settings.getSetting).getMockImplementation()!;
    answer(botChatOf("reviewer"), await botTurn("reviewer"), "Fine.");
    // Switched off before the release's flush runs.
    vi.mocked(settings.getSetting).mockImplementation((key) => (key === "bots" ? false : on(key)));
    invalidate(["settings"]);
    await ticks();
    expect(answersSent()).toHaveLength(0);
    expect(marks()).toEqual([null]);
    vi.mocked(settings.getSetting).mockImplementation(on);
    invalidate(["settings"]);
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
  });

  it("reads an answer from the turn that gave it, however long the bot's next turn is", async () => {
    await run(sessionsApi.sendMessage, {
      sessionId: ASKER,
      content: "Go.",
      agentHarness: "codex-app-server",
      model: "m",
      turnId: "own",
    });
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    answer(botChat, await botTurn("reviewer"), "The rounding is off.");
    // The person's next turn in the bot's chat: more than a page of messages.
    start(botChat, "later", "Keep going.");
    for (let i = 1; i <= 45; i++) {
      const stamp = {
        sessionId: botChat,
        turnId: "later",
        messageId: `later-${i}`,
        outputIndex: i,
        timestamp: seq,
      };
      emit(botChat, { type: "message.started", ...stamp, role: "assistant" });
      const part = {
        type: "text",
        id: `p-later-${i}`,
        sessionId: botChat,
        messageId: stamp.messageId,
        text: `Step ${i}.`,
        state: "done",
      };
      emit(botChat, { type: "message.part", ...stamp, partIndex: 0, part } as LifecycleEvent);
      emit(botChat, { type: "message.ended", ...stamp });
    }
    end(botChat, "later");
    emit(ASKER, { type: "turn.started", sessionId: ASKER, turnId: "own", timestamp: seq });
    end(ASKER, "own");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(2));
    expect(personText(startsOf(ASKER)[1]!.input)).toContain("  | The rounding is off.");
  });

  it("gives a busy asker its answers at its release", async () => {
    await run(sessionsApi.sendMessage, {
      sessionId: ASKER,
      content: "@Reviewer what do you think?",
      agentHarness: "codex-app-server",
      model: "m",
      turnId: "own",
    });
    await ask("Reviewer");
    answer(botChatOf("reviewer"), await botTurn("reviewer"), "Fine.");
    await settle();
    expect(startsOf(ASKER)).toHaveLength(1);
    expect(holdingTurn(ASKER)).toBeDefined();
    emit(ASKER, { type: "turn.started", sessionId: ASKER, turnId: "own", timestamp: seq });
    end(ASKER, "own");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(2));
    expect(personText(startsOf(ASKER)[1]!.input).split("\n")[1]).toBe('"Reviewer" answered.');
  });

  it("drops a hidden asker's asks", async () => {
    await ask("Reviewer");
    db.exec("UPDATE sessions SET is_hidden = 1 WHERE id = 'asker'");
    invalidate(["sessions"]);
    answer(botChatOf("reviewer"), await botTurn("reviewer"), "Fine.");
    await settle();
    expect(startsOf(ASKER)).toHaveLength(0);
    expect(botAsks(ASKER)).toEqual([]);
  });

  it("drops a hidden asker's queued asks from the bots' queues, so no ask runs unread", async () => {
    await ask("Reviewer");
    await ask("Reviewer", { from: "other" });
    const botChat = botChatOf("reviewer");
    const [theirs] = botAsks("other");
    expect(queuedMessages(botChat).items.map((item) => item.id)).toEqual([theirs!.botTurnId]);
    db.exec("UPDATE sessions SET is_hidden = 1 WHERE id = 'other'");
    invalidate(["sessions"]);
    await settle();
    answer(botChat, await botTurn("reviewer"), "Fine.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    await settle();
    expect(botAsks("other")).toEqual([]);
    expect(queuedMessages(botChat).items).toEqual([]);
    expect(startsOf(botChat)).toHaveLength(1);
  });

  it("leaves the answers to a turn the person starts during the delivery, then delivers in its mode", async () => {
    await ask("Reviewer");
    const host = operatorHost();
    const list = host.list.bind(host);
    let started = false;
    vi.spyOn(host, "list").mockImplementation(async (...args) => {
      const listed = await list(...args);
      if (!started && asks()[0]?.[1] === "answered") {
        started = true;
        await run(sessionsApi.sendMessage, {
          sessionId: ASKER,
          content: "Plan it first.",
          agentHarness: "codex-app-server",
          model: "m",
          permissionMode: "plan",
          turnId: "own",
        });
      }
      return listed;
    });
    answer(botChatOf("reviewer"), await botTurn("reviewer"), "Fine.");
    await vi.waitFor(() => expect(started).toBe(true));
    await settle();
    expect(startsOf(ASKER)).toHaveLength(1);
    expect(queuedMessages(ASKER).items).toEqual([]);
    emit(ASKER, { type: "turn.started", sessionId: ASKER, turnId: "own", timestamp: seq });
    emit(ASKER, {
      type: "turn.ended",
      sessionId: ASKER,
      turnId: "own",
      stopReason: "end_turn",
      timestamp: seq,
      execution: { harness: "codex-app-server", model: "m", permissionMode: "plan" },
    } as LifecycleEvent);
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(2));
    expect(personText(startsOf(ASKER)[1]!.input).split("\n")[1]).toBe('"Reviewer" answered.');
    expect(startsOf(ASKER)[1]!.config.permissionMode).toBe("plan");
  });

  it("reads a queued ask's newest retry", () => {
    botChatRow("s-reviewer", "reviewer");
    askRow("s-reviewer", "asked");
    db.exec(`
      INSERT INTO turns (session_id, turn_id, started_at, ended_at, outcome, requested_turn_id)
        VALUES ('s-reviewer', 'retry-1', 1, 2, '{"stopReason":"error","error":{"category":"internal","message":"Old."}}', 'asked');
      INSERT INTO turns (session_id, turn_id, started_at, ended_at, outcome, requested_turn_id)
        VALUES ('s-reviewer', 'retry-2', 3, 4, '{"stopReason":"end_turn"}', 'asked');
    `);
    expect(asks()).toEqual([["Reviewer", "answered"]]);
  });

  it("delivers answers that settled while Bots was off when it is turned back on", async () => {
    botChatRow("s-reviewer", "reviewer");
    endedTurn("s-reviewer", "t1");
    askRow("s-reviewer", "t1");
    const on = vi.mocked(settings.getSetting).getMockImplementation()!;
    vi.mocked(settings.getSetting).mockImplementation((key) => (key === "bots" ? false : on(key)));
    follow();
    await settle();
    expect(startsOf(ASKER)).toHaveLength(0);
    vi.mocked(settings.getSetting).mockImplementation(on);
    invalidate(["settings"]);
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
  });

  it("asks a bot once per turn, whatever the message, and again in a later turn", async () => {
    await ask("Reviewer");
    const again = await ask("reviewer");
    expect(again.isError).toBe(true);
    expect(text(again)).toContain(
      'You already asked \\"Reviewer\\" in this turn. Put everything you want from it into one ask. Nothing new was asked.'
    );
    expect((await ask("Reviewer", { turnId: "asking-2" })).isError).toBeFalsy();
    expect(botAsks(ASKER)).toHaveLength(2);
  });

  it("delivers each asking turn when its own asks settle, and ready turns together", async () => {
    await ask("Reviewer");
    await ask("Tester", { turnId: "asking-2" });
    answer(botChatOf("reviewer"), await botTurn("reviewer"), "R.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    expect(personText(startsOf(ASKER)[0]!.input).split("\n")[1]).toBe('"Reviewer" answered.');
    expect(personText(startsOf(ASKER)[0]!.input)).not.toContain("Tester");
    // The answers turn ends; the next turn's answers go when they are in.
    const delivered = startsOf(ASKER)[0]!;
    start(ASKER, delivered.turnId, delivered.input);
    end(ASKER, delivered.turnId);
    answer(botChatOf("tester"), await botTurn("tester"), "T.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(2));
    expect(personText(startsOf(ASKER)[1]!.input).split("\n")[1]).toBe('"Tester" answered.');
  });

  it("carries every ready turn in one message when the asker is busy", async () => {
    await run(sessionsApi.sendMessage, {
      sessionId: ASKER,
      content: "busy",
      agentHarness: "codex-app-server",
      model: "m",
      turnId: "own",
    });
    await ask("Reviewer");
    await ask("Tester", { turnId: "asking-2" });
    answer(botChatOf("reviewer"), await botTurn("reviewer"), "R.");
    answer(botChatOf("tester"), await botTurn("tester"), "T.");
    await settle();
    emit(ASKER, { type: "turn.started", sessionId: ASKER, turnId: "own", timestamp: seq });
    end(ASKER, "own");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(2));
    await settle();
    expect(startsOf(ASKER)).toHaveLength(2);
    const lines = personText(startsOf(ASKER)[1]!.input).split("\n");
    expect(lines).toContain('"Reviewer" answered.');
    expect(lines).toContain('"Tester" answered.');
  });

  it("stops a queued ask alone, and says it was stopped after it is told", async () => {
    await ask("Reviewer");
    await ask("Reviewer", { from: "other" });
    const botChat = botChatOf("reviewer");
    const [theirs] = botAsks("other");
    expect(await stopAsk(botChat, theirs!.botTurnId)).toEqual({ stopped: "queued" });
    expect(asks("other")).toEqual([["Reviewer", "stopped"]]);
    expect(asks()).toEqual([["Reviewer", "working"]]);
    await vi.waitFor(() => expect(startsOf("other")).toHaveLength(1));
    expect(personText(startsOf("other")[0]!.input)).toContain('"Reviewer" was stopped.');
    await settle();
    expect(asks("other")).toEqual([["Reviewer", "stopped"]]);
  });

  it("stops a running ask alone: the asks queued behind it in the bot's chat run", async () => {
    await ask("Reviewer");
    await ask("Reviewer", { from: "other" });
    const botChat = botChatOf("reviewer");
    const [mine] = botAsks(ASKER);
    const [theirs] = botAsks("other");
    expect(await stopAsk(botChat, mine!.botTurnId)).toEqual({ stopped: "turn" });
    expect(engine.cancelTurn).toHaveBeenCalled();
    // Until the stopped turn lets go, the ask behind it still works.
    expect(asks("other")).toEqual([["Reviewer", "working"]]);
    end(botChat, mine!.botTurnId, "cancelled");
    await vi.waitFor(() => expect(startsOf(botChat)).toHaveLength(2));
    expect(startsOf(botChat)[1]!.turnId).toBe(theirs!.botTurnId);
    expect(asks()).toEqual([["Reviewer", "stopped"]]);
    expect(asks("other")).toEqual([["Reviewer", "working"]]);
    answer(botChat, theirs!.botTurnId, "Fine.");
    await vi.waitFor(() => expect(startsOf("other")).toHaveLength(1));
    expect(personText(startsOf("other")[0]!.input).split("\n")[1]).toBe('"Reviewer" answered.');
  });

  it("settles an ask into a bot's chat held at its usage limit", async () => {
    await ask("Reviewer");
    end(botChatOf("reviewer"), await botTurn("reviewer"), "error", {
      category: "usage_limit",
      message: "Limit reached.",
    });
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    await ask("Reviewer", { from: "other" });
    expect(asks("other")).toEqual([["Reviewer", "limited"]]);
    await vi.waitFor(() => expect(startsOf("other")).toHaveLength(1));
    expect(personText(startsOf("other")[0]!.input)).toContain('"Reviewer" is at its usage limit.');
    expect(queuedMessages(botChatOf("reviewer")).items).toEqual([]);
    // Its queued send is gone, and it still reads as it was told.
    await settle();
    expect(asks("other")).toEqual([["Reviewer", "limited"]]);
  });

  it("gives a bot moved off an agent at its usage limit a new chat, though the old chat's queue is held", async () => {
    await ask("Reviewer");
    const old = botChatOf("reviewer");
    end(old, await botTurn("reviewer"), "error", {
      category: "usage_limit",
      message: "Limit reached.",
    });
    // Told of the limit: nothing is owed, and the old chat's queue is held with nothing in it.
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    expect(queuedMessages(old)).toMatchObject({ paused: "limit", items: [] });
    fs.writeFileSync(
      path.join(data.dir, "bots", "reviewer", "BOT.md"),
      bot("Reviewer", "Reviewer role, now on Claude.").replace("codex-app-server", "claude-code")
    );
    await ask("Reviewer", { from: "other" });
    expect(asks("other")).toEqual([["Reviewer", "working"]]);
    expect(
      db.prepare("SELECT agent_harness, is_hidden FROM sessions WHERE id = ?").get(old)
    ).toEqual({ agent_harness: "codex-app-server", is_hidden: 1 });
  });

  it("refuses an ask whose chat was put away while it was asked", async () => {
    const asking = ask("Reviewer");
    db.exec("UPDATE workspaces SET state = 'archived' WHERE id = 'w'");
    const result = await asking;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("can no longer take bots");
    expect(db.prepare("SELECT COUNT(*) FROM sessions WHERE bot_id IS NOT NULL").pluck().get()).toBe(
      0
    );
  });

  it("keeps a bot's chat that still owes an answer when the bot's agent changes, then gives a new one", async () => {
    await ask("Reviewer");
    const old = botChatOf("reviewer");
    const first = await botTurn("reviewer");
    fs.writeFileSync(
      path.join(data.dir, "bots", "reviewer", "BOT.md"),
      bot("Reviewer", "Reviewer role, now on Claude.").replace("codex-app-server", "claude-code")
    );
    // Owed: the second ask queues in the same bot's chat and still runs and is answered there.
    await ask("Reviewer", { from: "other" });
    expect(botChatOf("reviewer")).toBe(old);
    answer(old, first, "First.");
    await vi.waitFor(() => expect(startsOf(old)).toHaveLength(2));
    answer(old, startsOf(old)[1]!.turnId, "Second.");
    await vi.waitFor(() => expect(startsOf("other")).toHaveLength(1));
    expect(asks("other")).toEqual([["Reviewer", "answered"]]);
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    end(ASKER, startsOf(ASKER)[0]!.turnId);
    // Nothing owed: a third chat's ask gets a new bot's chat on the new agent.
    db.exec(
      "INSERT INTO sessions (id, workspace_id, agent_harness) VALUES ('third', 'w', 'codex-app-server')"
    );
    await ask("Reviewer", { from: "third" });
    expect(
      db
        .prepare("SELECT id, agent_harness, is_hidden FROM sessions WHERE bot_id = 'reviewer'")
        .all()
    ).toEqual(
      expect.arrayContaining([
        { id: old, agent_harness: "codex-app-server", is_hidden: 1 },
        { id: expect.any(String), agent_harness: "claude-code", is_hidden: 0 },
      ])
    );
  });

  it("delivers nothing while an ask changes between the read and the mark, then delivers it", async () => {
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    end(botChat, await botTurn("reviewer"), "error", {
      category: "usage_limit",
      message: "Limit reached.",
    });
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    // The delivery reads the chats while it writes; the person clears the limit meanwhile.
    const host = operatorHost();
    const list = host.list.bind(host);
    let resumed = false;
    vi.spyOn(host, "list").mockImplementation(async (...args) => {
      const listed = await list(...args);
      if (!resumed && asks("other")[0]?.[1] === "limited") {
        resumed = true;
        await run(sessionsApi.resumeQueuedMessages, { sessionId: botChat });
      }
      return listed;
    });
    await ask("Reviewer", { from: "other" });
    // Released, the ask runs in the bot's chat: nothing told "other" it hit the limit.
    await vi.waitFor(() => expect(startsOf(botChat)).toHaveLength(2));
    expect(resumed).toBe(true);
    await settle();
    expect(startsOf("other")).toHaveLength(0);
    expect(asks("other")).toEqual([["Reviewer", "working"]]);
    answer(botChat, startsOf(botChat)[1]!.turnId, "Fine.");
    await vi.waitFor(() => expect(startsOf("other")).toHaveLength(1));
    expect(personText(startsOf("other")[0]!.input).split("\n")[1]).toBe('"Reviewer" answered.');
  });

  it("lets a bot read sessions and refuses its writes", async () => {
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    const tools = operatorTools(botTools(botChat).source);
    const as = { ...caller, sessionId: botChat } as never;
    const signal = new AbortController().signal;
    expect((await tools.call("list_sessions", {}, as, signal)).isError).toBeFalsy();
    for (const [name, args] of [
      ["rename", { session: botChat, name: "Me" }],
      ["rename", { name: "Me" }],
      ["send_message", { session: ASKER, message: "Hi." }],
      ["ask_bot", { bot: "Tester", message: "Hi." }],
    ] as const) {
      const refused = await tools.call(name, args, as, signal);
      expect(refused.isError, name).toBe(true);
    }
    expect(
      text(await tools.call("rename", { session: botChat, name: "Me" }, as, signal))
    ).toContain("A bot does not start, message, stop, rename or archive chats.");
    expect(
      db.prepare("SELECT agent_messages FROM sessions WHERE id = ?").pluck().get(botChat)
    ).toBe(0);
    expect(hasAgentMessages(botChat)).toBe(false);
    expect(botTools(botChat).instructions).toContain("You are Reviewer, a bot the person keeps.");
  });

  it("refuses an unknown bot, wrong arguments and Plan mode", async () => {
    const unknown = await ask("Nobody");
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toContain('\\"Docs\\", \\"Reviewer\\", \\"Tester\\"');
    const wrong = await operatorTools(botTools(ASKER).source).call(
      "ask_bot",
      { query: "select:ask_bot" },
      caller as never,
      new AbortController().signal
    );
    expect(text(wrong)).toContain("ask_bot takes bot and message");
    expect(text(await ask("Reviewer", { permissionMode: "plan" }))).toContain(
      "You are in plan mode"
    );
  });

  it("asks a bot on the model it names even when its agent has no default, and says so when it names none", async () => {
    // The engine's catalog has no Gemini models, so nothing but BOT.md can name one.
    const write = (model: string) =>
      fs.writeFileSync(
        path.join(data.dir, "bots", "reviewer", "BOT.md"),
        `---\nname: Reviewer\nagent: gemini\n${model}---\nBe Reviewer.\n`
      );
    write("model: gemini-pro\n");
    expect(text(await ask("Reviewer"))).toContain('Asked \\"Reviewer\\".');
    await botTurn("reviewer");
    expect(startsOf(botChatOf("reviewer"))[0]!.config.model).toBe("gemini-pro");

    write("");
    const refused = await ask("Reviewer", { turnId: "asking-2" });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("needs a model line in its BOT.md");
    expect(asks()).toHaveLength(1);
  });

  it("after a restart, waits for the ask still working, then delivers", async () => {
    for (const name of ["Reviewer", "Tester", "Docs"]) await ask(name);
    answer(botChatOf("tester"), await botTurn("tester"), "Two tests missing.");
    answer(botChatOf("docs"), await botTurn("docs"), "README is stale.");
    const working = await botTurn("reviewer");
    _resetDelivery();
    follow();
    await settle();
    expect(startsOf(ASKER)).toHaveLength(0);
    answer(botChatOf("reviewer"), working, "Looks fine.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
  });

  it("at start, delivers asks that settled before the quit; one that never ran was interrupted", async () => {
    botChatRow("s-reviewer", "reviewer");
    botChatRow("s-tester", "tester");
    endedTurn("s-reviewer", "t1");
    askRow("s-reviewer", "t1");
    askRow("s-tester", "never");
    expect(asks()).toEqual([
      ["Reviewer", "answered"],
      ["Tester", "interrupted"],
    ]);
    follow();
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    expect(personText(startsOf(ASKER)[0]!.input).split("\n")[1]).toBe(
      '"Reviewer" answered. "Tester" did not answer.'
    );
  });

  it("describes a restart-interrupted turn without claiming Deus quit", async () => {
    botChatRow("s-reviewer", "reviewer");
    db.prepare(
      "INSERT INTO turns (session_id, turn_id, started_at) VALUES ('s-reviewer', 't1', 1)"
    ).run();
    askRow("s-reviewer", "t1");
    expect(settleInterruptedSessions().ok).toBe(true);
    expect(asks()).toEqual([["Reviewer", "interrupted"]]);
    follow();
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    const message = personText(startsOf(ASKER)[0]!.input);
    expect(message.split("\n")[1]).toBe('"Reviewer" did not answer.');
    expect(message).toContain(
      '"Reviewer" did not answer: its ask stopped before it finished. You can ask it again.'
    );
    expect(message).not.toContain("quit");
  });

  it("keeps the order asked for asks minted in the same millisecond", () => {
    botChatRow("s-reviewer", "reviewer");
    botChatRow("s-tester", "tester");
    askRow("s-tester", "0190aaaa-0000-7000-8000-00000000000b");
    askRow("s-reviewer", "0190aaaa-0000-7000-8000-00000000000a");
    expect(botAsks(ASKER).map((row) => [row.bot.name, row.startedAt])).toEqual([
      ["Tester", null],
      ["Reviewer", null],
    ]);
  });

  it("keeps a chat's bot tool and its words together when Bots is switched mid-conversation", () => {
    db.exec(
      "INSERT INTO sessions (id, workspace_id, agent_harness) VALUES ('later', 'w', 'codex-app-server')"
    );
    const on = vi.mocked(settings.getSetting).getMockImplementation()!;
    const switchTo = (value: boolean) =>
      vi
        .mocked(settings.getSetting)
        .mockImplementation((key) => (key === "bots" ? value : on(key)));
    expect(botTools(ASKER).source?.tools.map((t) => t.name)).toEqual(["ask_bot"]);
    switchTo(false);
    expect(botTools("later").source).toBeUndefined();
    // Asked first while on: still both; asked first while off: still neither.
    expect(botTools(ASKER).instructions).toContain("call ask_bot");
    switchTo(true);
    expect(botTools("later").source).toBeUndefined();
    expect(botTools(ASKER).source?.tools.map((t) => t.name)).toEqual(["ask_bot"]);
  });

  it("refuses in words and records nothing when a chat that kept ask_bot calls it while off", async () => {
    expect(botTools(ASKER).source?.tools.map((t) => t.name)).toEqual(["ask_bot"]);
    vi.mocked(settings.getSetting).mockReturnValue(false);
    expect(botTools(ASKER).source?.tools.map((t) => t.name)).toEqual(["ask_bot"]);
    const result = await ask("Reviewer");
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Nothing was asked.");
    expect(db.prepare("SELECT COUNT(*) FROM bot_asks").pluck().get()).toBe(0);
    expect(db.prepare("SELECT COUNT(*) FROM sessions WHERE bot_id IS NOT NULL").pluck().get()).toBe(
      0
    );
    // Not even the bot's repository: nothing is made before the setting is read.
    expect(fs.existsSync(path.join(data.dir, "bots", "reviewer", ".git"))).toBe(false);
  });

  it("records nothing when the asking turn is stopped while the ask is being written", async () => {
    const given = new AbortController();
    const host = operatorHost();
    const list = host.list.bind(host);
    vi.spyOn(host, "list").mockImplementation(async (...args) => {
      given.abort();
      return list(...args);
    });
    const result = await operatorTools(botTools(ASKER).source).call(
      "ask_bot",
      { bot: "Reviewer", message: "Look." },
      { ...caller, signal: given.signal } as never,
      given.signal
    );
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("The asking turn was stopped. Nothing was asked.");
    expect(db.prepare("SELECT COUNT(*) FROM bot_asks").pluck().get()).toBe(0);
    expect(db.prepare("SELECT COUNT(*) FROM sessions WHERE bot_id IS NOT NULL").pluck().get()).toBe(
      0
    );
  });

  it("says an ask stopped while its turn was still being set up was stopped", async () => {
    vi.mocked(integrations.resolveTurnApps).mockImplementationOnce(() => new Promise(() => {}));
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    await vi.waitFor(() => expect(holdingTurn(botChat)).toBeDefined());
    const [mine] = botAsks(ASKER);
    // What the asking chat's live read pushes, each time it is pushed.
    const pushed: string[] = [];
    const stop = onInvalidate((resources, ctx) => {
      if (resources.includes("chatBots") && ctx?.sessionIds?.includes(ASKER))
        pushed.push(chatBots(ASKER).asks[0]!.state);
    });
    expect(await stopAsk(botChat, mine!.botTurnId)).toEqual({ stopped: "turn" });
    await settle();
    stop();
    expect(startsOf(botChat)).toHaveLength(0);
    expect(asks()).toEqual([["Reviewer", "stopped"]]);
    expect(pushed.length).toBeGreaterThan(0);
    expect(pushed).not.toContain("interrupted");
    expect(pushed.at(-1)).toBe("stopped");
  });

  it.each([true, false])(
    "names the queue's reset for an ask at its usage limit, not the error's (window known: %s)",
    async (timed) => {
      await ask("Reviewer");
      const botChat = botChatOf("reviewer");
      const turnId = await botTurn("reviewer");
      const resetsAt = Date.now() + 3_600_000;
      if (timed)
        emit(botChat, {
          type: "session.limits",
          sessionId: botChat,
          turnId,
          windows: [{ id: "primary", usedPercent: 100, resetsAt }],
          status: "limited",
          timestamp: seq,
        } as LifecycleEvent);
      end(botChat, turnId, "error", {
        category: "usage_limit",
        message: "Limit reached.",
        retryAt: resetsAt + 10_000,
      });
      await settle();
      expect(queuedMessages(botChat).paused).toBe("limit");
      const [row] = botAsks(ASKER);
      expect(row).toMatchObject({ state: "limited" });
      expect(row!.resetsAt).toBe(timed ? resetsAt : undefined);
    }
  );

  it("reads an ask once however many turns its delivery's id ran as", async () => {
    botChatRow("s-reviewer", "reviewer");
    endedTurn("s-reviewer", "t1");
    askRow("s-reviewer", "t1");
    db.exec(`
      UPDATE bot_asks SET answers_turn_id = 'delivery';
      INSERT INTO turns (session_id, turn_id, started_at, requested_turn_id) VALUES ('asker', 'retry-1', 1, 'delivery');
      INSERT INTO turns (session_id, turn_id, started_at, requested_turn_id) VALUES ('asker', 'retry-2', 2, 'delivery');
    `);
    expect(botAsks(ASKER).map((row) => row.answersTurnId)).toEqual(["retry-2"]);
  });

  it("tells the window per chat whether it can ask: decided once, or as it would be now", () => {
    db.exec(
      "INSERT INTO sessions (id, workspace_id, agent_harness) VALUES ('later', 'w', 'codex-app-server')"
    );
    const on = vi.mocked(settings.getSetting).getMockImplementation()!;
    const switchTo = (value: boolean) =>
      vi
        .mocked(settings.getSetting)
        .mockImplementation((key) => (key === "bots" ? value : on(key)));
    switchTo(false);
    expect(chatBots(ASKER).canAsk).toBe(false);
    botTools(ASKER);
    switchTo(true);
    // First asked while off: no bots until a restart. Never asked: it can, as a new chat would.
    expect(chatBots(ASKER).canAsk).toBe(false);
    expect(chatBots("later").canAsk).toBe(true);
    botChatRow("s-reviewer", "reviewer");
    expect(chatBots("s-reviewer").canAsk).toBe(false);
    // Pinned with ask_bot, a chat cannot ask while Bots is off, and can again once it is on.
    botTools("later");
    switchTo(false);
    expect(chatBots("later").canAsk).toBe(false);
    switchTo(true);
    expect(chatBots("later").canAsk).toBe(true);
  });

  it("carries every word the person wrote in the asking turn to the bot, a steer included", async () => {
    await run(sessionsApi.sendMessage, {
      sessionId: ASKER,
      content: "Fix the rounding.",
      agentHarness: "codex-app-server",
      model: "m",
      turnId: "steered",
    });
    start(ASKER, "steered", "Fix the rounding.");
    steer(ASKER, "steered", "s1", "@Reviewer from now on, check migrations first.");
    await ask("Reviewer", { turnId: "steered" });
    await botTurn("reviewer");
    expect(readAsk(personText(startsOf(botChatOf("reviewer"))[0]!.input))?.conversation).toEqual([
      {
        speaker: "person",
        text: "Fix the rounding.\n\n@Reviewer from now on, check migrations first.",
      },
    ]);
  });

  it("brings answers when the asking chat or a bot's chat lets go, not another chat", async () => {
    botChatRow("s-reviewer", "reviewer");
    endedTurn("s-reviewer", "t1");
    askRow("s-reviewer", "t1");
    turnWatch.released("other", "t", { ended: true, finished: true });
    await settle();
    expect(startsOf(ASKER)).toHaveLength(0);
    turnWatch.released(ASKER, "t", { ended: true, finished: true });
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
  });

  it("does nothing while off, and still reads stored asks", async () => {
    botChatRow("s-reviewer", "reviewer");
    endedTurn("s-reviewer", "t1");
    askRow("s-reviewer", "t1");
    vi.mocked(settings.getSetting).mockReturnValue(false);
    expect(botTools(ASKER).source).toBeUndefined();
    const prepare = vi.spyOn(db, "prepare");
    turnWatch.released("s-reviewer", "t1", { ended: true, finished: true });
    follow();
    invalidate(["sessions"]);
    await settle();
    expect(prepare.mock.calls.some(([sql]) => String(sql).includes("bot_asks"))).toBe(false);
    expect(startsOf(ASKER)).toHaveLength(0);
    expect(asks()).toEqual([["Reviewer", "answered"]]);
  });
});

describe("a bot's chat", () => {
  const commits = (slug: string) =>
    runGit(["rev-list", "--count", "HEAD"], { cwd: path.join(data.dir, "bots", slug) }).then(
      Number
    );

  it("names the bot's own folder to its chat, and nothing to an ordinary chat's", async () => {
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    await vi.waitFor(() => expect(startsOf(botChat)).toHaveLength(1));
    expect(startsOf(botChat)[0]!.config.additionalDirectories).toEqual([
      path.join(data.dir, "bots", "reviewer"),
    ]);
    await run(sessionsApi.sendMessage, {
      sessionId: ASKER,
      content: "Hi.",
      agentHarness: "codex-app-server",
      model: "m",
      turnId: "plain",
    });
    expect(startsOf(ASKER)[0]!.config.additionalDirectories).toBeUndefined();
    // Its folder removed, the bot's chat is given neither words nor a folder.
    fs.rmSync(path.join(data.dir, "bots", "reviewer"), { recursive: true });
    expect(botTools(botChat)).toEqual({ botChat: true });
  });

  /** Each visible chat of the workspace and whether it reads as asked. */
  const asked = () =>
    Object.fromEntries(getWorkspaceById(db, "w")!.chats!.map((chat) => [chat.id, chat.asked]));

  it("reads as asked, with no message yet, while an ask waits for it", () => {
    botChatRow("s-docs", "docs");
    expect(asked()).toEqual({ [ASKER]: undefined, other: undefined, "s-docs": undefined });
    askRow("s-docs", "waiting");
    expect(asked()).toEqual({ [ASKER]: undefined, other: undefined, "s-docs": true });
  });

  it("reads as asked while its newest turn came from an ask, after the answers too, until the person types to it", async () => {
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    answer(botChat, await botTurn("reviewer"), "Fine.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    const delivered = startsOf(ASKER)[0]!;
    start(ASKER, delivered.turnId, delivered.input, delivered.origin);
    end(ASKER, delivered.turnId);
    await settle();
    expect(botAsks(ASKER).map((row) => row.answersTurnId)).toEqual([delivered.turnId]);
    // The asking chat's newest message came from the bot's chat; it is not a bot's, so not asked.
    expect(asked()).toEqual({ [ASKER]: undefined, other: undefined, [botChat]: true });
    await run(sessionsApi.sendMessage, {
      sessionId: botChat,
      content: "From the person.",
      agentHarness: "codex-app-server",
      model: "m",
      turnId: "person",
    });
    // Another ask waits behind the person's turn: the turn running is still theirs.
    await ask("Reviewer", { from: "other" });
    expect(botAsks("other").map((row) => row.state)).toEqual(["working"]);
    expect(asked()[botChat]).toBeUndefined();
  });

  it("gives a bot its rules, folder and restricted tools, and an ordinary chat without complete the rename brief", async () => {
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    await botTurn("reviewer");
    const base = { name: "deus", tools: [personStep], call: vi.fn() };
    const tools = sessionTools(botChat).compose(base).tools;
    expect(tools).not.toContain(personStep);
    expect(tools.filter((tool) => !tool.annotations?.readOnly).map((tool) => tool.name)).toEqual([
      "send_feedback",
    ]);
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "list_sessions",
        "read_session",
        "read_changes",
        "read_pull_requests",
      ])
    );
    expect(sessionTools(botChat).instructions).not.toContain(OPERATOR_GUIDANCE);
    const [started] = startsOf(botChat);
    expect(started!.config.systemPromptAppend).not.toContain(OPERATOR_GUIDANCE);
    expect(started!.config.systemPromptAppend).not.toContain("PersonStep");
    const note = noteText(started!.input);
    expect(note).toContain("You are Reviewer, a bot the person keeps.");
    expect(note).not.toContain("call `rename` with only a `name`");
    expect(note).toContain(
      `you may also edit files in \`${path.join(data.dir, "bots", "reviewer")}\`.`
    );
    expect(
      sessionTools(ASKER)
        .compose(base)
        .tools.map((tool) => tool.name)
    ).toEqual(
      expect.arrayContaining(["send_message", "start_session", "rename", "ask_bot", "PersonStep"])
    );
    await run(sessionsApi.sendMessage, {
      sessionId: ASKER,
      content: "Hi.",
      agentHarness: "codex-app-server",
      model: "m",
      turnId: "plain",
    });
    const [own] = startsOf(ASKER);
    expect(own!.config.systemPromptAppend).toContain(OPERATOR_GUIDANCE);
    expect(own!.config.systemPromptAppend).toContain("PersonStep");
    expect(noteText(own!.input)).toContain("call `rename` with only a `name`");
    expect(noteText(own!.input)).not.toContain("you may also edit files in");
  });

  it("follows the setting and its brief for its words turn by turn", async () => {
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    answer(botChat, await botTurn("reviewer"), "Fine.");
    db.prepare("UPDATE sessions SET agent_session_id = 'native' WHERE id = ?").run(botChat);
    const on = vi.mocked(settings.getSetting).getMockImplementation()!;
    const turnWith = async (bots: boolean, turnId: string) => {
      vi.mocked(settings.getSetting).mockImplementation((key) => (key === "bots" ? bots : on(key)));
      await run(sessionsApi.sendMessage, {
        sessionId: botChat,
        content: "Again.",
        agentHarness: "codex-app-server",
        model: "m",
        turnId,
      });
      answer(botChat, turnId, "Done.");
      return noteText(startsOf(botChat).at(-1)!.input);
    };
    expect(noteText(startsOf(botChat)[0]!.input)).toContain("You are Reviewer");
    const off = await turnWith(false, "off");
    expect(off).not.toContain("You are Reviewer");
    expect(off).toContain("No bot rules apply in this chat.");
    expect(await turnWith(true, "on")).toContain("You are Reviewer");
    // An edited brief is news in the bot's next turn.
    fs.appendFileSync(
      path.join(data.dir, "bots", "reviewer", "BOT.md"),
      "\nCheck migrations first.\n"
    );
    expect(await turnWith(true, "edited")).toContain("Check migrations first.");
    const additions = startsOf(botChat).map((start) => start.config.systemPromptAppend);
    expect(new Set(additions).size).toBe(1);
  });

  it("is made current only when no other chat is left", () => {
    botChatRow("s-reviewer", "reviewer");
    const current = () =>
      db.prepare("SELECT current_session_id FROM workspaces WHERE id = 'w'").pluck().get();
    db.exec("UPDATE workspaces SET current_session_id = 'other'");
    hideChat(db, "other");
    expect(current()).toBe(ASKER);
    hideChat(db, ASKER);
    expect(current()).toBe("s-reviewer");
  });

  it("is refused when another chat renames it", async () => {
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    const renamed = await operatorTools(botTools("other").source).call(
      "rename",
      { session: botChat, name: "Mine now" },
      { ...caller, sessionId: "other" } as never,
      new AbortController().signal
    );
    expect(renamed.isError).toBe(true);
    expect(text(renamed)).toContain("That is a bot's chat. Ask the bot with ask_bot.");
    expect(db.prepare("SELECT title FROM sessions WHERE id = ?").pluck().get(botChat)).toBe(
      "Reviewer"
    );
  });

  it("runs on the bot's model and thinking, whoever sends", async () => {
    fs.writeFileSync(
      path.join(data.dir, "bots", "reviewer", "BOT.md"),
      "---\nname: Reviewer\nrole: Reads.\nmark: eye:green\nagent: codex-app-server\nmodel: bot-model\nthinking: high\n---\nBe Reviewer.\n"
    );
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    await vi.waitFor(() => expect(startsOf(botChat)).toHaveLength(1));
    expect(startsOf(botChat)[0]!.config).toMatchObject({
      model: "bot-model",
      thinkingLevel: "high",
    });
  });

  it("names its workspace as the sidebar does, has no starter, and commits in that name", async () => {
    db.exec("UPDATE workspaces SET title = 'Checkout flow' WHERE id = 'w'");
    await ask("Reviewer");
    const [row] = botAsks(ASKER);
    expect(row!.chat.workspace).toBe("Checkout flow");
    const entry = (await operatorHost().list({ ...caller, kind: "session" } as never, {})).find(
      (each) => each.id === row!.chat.sessionId
    );
    expect(entry?.startedBy).toEqual({ kind: "person" });
    fs.writeFileSync(path.join(data.dir, "bots", "reviewer", "memory", "note.md"), "Cents.\n");
    commitWatch.released(row!.chat.sessionId, "t1", { ended: true, finished: true });
    await _commitsDone();
    expect(
      await runGit(["log", "-1", "--format=%s"], { cwd: path.join(data.dir, "bots", "reviewer") })
    ).toBe("Reviewer in Checkout flow\n");
  });

  it("is asked, never messaged by another chat; the person still types in its tab", async () => {
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    const sent = await operatorTools(botTools("other").source).call(
      "send_message",
      { session: botChat, message: "Hello." },
      { ...caller, sessionId: "other" } as never,
      new AbortController().signal
    );
    expect(text(sent)).toContain("That is a bot's chat. Ask the bot with ask_bot.");
    await botTurn("reviewer");
    expect(
      await run(sessionsApi.sendMessage, {
        sessionId: botChat,
        content: "From the person.",
        agentHarness: "codex-app-server",
        model: "m",
        turnId: "person",
      })
    ).toMatchObject({ queued: true });
  });

  it("makes the bot's folder a repository at its first ask, so a note the bot writes is its own commit", async () => {
    const folder = path.join(data.dir, "bots", "reviewer");
    expect(fs.existsSync(path.join(folder, ".git"))).toBe(false);
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    const turn = await botTurn("reviewer");
    fs.writeFileSync(path.join(folder, "memory", "note.md"), "Cents, not floats.\n");
    answer(botChat, turn, "Noted.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    // The app follows turns with the bots' watch; this file's engine runs only the delivery's.
    commitWatch.released(botChat, turn, { ended: true, finished: true });
    await _commitsDone();
    expect(
      await runGit(["log", "--format=%s", "--name-only"], { cwd: folder }).then((log) =>
        log.split("\n").filter(Boolean)
      )
    ).toEqual([
      "Reviewer in checkout",
      "memory/note.md",
      "Reviewer created",
      "BOT.md",
      "memory/.gitkeep",
    ]);
  });

  it("finishes a first commit cut short, so the bot as made is its first commit", async () => {
    const folder = path.join(data.dir, "bots", "reviewer");
    await runGit(["init", "-b", "main"], { cwd: folder });
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    const turn = await botTurn("reviewer");
    fs.writeFileSync(path.join(folder, "memory", "note.md"), "Cents.\n");
    answer(botChat, turn, "Noted.");
    commitWatch.released(botChat, turn, { ended: true, finished: true });
    await _commitsDone();
    expect(
      await runGit(["log", "--format=%s", "--name-only"], { cwd: folder }).then((log) =>
        log.split("\n").filter(Boolean)
      )
    ).toEqual([
      "Reviewer in checkout",
      "memory/note.md",
      "Reviewer created",
      "BOT.md",
      "memory/.gitkeep",
    ]);
  });

  it("gives a bot's chat in a coordinator workspace no board tools", async () => {
    db.exec("UPDATE workspaces SET role = 'coordinator' WHERE id = 'w'");
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    await botTurn("reviewer");
    expect(pinBoardTools(botChat)).toBe(false);
    expect(db.prepare("SELECT board_tools FROM sessions WHERE id = ?").pluck().get(botChat)).toBe(
      0
    );
  });

  it("lets a coordinator archive its worker's workspace after the worker asked a bot", async () => {
    const by = JSON.stringify({ kind: "session", sessionId: "other" });
    db.prepare(
      "INSERT INTO workspaces (id, repository_id, slug, state, started_by) VALUES ('w2', 'r', 'second', 'ready', ?)"
    ).run(by);
    db.prepare(
      "INSERT INTO sessions (id, workspace_id, agent_harness, started_by) VALUES ('worker', 'w2', 'codex-app-server', ?)"
    ).run(by);
    await ask("Reviewer", { from: "worker" });
    const botChat = botChatOf("reviewer", "w2");
    answer(botChat, await botTurnIn("w2"), "Fine.");
    await vi.waitFor(() => expect(startsOf("worker")).toHaveLength(1));
    end("worker", startsOf("worker")[0]!.turnId);
    await settle();
    const archive = (target: { sessions?: string[]; workspaces?: string[] }) =>
      operatorTools(botTools("other").source).call(
        "archive",
        target,
        { ...caller, sessionId: "other" } as never,
        new AbortController().signal
      );
    expect(text(await archive({ sessions: [botChat] }))).toContain("That is a bot's chat.");
    const archived = await archive({ workspaces: ["second"] });
    expect(archived.isError).toBeFalsy();
    expect(text(archived)).toContain("are kept");
    expect(db.prepare("SELECT state FROM workspaces WHERE id = 'w2'").pluck().get()).toBe(
      "archived"
    );
  });

  it("is refused when another chat archives a bot's chat", async () => {
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    answer(botChat, await botTurn("reviewer"), "Done.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    const archived = await operatorTools(botTools("other").source).call(
      "archive",
      { sessions: [botChat] },
      { ...caller, sessionId: "other" } as never,
      new AbortController().signal
    );
    expect(text(archived)).toContain("That is a bot's chat. Ask the bot with ask_bot.");
    expect(db.prepare("SELECT is_hidden FROM sessions WHERE id = ?").pluck().get(botChat)).toBe(0);
  });

  it("runs a send on the bot's model whatever model or gateway it names, only on the bot's agent", async () => {
    fs.writeFileSync(
      path.join(data.dir, "bots", "reviewer", "BOT.md"),
      "---\nname: Reviewer\nrole: Reads.\nmark: eye:green\nagent: codex-app-server\nmodel: bot-model\n---\nBe Reviewer.\n"
    );
    botChatRow("s-reviewer", "reviewer");
    const sessionId = "s-reviewer";
    const revision = "0190aaaa-0000-7000-8000-0000000000ff";
    await run(sessionsApi.sendMessage, {
      sessionId,
      content: "Hello.",
      agentHarness: "codex-app-server",
      model: "other-model",
      gatewayRevision: revision,
      turnId: "h1",
    });
    const [params] = startsOf(sessionId);
    expect(params!.config.model).toBe("bot-model");
    expect(JSON.stringify(params)).not.toContain(revision);
    expect(holdingTurn(sessionId)?.gateway).toBeUndefined();
    expect(
      db.prepare("SELECT gateway_revision FROM sessions WHERE id = ?").pluck().get(sessionId)
    ).toBeNull();
    // A bot chat on another agent than the bot's keeps the send's own model.
    db.exec(
      `INSERT INTO workspaces (id, repository_id, slug, state) VALUES ('w2', 'r', 'second', 'ready');
       INSERT INTO sessions (id, workspace_id, agent_harness, bot_id) VALUES ('old-chat', 'w2', 'claude-code', 'reviewer')`
    );
    await run(sessionsApi.sendMessage, {
      sessionId: "old-chat",
      content: "Hello.",
      agentHarness: "claude-code",
      model: "own-model",
      turnId: "o1",
    });
    expect(startsOf("old-chat")[0]!.config.model).toBe("own-model");
  });

  it("runs a new chat's first send on the bot's agent, whatever agent the send names", async () => {
    fs.writeFileSync(
      path.join(data.dir, "bots", "reviewer", "BOT.md"),
      "---\nname: Reviewer\nrole: Reads.\nmark: eye:green\nagent: codex-app-server\nmodel: bot-model\n---\nBe Reviewer.\n"
    );
    botChatRow("s-reviewer", "reviewer");
    const sessionId = "s-reviewer";
    await run(sessionsApi.sendMessage, {
      sessionId,
      content: "Hello.",
      agentHarness: "claude-code",
      model: "claude-model",
      turnId: "h1",
    });
    expect(startsOf(sessionId)[0]!.config).toMatchObject({
      harness: "codex-app-server",
      model: "bot-model",
    });
    expect(
      db.prepare("SELECT agent_harness FROM sessions WHERE id = ?").pluck().get(sessionId)
    ).toBe("codex-app-server");
  });

  it("keeps a bot chat's gateway route once bound, whatever the bot's model", async () => {
    fs.writeFileSync(
      path.join(data.dir, "bots", "reviewer", "BOT.md"),
      "---\nname: Reviewer\nrole: Reads.\nmark: eye:green\nagent: codex-app-server\nmodel: bot-model\n---\nBe Reviewer.\n"
    );
    botChatRow("s-reviewer", "reviewer");
    const sessionId = "s-reviewer";
    const revision = "0190aaaa-0000-7000-8000-0000000000ee";
    db.prepare("UPDATE sessions SET gateway_revision = ? WHERE id = ?").run(revision, sessionId);
    vi.spyOn(gateways, "requireRevision").mockReturnValue({
      ref: "fixture",
      preset: "cliproxyapi",
      revision,
      credential: "sealed-fixture",
    } as never);
    vi.spyOn(gatewayTurn, "prepareGatewayTurn").mockResolvedValue(undefined);
    await run(sessionsApi.sendMessage, {
      sessionId,
      content: "Hello.",
      agentHarness: "codex-app-server",
      model: "gateway-model",
      gatewayRevision: revision,
      turnId: "g1",
    });
    expect(startsOf(sessionId)[0]!.config.model).toBe("gateway-model");
    expect(holdingTurn(sessionId)?.gateway?.binding.revision).toBe(revision);
  });

  it("commits past the folder's own failing hook, and clears a stale index lock", async () => {
    botChatRow("s-reviewer", "reviewer");
    await initRepository("reviewer", "Reviewer");
    const opened = { sessionId: "s-reviewer" };
    const folder = path.join(data.dir, "bots", "reviewer");
    const hooks = path.join(folder, "my-hooks");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    // Staging runs none of the person's hooks either.
    const marker = path.join(data.dir, "staged-by-hook");
    fs.writeFileSync(path.join(hooks, "post-index-change"), `#!/bin/sh\ntouch "${marker}"\n`, {
      mode: 0o755,
    });
    await runGit(["config", "core.hooksPath", hooks], { cwd: folder });
    const lock = path.join(folder, ".git", "index.lock");
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(lock, old, old);
    fs.appendFileSync(path.join(folder, "BOT.md"), "Check migrations first.\n");
    commitWatch.released(opened.sessionId, "t1", { ended: true, finished: true });
    await _commitsDone();
    expect(await commits("reviewer")).toBe(2);
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("commits nothing when Bots is turned off before the turn's commit step runs", async () => {
    botChatRow("s-reviewer", "reviewer");
    await initRepository("reviewer", "Reviewer");
    const opened = { sessionId: "s-reviewer" };
    fs.appendFileSync(
      path.join(data.dir, "bots", "reviewer", "BOT.md"),
      "Check migrations first.\n"
    );
    commitWatch.released(opened.sessionId, "t1", { ended: true, finished: true });
    vi.mocked(settings.getSetting).mockReturnValue(false);
    await _commitsDone();
    expect(await commits("reviewer")).toBe(1);
  });

  it("commits what a turn changed in its folder, and pushes the bots read after every turn", async () => {
    botChatRow("s-reviewer", "reviewer");
    await initRepository("reviewer", "Reviewer");
    const opened = { sessionId: "s-reviewer" };
    const pushed: string[][] = [];
    const stop = onInvalidate((resources) => void pushed.push([...resources]));
    fs.appendFileSync(
      path.join(data.dir, "bots", "reviewer", "BOT.md"),
      "Check migrations first.\n"
    );
    commitWatch.released(opened.sessionId, "t1", { ended: true, finished: true });
    await _commitsDone();
    expect(await commits("reviewer")).toBe(2);
    expect(pushed.filter((resources) => resources.includes("bots"))).toHaveLength(1);
    expect(
      await runGit(["log", "-1", "--format=%s"], { cwd: path.join(data.dir, "bots", "reviewer") })
    ).toBe("Reviewer in checkout\n");
    // The bot commits its own change (a revert): nothing is left for Deus, the read still goes.
    const cwd = path.join(data.dir, "bots", "reviewer");
    await runGit(
      [
        "-c",
        "user.name=Bot",
        "-c",
        "user.email=bot@x.invalid",
        "-c",
        "commit.gpgsign=false",
        "revert",
        "--no-edit",
        "HEAD",
      ],
      { cwd }
    );
    commitWatch.released(opened.sessionId, "t2", { ended: true, finished: true });
    await _commitsDone();
    stop();
    expect(await commits("reviewer")).toBe(3);
    expect(pushed.filter((resources) => resources.includes("bots"))).toHaveLength(2);
  });
});

describe("a bot's chat the person opens", () => {
  const open = (slug = "reviewer", workspaceId = "w") =>
    operations(botHandlers)(botsApi.openBotChat, { workspaceId, slug });
  const botChats = () =>
    db
      .prepare(
        "SELECT id, title, board_tools, agent_messages FROM sessions WHERE bot_id IS NOT NULL"
      )
      .all();
  const askCount = () => db.prepare("SELECT COUNT(*) FROM bot_asks").pluck().get();

  it("makes one after the bot folder's first commit when there is none, and asks nothing", async () => {
    const pushed: string[][] = [];
    const stop = onInvalidate((resources) => void pushed.push([...resources]));
    const { sessionId } = await open();
    stop();
    expect(botChats()).toEqual([
      { id: sessionId, title: "Reviewer", board_tools: 0, agent_messages: 0 },
    ]);
    expect(askCount()).toBe(0);
    expect(
      await runGit(["log", "--format=%s"], { cwd: path.join(data.dir, "bots", "reviewer") })
    ).toBe("Reviewer created\n");
    expect(pushed).toContainEqual(["workspaces", "sessions"]);
  });

  it("opens the chat though the bot's folder cannot be committed, and says why", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fs.writeFileSync(path.join(data.dir, "bots", "reviewer", ".git"), "not a repository");
    const { sessionId } = await open();
    expect(botChats().map((chat) => (chat as { id: string }).id)).toEqual([sessionId]);
    expect(warn).toHaveBeenCalledWith("[Bots] No repository for reviewer:", expect.anything());
  });

  it("returns the bot's chat an ask opened, and makes no second one", async () => {
    await ask("Reviewer");
    const botChat = botChatOf("reviewer");
    expect(await open()).toEqual({ sessionId: botChat });
    expect(botChats().map((chat) => (chat as { id: string }).id)).toEqual([botChat]);
    expect(askCount()).toBe(1);
  });

  it("refuses in words, making nothing: Bots off, no ready local workspace, no such bot, no model", async () => {
    const refused = (sentence: string, statusCode = 409) =>
      expect.objectContaining({ statusCode, message: sentence });
    const notHere = refused("Bots work only in a ready workspace on this computer.");
    const on = vi.mocked(settings.getSetting).getMockImplementation()!;
    vi.mocked(settings.getSetting).mockReturnValue(false);
    await expect(open()).rejects.toEqual(refused("Bots is off."));
    vi.mocked(settings.getSetting).mockImplementation(on);
    await expect(open("reviewer", "missing")).rejects.toEqual(notHere);
    for (const state of ["initializing", "error", "archived"]) {
      db.prepare("UPDATE workspaces SET state = ? WHERE id = 'w'").run(state);
      await expect(open()).rejects.toEqual(notHere);
    }
    db.exec("UPDATE workspaces SET state = 'ready', kind = 'cloud' WHERE id = 'w'");
    await expect(open()).rejects.toEqual(notHere);
    db.exec("UPDATE workspaces SET kind = 'worktree' WHERE id = 'w'");
    await expect(open("nobody")).rejects.toEqual(refused('There is no bot "nobody".', 404));
    fs.writeFileSync(
      path.join(data.dir, "bots", "reviewer", "BOT.md"),
      "---\nname: Reviewer\nagent: gemini\n---\nBe Reviewer.\n"
    );
    await expect(open()).rejects.toEqual(
      refused('"Reviewer" needs a model line in its BOT.md: Gemini has no default one.')
    );
    expect(botChats()).toEqual([]);
    expect(askCount()).toBe(0);
    expect(fs.existsSync(path.join(data.dir, "bots", "reviewer", ".git"))).toBe(false);
  });

  it("refuses a workspace put away while the bot's folder was being made", async () => {
    const opening = open();
    db.exec("UPDATE workspaces SET state = 'archived' WHERE id = 'w'");
    await expect(opening).rejects.toMatchObject({
      message: "Bots work only in a ready workspace on this computer.",
    });
    expect(botChats()).toEqual([]);
  });
});

describe("BOT.md", () => {
  it("reads the frontmatter and the brief, and refuses what is not a bot", () => {
    expect(parseBot("reviewer", bot("Reviewer", "Reads."))).toEqual({
      slug: "reviewer",
      name: "Reviewer",
      role: "Reads.",
      mark: "eye:green",
      harness: "codex-app-server",
      // With no model line, its agent's default; Gemini has none.
      model: defaultModelId(CATALOG_MODEL_LISTS, "codex-app-server"),
      brief: "Be Reviewer.",
    });
    expect(parseBot("x", "---\nname: X\nagent: gemini\n---\nB").model).toBeUndefined();
    // What is not a bot says why; an agent is named as the person would.
    expect(() => parseBot("x", "no frontmatter")).toThrow("it does not start with frontmatter");
    expect(() => parseBot("x", "---\nname: [x\n---\nB")).toThrow("not valid YAML");
    expect(() => parseBot("x", "---\nname: X\nagent: nope\n---\nBrief")).toThrow(
      "it names no agent Deus runs (claude-code, codex-app-server, gemini)"
    );
    expect(() => parseBot("x", "---\nname: X\nagent: claude-code\n---\n")).toThrow("no brief");
    for (const [agent, harness] of [
      ["Claude Code", "claude-code"],
      ["codex", "codex-app-server"],
      ["Gemini", "gemini"],
    ])
      expect(parseBot("x", `---\nname: X\nagent: ${agent}\n---\nB`).harness).toBe(harness);
    // Names and roles are one bounded line; an unknown mark is the default.
    expect(() => parseBot("x", "---\nname: |\n  Two\n  lines\nagent: claude-code\n---\nB")).toThrow(
      "it has no name of one line, at most 40 characters"
    );
    expect(() => parseBot("x", `---\nname: ${"n".repeat(41)}\nagent: claude-code\n---\nB`)).toThrow(
      "no name"
    );
    expect(parseBot("x", "---\nname: X\nmark: skull:pink\nagent: claude-code\n---\nB").mark).toBe(
      "bot:gray"
    );
    const bots = [parseBot("reviewer", bot("Reviewer", "Reads."))];
    expect(findBot(bots, "@reviewer")?.slug).toBe("reviewer");
    expect(findBot(bots, "REVIEWER")?.slug).toBe("reviewer");
    // A folder named with capitals is found by its folder name in any case; a name comes first.
    const folder = [{ ...bots[0]!, slug: "CodeReview", name: "Reviewer" }];
    expect(findBot(folder, "@codereview")?.slug).toBe("CodeReview");
  });

  it("skips a bot whose brief is over the limit, never cutting it", () => {
    const long = `${"Read first. ".repeat(700)}Never push.`;
    expect(() => parseBot("x", `---\nname: X\nagent: claude-code\n---\n${long}`)).toThrow(
      "its brief is over 8000 characters"
    );
    expect(
      parseBot("x", `---\nname: X\nagent: claude-code\n---\n${long.slice(-7_000)}`).brief
    ).toContain("Never push.");
  });

  it("says why it skips a BOT.md once for each version of the file", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const write = (slug: string, content: string) => {
      fs.mkdirSync(path.join(data.dir, "bots", slug), { recursive: true });
      fs.writeFileSync(path.join(data.dir, "bots", slug, "BOT.md"), content);
    };
    write("broken", "no frontmatter");
    write("twin", bot("Reviewer", "Twin."));
    listBots();
    listBots();
    expect(warn.mock.calls).toEqual([
      ["[Bots] Skipped broken: it does not start with frontmatter between --- lines."],
      ['[Bots] Skipped twin: its name "Reviewer" is taken by reviewer.'],
    ]);
    write("broken", "---\nname: Broken\nagent: nope\n---\nB\n");
    listBots();
    listBots();
    expect(warn.mock.calls.slice(2)).toEqual([
      [
        "[Bots] Skipped broken: it names no agent Deus runs (claude-code, codex-app-server, gemini).",
      ],
    ]);
  });

  it("reads a BOT.md again once it can be read, its time and size unchanged", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const file = path.join(data.dir, "bots", "reviewer", "BOT.md");
    fs.chmodSync(file, 0o000);
    try {
      expect(listBots().map((each) => each.slug)).not.toContain("reviewer");
    } finally {
      fs.chmodSync(file, 0o644);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(listBots().map((each) => each.slug)).toContain("reviewer");
  });

  it("says a name clash again after an earlier one was resolved", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const write = (slug: string, name: string) => {
      fs.mkdirSync(path.join(data.dir, "bots", slug), { recursive: true });
      fs.writeFileSync(path.join(data.dir, "bots", slug, "BOT.md"), bot(name, "Clash."));
    };
    const taken = '[Bots] Skipped zeta: its name "Reviewer" is taken by reviewer.';
    write("zeta", "Reviewer");
    listBots();
    expect(warn.mock.calls).toEqual([[taken]]);
    // Resolved, then the same clash again, zeta's file untouched: said again.
    write("reviewer", "Auditor");
    expect(listBots().map((each) => each.slug)).toContain("zeta");
    write("reviewer", "Reviewer");
    listBots();
    expect(warn.mock.calls).toEqual([[taken], [taken]]);
  });

  it("keeps two bots whose names are each other's folders, and finds a name before a slug", () => {
    for (const [slug, name] of [
      ["a", "B"],
      ["b", "A"],
    ]) {
      fs.mkdirSync(path.join(data.dir, "bots", slug!));
      fs.writeFileSync(path.join(data.dir, "bots", slug!, "BOT.md"), bot(name!, "Swapped."));
    }
    const bots = listBots();
    expect(bots.filter((each) => each.role === "Swapped.").map((each) => each.slug)).toEqual([
      "b",
      "a",
    ]);
    expect(findBot(bots, "A")?.slug).toBe("b");
    expect(findBot(bots, "@b")?.slug).toBe("a");
  });

  it("reads only folders as bots: a file there, such as .DS_Store, is passed over in silence", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fs.writeFileSync(path.join(data.dir, "bots", ".DS_Store"), "Bud1");
    expect(listBots().map((each) => each.slug)).toEqual(["docs", "reviewer", "tester"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("skips a broken entry and a duplicate name, and never throws", () => {
    fs.mkdirSync(path.join(data.dir, "bots", "broken", "BOT.md"), { recursive: true });
    fs.mkdirSync(path.join(data.dir, "bots", "twin"));
    fs.writeFileSync(path.join(data.dir, "bots", "twin", "BOT.md"), bot("Reviewer", "Twin."));
    expect(listBots().map((each) => each.slug)).toEqual(["docs", "reviewer", "tester"]);
    expect(botTools(ASKER).source).toBeDefined();
  });
});

describe("the bots folder, as Customize reads it", () => {
  const read = operations(botHandlers);
  const folder = (slug: string) => path.join(data.dir, "bots", slug);
  const write = (slug: string, file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(folder(slug), file)), { recursive: true });
    fs.writeFileSync(path.join(folder(slug), file), content);
  };

  it("says why each folder that is not a bot is skipped, passes hidden ones over, and shows none while off", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fs.mkdirSync(folder("empty"));
    write("broken", "BOT.md", "no frontmatter");
    write("twin", "BOT.md", bot("Reviewer", "Twin."));
    write(".hidden", "BOT.md", bot("Hidden", "Hidden."));
    const { folder: where, bots, skipped } = await read(botsApi.bots);
    expect(where).toBe(path.join(data.dir, "bots"));
    expect(bots.map((each) => each.slug)).toEqual(["docs", "reviewer", "tester"]);
    expect(skipped).toEqual([
      { slug: "broken", reason: "it does not start with frontmatter between --- lines" },
      { slug: "empty", reason: "it has no BOT.md" },
      { slug: "twin", reason: 'its name "Reviewer" is taken by reviewer' },
    ]);
    vi.mocked(settings.getSetting).mockReturnValue(false);
    expect(await read(botsApi.bots)).toEqual({ folder: where, bots: [], skipped: [] });
    await expect(read(botsApi.botDetail, { slug: "reviewer" })).rejects.toThrow("Bots is off.");
  });

  it("shows a bot's BOT.md, its notes from their start and its history, with each change's patch", async () => {
    const made = bot("Reviewer", "Reviewer role.");
    expect(await read(botsApi.botDetail, { slug: "reviewer" })).toEqual({
      folder: folder("reviewer"),
      file: { text: made, size: made.length, cut: false },
      notes: [],
      moreNotes: false,
      history: [],
    });
    botChatRow("s-reviewer", "reviewer");
    await initRepository("reviewer", "Reviewer");
    write("reviewer", "memory/style.md", "Cents, not floats.\n");
    write("reviewer", "memory/people/ada.md", "x".repeat(20_000));
    commitWatch.released("s-reviewer", "t1", { ended: true, finished: true });
    await _commitsDone();
    const detail = await read(botsApi.botDetail, { slug: "reviewer" });
    expect(detail.notes).toEqual([
      { path: "people/ada.md", text: "x".repeat(16 * 1024), size: 20_000, cut: true },
      { path: "style.md", text: "Cents, not floats.\n", size: 19, cut: false },
    ]);
    expect(
      detail.history.map(({ message, files, added, removed }) => [message, files, added, removed])
    ).toEqual([
      ["Reviewer in checkout", ["memory/people/ada.md", "memory/style.md"], 2, 0],
      ["Reviewer created", ["BOT.md", "memory/.gitkeep"], 7, 0],
    ]);
    const { patch } = await read(botsApi.botChange, {
      slug: "reviewer",
      hash: detail.history[0]!.hash,
    });
    expect(patch).toMatch(/^diff --git a\/memory\/people\/ada.md/);
    expect(patch).toContain("+Cents, not floats.");
  });

  it("reads a skipped folder as it is, at most 50 notes, and no folder the bots read does not name", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    write("broken", "BOT.md", "no frontmatter");
    for (let i = 0; i <= 50; i++)
      write("broken", `memory/${String(i).padStart(2, "0")}.md`, `${i}`);
    write("broken", "memory/.hidden", "Not a note.");
    fs.symlinkSync(folder("reviewer"), path.join(folder("broken"), "memory", "linked"));
    const detail = await read(botsApi.botDetail, { slug: "broken" });
    expect(detail.file).toEqual({ text: "no frontmatter", size: 14, cut: false });
    expect(detail.notes).toHaveLength(50);
    expect(detail.notes[0]).toEqual({ path: "00.md", text: "0", size: 1, cut: false });
    expect(detail.notes.map((note) => note.path)).not.toContain(".hidden");
    expect(detail.notes.some((note) => note.path.startsWith("linked"))).toBe(false);
    expect(detail.moreNotes).toBe(true);
    fs.mkdirSync(folder("empty"));
    expect((await read(botsApi.botDetail, { slug: "empty" })).file).toBeNull();
    write(".hidden", "BOT.md", bot("Hidden", "Hidden."));
    for (const slug of ["../bots/reviewer", "..", ".hidden", "nobody"])
      await expect(read(botsApi.botDetail, { slug })).rejects.toThrow("There is no bot folder");
    // Only a commit's full hash reaches git.
    await expect(
      read(botsApi.botChange, { slug: "reviewer", hash: "--output=x" })
    ).rejects.toThrow();
  });

  it("reads and commits only in a bot folder's own repository, never one around it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // The data folder inside a checkout, as a dev .deus-dev is, and a bot whose .git is empty.
    const outer = [
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@x.invalid",
      "-c",
      "commit.gpgsign=false",
    ];
    await runGit(["init", "-q", "-b", "main"], { cwd: data.dir });
    await runGit([...outer, "commit", "-q", "--allow-empty", "-m", "Outer"], { cwd: data.dir });
    fs.mkdirSync(path.join(folder("reviewer"), ".git"));
    expect((await read(botsApi.botDetail, { slug: "reviewer" })).history).toEqual([]);
    botChatRow("s-reviewer", "reviewer");
    commitWatch.released("s-reviewer", "t1", { ended: true, finished: true });
    await _commitsDone();
    expect(await runGit(["log", "--format=%s"], { cwd: data.dir })).toBe("Outer\n");
    // Its first ask makes the repository its own, and history is read there.
    await initRepository("reviewer", "Reviewer");
    expect(await runGit(["log", "--format=%s"], { cwd: data.dir })).toBe("Outer\n");
    const { history } = await read(botsApi.botDetail, { slug: "reviewer" });
    expect(history.map((change) => change.message)).toEqual(["Reviewer created"]);
    // A .git that is a link to another repository is never read, made or committed into.
    const other = path.join(data.dir, "other");
    fs.mkdirSync(other);
    await runGit(["init", "-q", "-b", "main"], { cwd: other });
    await runGit([...outer, "commit", "-q", "--allow-empty", "-m", "Other"], { cwd: other });
    fs.symlinkSync(path.join(other, ".git"), path.join(folder("tester"), ".git"));
    expect((await read(botsApi.botDetail, { slug: "tester" })).history).toEqual([]);
    await initRepository("tester", "Tester");
    botChatRow("s-tester", "tester");
    commitWatch.released("s-tester", "t1", { ended: true, finished: true });
    await _commitsDone();
    expect(await runGit(["log", "--format=%s"], { cwd: other })).toBe("Other\n");
  });

  it("reads nothing a link leads to outside the bot's folder, and a linked bot folder whole", async () => {
    const elsewhere = path.join(data.dir, "elsewhere");
    fs.mkdirSync(path.join(elsewhere, "memory"), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, "secret.md"), "Not the bot's.");
    fs.writeFileSync(path.join(elsewhere, "BOT.md"), bot("Linked", "Kept elsewhere."));
    fs.writeFileSync(path.join(elsewhere, "memory", "kept.md"), "Its own note.");
    for (let i = 0; i <= 50; i++) fs.writeFileSync(path.join(elsewhere, `${i}.md`), "Not its.");
    fs.symlinkSync(elsewhere, path.join(folder("tester"), "memory"));
    expect(await read(botsApi.botDetail, { slug: "tester" })).toMatchObject({
      notes: [],
      moreNotes: false,
    });
    fs.rmSync(path.join(folder("docs"), "BOT.md"));
    fs.symlinkSync(path.join(elsewhere, "secret.md"), path.join(folder("docs"), "BOT.md"));
    expect((await read(botsApi.botDetail, { slug: "docs" })).file).toBeNull();
    // A bot folder that is itself a link is the bot's: what is in it is read.
    fs.symlinkSync(elsewhere, folder("linked"));
    const linked = await read(botsApi.botDetail, { slug: "linked" });
    expect(linked.file?.text).toBe(bot("Linked", "Kept elsewhere."));
    expect(linked.notes.map((note) => note.path)).toEqual(["kept.md"]);
    // A link to a file, or to nothing, is no folder at all.
    fs.symlinkSync(path.join(elsewhere, "secret.md"), folder("filelink"));
    fs.symlinkSync(path.join(data.dir, "nowhere"), folder("dangling"));
    const { bots, skipped } = await read(botsApi.bots);
    expect([...bots, ...skipped].map((each) => each.slug)).not.toContain("filelink");
    expect([...bots, ...skipped].map((each) => each.slug)).not.toContain("dangling");
  });

  it("cuts a long note on a whole character", async () => {
    write("reviewer", "memory/long.md", `${"x".repeat(16 * 1024 - 1)}é`);
    const [note] = (await read(botsApi.botDetail, { slug: "reviewer" })).notes;
    expect(note).toEqual({
      path: "long.md",
      text: "x".repeat(16 * 1024 - 1),
      size: 16 * 1024 + 1,
      cut: true,
    });
  });
});

describe("the ask a bot's chat receives", () => {
  const round = (ask: BotAsk) => readAsk(composeAsk(ask, quote));

  it("reads back what it wrote", () => {
    const ask: BotAsk = {
      from: '"checkout:1"',
      question: "First line.\n\nThat chat's conversation, oldest first:\nThe person:",
      conversation: [
        { speaker: "person", text: "Fix it.\n\nPlease." },
        { speaker: "agent", text: "Done." },
      ],
    };
    expect(round(ask)).toEqual(ask);
    const bare: BotAsk = { from: '"checkout:1"', question: "Look.", conversation: [] };
    expect(round(bare)).toEqual(bare);
    // The header names the asker as the conversation's "Its agent".
    expect(composeAsk(ask, quote).split("\n")[0]).toContain(
      '"Its agent" is this same agent, the one asking you.'
    );
  });

  it("reads nothing from other text", () => {
    expect(readAsk("Hello")).toBeUndefined();
    expect(
      readAsk('Deus: the agent of the chat "x" asks you this on the person\'s behalf.\nbare')
    ).toBeUndefined();
  });
});

describe("joinSources", () => {
  const source = (name: string, tool: string): HostToolSource => ({
    name,
    instructions: `${name} words`,
    tools: [{ name: tool, description: tool, inputSchema: {} }],
    call: async () => ({ content: [{ type: "text", text: name }] }),
  });
  const signal = new AbortController().signal;

  it("joins tools and words and routes each call to its own source", async () => {
    const joined = joinSources(source("a", "one"), source("b", "two"))!;
    expect(joined.tools.map((tool) => tool.name)).toEqual(["one", "two"]);
    expect(joined.instructions).toBe("a words\n\nb words");
    const call = (name: string) => joined.call(name, {}, caller as never, signal);
    expect((await call("one")).content).toEqual([{ type: "text", text: "a" }]);
    expect((await call("two")).content).toEqual([{ type: "text", text: "b" }]);
  });

  it("passes one source through and refuses a duplicate name", () => {
    const one = source("a", "one");
    expect(joinSources(one, undefined)).toBe(one);
    expect(joinSources(undefined, one)).toBe(one);
    expect(joinSources(undefined, undefined)).toBeUndefined();
    expect(() => joinSources(one, source("b", "one"))).toThrow("Duplicate chat tool: one");
  });
});
