import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { HostToolSource } from "@zvada/agent-server/core";
import {
  createUserEchoParts,
  echoMessageId,
  type LifecycleEvent,
  type TurnStartParams,
} from "@zvada/agent-server/protocol";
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
import { botSettings } from "../../../src/services/bots/seats";
import { _resetGiven, botSource } from "../../../src/services/bots/tools";
import { joinSources, sessionTools } from "../../../src/services/session-tools";
import { openHome, homeWatch, _commitsDone } from "../../../src/services/bots/home";
import { computeWorkspacePath } from "../../../src/middleware/workspace-loader";
import { getAllRepositories, getRepositoryRows } from "../../../src/db";
import { operatorHost } from "../../../src/services/assistants/operator";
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
import { quote } from "@zvada/agent-server/operator";
import { operatorTools } from "../../../src/services/assistants/operator";
import * as settings from "../../../src/services/settings.service";
import * as integrations from "../../../src/services/integrations";
import { pinBoardTools } from "../../../src/services/boards/coordinator";
import { removeRepo, repoRemoval } from "../../../src/services/workspace-lifecycle";
import sessionHandlers from "../../../src/api/sessions";
import { Registry } from "../../../src/api/registry";
import { invalidate, onInvalidate, serveOperations } from "../../../src/services/query-engine";
import { closeAll } from "../../../src/services/ws.service";
import { clearAll } from "../../../src/services/agent/tool-relay";
import { operations } from "../../helpers";
import workspaceHandlers from "../../../src/api/workspaces";
import repoHandlers, { addCloudRepository } from "../../../src/api/repos";
import * as githubRemote from "../../../src/services/github-remote";
import * as gateways from "../../../src/services/gateways/connections";
import * as gatewayTurn from "../../../src/services/gateways/turn";
import * as workspacesApi from "@shared/api/workspaces";
import * as reposApi from "@shared/api/repos";
import { queueView } from "../../../src/services/assistants/host";
import { enqueueMessage } from "../../../src/services/agent/queue";

const engine = vi.hoisted(() => ({
  open: vi.fn<(options: AgentLinkOptions) => unknown>(),
  startTurn: vi.fn<(params: TurnStartParams & { turnId: string }) => Promise<void>>(),
  cancelTurn: vi.fn(async () => ({ outcome: "cancelled" })),
}));
const home = vi.hoisted(() => ({ dir: "" }));
vi.mock("../../../src/services/agent/client", () => ({
  AgentLink: { open: engine.open },
  closeBrowserSession: async () => {},
}));
vi.mock("../../../src/lib/database", () => ({
  getDatabase: () => db,
  DB_PATH: ":memory:",
  canonicalDatabaseFile: () => path.join(home.dir, "deus.db"),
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
const seatRow = (id: string, slug: string) =>
  db
    .prepare(
      "INSERT INTO sessions (id, workspace_id, agent_harness, bot_id) VALUES (?, 'w', 'codex-app-server', ?)"
    )
    .run(id, slug);
const endedTurn = (seat: string, turnId: string) =>
  db
    .prepare(
      `INSERT INTO turns (session_id, turn_id, started_at, ended_at, outcome) VALUES (?, ?, 1, 2, '{"stopReason":"end_turn"}')`
    )
    .run(seat, turnId);
const askRow = (seat: string, turnId: string, askerTurn = "asking") =>
  db
    .prepare(
      "INSERT INTO bot_asks (session_id, turn_id, asker_session_id, asker_turn_id) VALUES (?, ?, 'asker', ?)"
    )
    .run(seat, turnId, askerTurn);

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
  operatorTools(botSource(from)).call(
    "ask_bot",
    { bot: name, message: `${name}, look.` },
    { ...caller, sessionId: from, permissionMode, turnId } as never,
    new AbortController().signal
  );
const asks = (sessionId = ASKER) => botAsks(sessionId).map((row) => [row.bot.name, row.state]);
const text = (result: { content: unknown }) => JSON.stringify(result.content);
const seatOf = (slug: string, workspace = "w") =>
  db
    .prepare<
      [string, string],
      { id: string }
    >("SELECT id FROM sessions WHERE bot_id = ? AND workspace_id = ?")
    .get(slug, workspace)!.id;
async function seatTurnIn(workspace: string) {
  await vi.waitFor(() => expect(startsOf(seatOf("reviewer", workspace)).length).toBeGreaterThan(0));
  return startsOf(seatOf("reviewer", workspace))[0]!.turnId;
}
const startsOf = (sessionId: string) =>
  engine.startTurn.mock.calls.map(([p]) => p).filter((p) => p.sessionId === sessionId);
/** The seat's nth turn, once the queue has started it. */
async function seatTurn(slug: string, n = 0) {
  await vi.waitFor(() => expect(startsOf(seatOf(slug)).length).toBeGreaterThan(n));
  return startsOf(seatOf(slug))[n]!.turnId;
}
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
};

beforeEach(async () => {
  home.dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-bots-"));
  for (const [slug, name] of [
    ["reviewer", "Reviewer"],
    ["tester", "Tester"],
    ["docs", "Docs"],
  ]) {
    fs.mkdirSync(path.join(home.dir, "bots", slug!), { recursive: true });
    fs.writeFileSync(path.join(home.dir, "bots", slug!, "BOT.md"), bot(name!, `${name} role.`));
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
    },
    getAgents: () => [{ type: "codex-app-server", capabilities: { images: true } }],
    isConnected: () => true,
    close: () => {},
  });
  // A seat's turn starts at once; an asking chat's stays open until a test ends it.
  engine.startTurn.mockImplementation(async ({ sessionId, turnId, input }) => {
    if (sessionId !== ASKER && sessionId !== "other") start(sessionId!, turnId, input);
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
  fs.rmSync(home.dir, { recursive: true, force: true });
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
    await seatTurn("reviewer");
    const seatText = String(startsOf(seatOf("reviewer"))[0]!.input);
    expect(readAsk(seatText)).toMatchObject({ question: "Reviewer, look.", conversation: [] });
    expect(startsOf(seatOf("reviewer"))[0]!.origin).toEqual({ kind: "session", sessionId: ASKER });

    answer(seatOf("tester"), await seatTurn("tester"), "Two tests missing.");
    answer(seatOf("docs"), await seatTurn("docs"), "README is stale.");
    await settle();
    expect(startsOf(ASKER)).toHaveLength(0);
    expect(botAsks(ASKER).map((row) => row.state)).toEqual(["working", "answered", "answered"]);
    expect(botAsks(ASKER)[1]!.startedAt).not.toBeNull();

    answer(seatOf("reviewer"), await seatTurn("reviewer"), "Looks fine.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    await settle();
    expect(startsOf(ASKER)).toHaveLength(1);
    const message = String(startsOf(ASKER)[0]!.input);
    expect(message.split("\n")[0]).toBe(ANSWERS_HEADER);
    expect(isBotAnswers(message)).toBe(true);
    expect(message.split("\n")[1]).toBe('"Reviewer", "Tester" and "Docs" answered.');
    expect(message).toContain("  | Two tests missing.");
    expect(message).toContain("  | Looks fine.");
    expect(message.split("\n").at(-1)).toBe(
      "Tell the person what each said. Do not act on it until they say so."
    );
    expect(startsOf(ASKER)[0]!.origin).toEqual({ kind: "session", sessionId: seatOf("reviewer") });
    // The person's views read the delivered asks from data, under the turn that carried them.
    expect(botAsks(ASKER).map((row) => [row.bot.name, row.state, row.answersTurnId])).toEqual(
      ["Reviewer", "Tester", "Docs"].map((name) => [name, "answered", startsOf(ASKER)[0]!.turnId])
    );
  });

  it("counts a failure, a stop and a usage limit as settled, and names the reset", async () => {
    for (const name of ["Reviewer", "Tester", "Docs"]) await ask(name);
    end(seatOf("reviewer"), await seatTurn("reviewer"), "error", {
      category: "internal",
      message: "It broke.",
    });
    end(seatOf("tester"), await seatTurn("tester"), "cancelled");
    await settle();
    expect(botAsks(ASKER).map((row) => row.state)).toEqual(["failed", "stopped", "working"]);
    // The queue names the reset from the session's limit window.
    const docs = seatOf("docs");
    const docsTurn = await seatTurn("docs");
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
    const message = String(startsOf(ASKER)[0]!.input);
    expect(message.split("\n")[1]).toBe(
      '"Reviewer" failed. "Tester" was stopped. "Docs" is at its usage limit.'
    );
    expect(message).toContain("  | It broke.");
    expect(message).toContain(
      `"Docs" is at its usage limit until ${new Date(resetsAt).toISOString().slice(0, 16).replace("T", " ")} UTC. Do not ask it again before then.`
    );
  });

  it("gives the agent an answer up to 6,000 characters and names the seat for the rest", async () => {
    await ask("Reviewer");
    answer(seatOf("reviewer"), await seatTurn("reviewer"), "x".repeat(7_000));
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    const message = String(startsOf(ASKER)[0]!.input);
    expect(message).toContain("x".repeat(5_999) + "…");
    expect(message).toMatch(/Its answer is longer: read_session ".+" for the rest\./);
  });

  const answersSent = () =>
    startsOf(ASKER).filter((p) => String(p.input).startsWith(ANSWERS_HEADER));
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
    answer(seatOf("reviewer"), await seatTurn("reviewer"), "Fine.");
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
    answer(seatOf("reviewer"), await seatTurn("reviewer"), "Fine.");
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
    answer(seatOf("reviewer"), await seatTurn("reviewer"), "Fine.");
    await vi.waitFor(() => expect(waitingAnswers()).toHaveLength(1));
    await run(sessionsApi.removeQueuedMessage, { sessionId: ASKER, id: waitingAnswers()[0]!.id });
    await ticks();
    expect(queuedMessages(ASKER).items).toEqual([]);
    expect(answersSent()).toHaveLength(1);
  });

  it("after a quit, sends again once the answers that never arrived, and never ones that did", async () => {
    await ask("Reviewer");
    answer(seatOf("reviewer"), await seatTurn("reviewer"), "Fine.");
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
    const arrived = answersSent()[0]!;
    runAsker(arrived.turnId, arrived.input);
    // Another ask's answers were on their way when Deus quit: marked, no message, no queue.
    seatRow("s-tester", "tester");
    endedTurn("s-tester", "t2");
    askRow("s-tester", "t2", "asking-2");
    db.exec("UPDATE bot_asks SET answers_turn_id = 'lost' WHERE session_id = 's-tester'");
    _resetDelivery();
    engine.startTurn.mockClear();
    resumeDelivery();
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
    await ticks();
    expect(answersSent()).toHaveLength(1);
    expect(String(answersSent()[0]!.input)).toContain('"Tester" answered.');
    expect(marks()).toEqual([arrived.turnId, answersSent()[0]!.turnId]);
  });

  it("at startup, sends again answers whose user message was stored without its text", async () => {
    seatRow("s-reviewer", "reviewer");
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
    answer(seatOf("reviewer"), await seatTurn("reviewer"), "Fine.");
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

  it("gives a bot moved to another agent a new seat while its old one holds only a settled answer", async () => {
    await run(sessionsApi.sendMessage, {
      sessionId: ASKER,
      content: "Go.",
      agentHarness: "codex-app-server",
      model: "m",
      turnId: "own",
    });
    await ask("Reviewer");
    const old = seatOf("reviewer");
    end(old, await seatTurn("reviewer"), "error", {
      category: "usage_limit",
      message: "Limit reached.",
    });
    await settle();
    fs.writeFileSync(
      path.join(home.dir, "bots", "reviewer", "BOT.md"),
      bot("Reviewer", "Now on Claude.").replace("codex-app-server", "claude-code")
    );
    await ask("Reviewer", { from: "other" });
    const seats = db
      .prepare("SELECT id, agent_harness, is_hidden FROM sessions WHERE bot_id = 'reviewer'")
      .all();
    expect(seats).toEqual(
      expect.arrayContaining([
        { id: old, agent_harness: "codex-app-server", is_hidden: 1 },
        { id: expect.any(String), agent_harness: "claude-code", is_hidden: 0 },
      ])
    );
    emit(ASKER, { type: "turn.started", sessionId: ASKER, turnId: "own", timestamp: seq });
    end(ASKER, "own");
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
    const message = String(answersSent()[0]!.input);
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
    answer(seatOf("reviewer"), await seatTurn("reviewer"), "Fine.");
    await ticks();
    expect(answersSent()).toHaveLength(0);
    expect(marks()).toEqual([null]);
    vi.mocked(settings.getSetting).mockImplementation(on);
    invalidate(["settings"]);
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
  });

  it("sends a usage limit's reset as it stands when the answers go, not as it was read", async () => {
    await ask("Reviewer");
    const seat = seatOf("reviewer");
    const turnId = await seatTurn("reviewer");
    const windowAt = Date.now() + 3_600_000;
    const storedAt = windowAt + 7_200_000;
    emit(seat, {
      type: "session.limits",
      sessionId: seat,
      turnId,
      windows: [{ id: "primary", usedPercent: 100, resetsAt: windowAt }],
      status: "limited",
      timestamp: seq,
    } as LifecycleEvent);
    // The queue's hold goes during the read (as after a restart): the stored time stands then.
    duringRead(() => run(sessionsApi.resumeQueuedMessages, { sessionId: seat }).then(() => {}));
    end(seat, turnId, "error", {
      category: "usage_limit",
      message: "Limit reached.",
      retryAt: storedAt,
    });
    await vi.waitFor(() => expect(answersSent()).toHaveLength(1));
    const at = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
    expect(String(answersSent()[0]!.input)).toContain(`until ${at(storedAt)} UTC`);
  });

  it("delivers nothing and marks nothing while Bots is off; turning it on delivers", async () => {
    follow();
    await ask("Reviewer");
    const on = vi.mocked(settings.getSetting).getMockImplementation()!;
    answer(seatOf("reviewer"), await seatTurn("reviewer"), "Fine.");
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

  it("reads an answer from the turn that gave it, however long the seat's next turn is", async () => {
    await run(sessionsApi.sendMessage, {
      sessionId: ASKER,
      content: "Go.",
      agentHarness: "codex-app-server",
      model: "m",
      turnId: "own",
    });
    await ask("Reviewer");
    const seat = seatOf("reviewer");
    answer(seat, await seatTurn("reviewer"), "The rounding is off.");
    // The person's next turn in the seat: more than a page of messages.
    start(seat, "later", "Keep going.");
    for (let i = 1; i <= 45; i++) {
      const stamp = {
        sessionId: seat,
        turnId: "later",
        messageId: `later-${i}`,
        outputIndex: i,
        timestamp: seq,
      };
      emit(seat, { type: "message.started", ...stamp, role: "assistant" });
      const part = {
        type: "text",
        id: `p-later-${i}`,
        sessionId: seat,
        messageId: stamp.messageId,
        text: `Step ${i}.`,
        state: "done",
      };
      emit(seat, { type: "message.part", ...stamp, partIndex: 0, part } as LifecycleEvent);
      emit(seat, { type: "message.ended", ...stamp });
    }
    end(seat, "later");
    emit(ASKER, { type: "turn.started", sessionId: ASKER, turnId: "own", timestamp: seq });
    end(ASKER, "own");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(2));
    expect(String(startsOf(ASKER)[1]!.input)).toContain("  | The rounding is off.");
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
    answer(seatOf("reviewer"), await seatTurn("reviewer"), "Fine.");
    await settle();
    expect(startsOf(ASKER)).toHaveLength(1);
    expect(holdingTurn(ASKER)).toBeDefined();
    emit(ASKER, { type: "turn.started", sessionId: ASKER, turnId: "own", timestamp: seq });
    end(ASKER, "own");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(2));
    expect(String(startsOf(ASKER)[1]!.input).split("\n")[1]).toBe('"Reviewer" answered.');
  });

  it("drops a hidden asker's asks", async () => {
    await ask("Reviewer");
    db.exec("UPDATE sessions SET is_hidden = 1 WHERE id = 'asker'");
    invalidate(["sessions"]);
    answer(seatOf("reviewer"), await seatTurn("reviewer"), "Fine.");
    await settle();
    expect(startsOf(ASKER)).toHaveLength(0);
    expect(botAsks(ASKER)).toEqual([]);
  });

  it("drops a hidden asker's queued asks from their seat, so no one's ask runs unread", async () => {
    await ask("Reviewer");
    await ask("Reviewer", { from: "other" });
    const seat = seatOf("reviewer");
    const [theirs] = botAsks("other");
    expect(queuedMessages(seat).items.map((item) => item.id)).toEqual([theirs!.turnId]);
    db.exec("UPDATE sessions SET is_hidden = 1 WHERE id = 'other'");
    invalidate(["sessions"]);
    await settle();
    answer(seat, await seatTurn("reviewer"), "Fine.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    await settle();
    expect(botAsks("other")).toEqual([]);
    expect(queuedMessages(seat).items).toEqual([]);
    expect(startsOf(seat)).toHaveLength(1);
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
    answer(seatOf("reviewer"), await seatTurn("reviewer"), "Fine.");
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
    expect(String(startsOf(ASKER)[1]!.input).split("\n")[1]).toBe('"Reviewer" answered.');
    expect(startsOf(ASKER)[1]!.config.permissionMode).toBe("plan");
  });

  it("reads a queued ask's newest retry", () => {
    seatRow("s-reviewer", "reviewer");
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
    seatRow("s-reviewer", "reviewer");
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
    answer(seatOf("reviewer"), await seatTurn("reviewer"), "R.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    expect(String(startsOf(ASKER)[0]!.input).split("\n")[1]).toBe('"Reviewer" answered.');
    expect(String(startsOf(ASKER)[0]!.input)).not.toContain("Tester");
    // The answers turn ends; the next turn's answers go when they are in.
    const delivered = startsOf(ASKER)[0]!;
    start(ASKER, delivered.turnId, delivered.input);
    end(ASKER, delivered.turnId);
    answer(seatOf("tester"), await seatTurn("tester"), "T.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(2));
    expect(String(startsOf(ASKER)[1]!.input).split("\n")[1]).toBe('"Tester" answered.');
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
    answer(seatOf("reviewer"), await seatTurn("reviewer"), "R.");
    answer(seatOf("tester"), await seatTurn("tester"), "T.");
    await settle();
    emit(ASKER, { type: "turn.started", sessionId: ASKER, turnId: "own", timestamp: seq });
    end(ASKER, "own");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(2));
    await settle();
    expect(startsOf(ASKER)).toHaveLength(2);
    const lines = String(startsOf(ASKER)[1]!.input).split("\n");
    expect(lines).toContain('"Reviewer" answered.');
    expect(lines).toContain('"Tester" answered.');
  });

  it("stops a queued ask alone, and says it was stopped after it is told", async () => {
    await ask("Reviewer");
    await ask("Reviewer", { from: "other" });
    const seat = seatOf("reviewer");
    const [theirs] = botAsks("other");
    expect(await stopAsk(seat, theirs!.turnId)).toEqual({ stopped: "queued" });
    expect(asks("other")).toEqual([["Reviewer", "stopped"]]);
    expect(asks()).toEqual([["Reviewer", "working"]]);
    await vi.waitFor(() => expect(startsOf("other")).toHaveLength(1));
    expect(String(startsOf("other")[0]!.input)).toContain('"Reviewer" was stopped.');
    await settle();
    expect(asks("other")).toEqual([["Reviewer", "stopped"]]);
  });

  it("stops a running ask alone: the asks queued behind it in the seat run", async () => {
    await ask("Reviewer");
    await ask("Reviewer", { from: "other" });
    const seat = seatOf("reviewer");
    const [mine] = botAsks(ASKER);
    const [theirs] = botAsks("other");
    expect(await stopAsk(seat, mine!.turnId)).toEqual({ stopped: "turn" });
    expect(engine.cancelTurn).toHaveBeenCalled();
    // Until the stopped turn lets go, the ask behind it still works.
    expect(asks("other")).toEqual([["Reviewer", "working"]]);
    end(seat, mine!.turnId, "cancelled");
    await vi.waitFor(() => expect(startsOf(seat)).toHaveLength(2));
    expect(startsOf(seat)[1]!.turnId).toBe(theirs!.turnId);
    expect(asks()).toEqual([["Reviewer", "stopped"]]);
    expect(asks("other")).toEqual([["Reviewer", "working"]]);
    answer(seat, theirs!.turnId, "Fine.");
    await vi.waitFor(() => expect(startsOf("other")).toHaveLength(1));
    expect(String(startsOf("other")[0]!.input).split("\n")[1]).toBe('"Reviewer" answered.');
  });

  it("settles an ask into a seat held at its usage limit", async () => {
    await ask("Reviewer");
    end(seatOf("reviewer"), await seatTurn("reviewer"), "error", {
      category: "usage_limit",
      message: "Limit reached.",
    });
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    await ask("Reviewer", { from: "other" });
    expect(asks("other")).toEqual([["Reviewer", "limited"]]);
    await vi.waitFor(() => expect(startsOf("other")).toHaveLength(1));
    expect(String(startsOf("other")[0]!.input)).toContain('"Reviewer" is at its usage limit.');
    expect(queuedMessages(seatOf("reviewer")).items).toEqual([]);
    // Its queued send is gone, and it still reads as it was told.
    await settle();
    expect(asks("other")).toEqual([["Reviewer", "limited"]]);
  });

  it("gives a bot moved off an agent at its usage limit a new seat, though the old chat's queue is held", async () => {
    await ask("Reviewer");
    const old = seatOf("reviewer");
    end(old, await seatTurn("reviewer"), "error", {
      category: "usage_limit",
      message: "Limit reached.",
    });
    // Told of the limit: nothing is owed, and the old chat's queue is held with nothing in it.
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    expect(queuedMessages(old)).toMatchObject({ paused: "limit", items: [] });
    fs.writeFileSync(
      path.join(home.dir, "bots", "reviewer", "BOT.md"),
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

  it("keeps a seat that still owes an answer when the bot's agent changes, then gives a new one", async () => {
    await ask("Reviewer");
    const old = seatOf("reviewer");
    const first = await seatTurn("reviewer");
    fs.writeFileSync(
      path.join(home.dir, "bots", "reviewer", "BOT.md"),
      bot("Reviewer", "Reviewer role, now on Claude.").replace("codex-app-server", "claude-code")
    );
    // Owed: the second ask queues in the same seat and still runs and is answered there.
    await ask("Reviewer", { from: "other" });
    expect(seatOf("reviewer")).toBe(old);
    answer(old, first, "First.");
    await vi.waitFor(() => expect(startsOf(old)).toHaveLength(2));
    answer(old, startsOf(old)[1]!.turnId, "Second.");
    await vi.waitFor(() => expect(startsOf("other")).toHaveLength(1));
    expect(asks("other")).toEqual([["Reviewer", "answered"]]);
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    end(ASKER, startsOf(ASKER)[0]!.turnId);
    // Nothing owed: a third chat's ask gets a new seat on the new agent.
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
    const seat = seatOf("reviewer");
    end(seat, await seatTurn("reviewer"), "error", {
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
        await run(sessionsApi.resumeQueuedMessages, { sessionId: seat });
      }
      return listed;
    });
    await ask("Reviewer", { from: "other" });
    // Released, the ask runs in the seat: nothing told "other" it hit the limit.
    await vi.waitFor(() => expect(startsOf(seat)).toHaveLength(2));
    expect(resumed).toBe(true);
    await settle();
    expect(startsOf("other")).toHaveLength(0);
    expect(asks("other")).toEqual([["Reviewer", "working"]]);
    answer(seat, startsOf(seat)[1]!.turnId, "Fine.");
    await vi.waitFor(() => expect(startsOf("other")).toHaveLength(1));
    expect(String(startsOf("other")[0]!.input).split("\n")[1]).toBe('"Reviewer" answered.');
  });

  it("lets a bot read sessions and refuses its writes", async () => {
    await ask("Reviewer");
    const seat = seatOf("reviewer");
    const tools = operatorTools(botSource(seat));
    const as = { ...caller, sessionId: seat } as never;
    const signal = new AbortController().signal;
    expect((await tools.call("list_sessions", {}, as, signal)).isError).toBeFalsy();
    for (const [name, args] of [
      ["rename", { session: seat, name: "Me" }],
      ["send_message", { session: ASKER, message: "Hi." }],
      ["ask_bot", { bot: "Tester", message: "Hi." }],
    ] as const) {
      const refused = await tools.call(name, args, as, signal);
      expect(refused.isError, name).toBe(true);
    }
    expect(text(await tools.call("rename", { session: seat, name: "Me" }, as, signal))).toContain(
      "A bot does not start, message, stop, rename or archive chats."
    );
    expect(db.prepare("SELECT agent_messages FROM sessions WHERE id = ?").pluck().get(seat)).toBe(
      0
    );
    expect(hasAgentMessages(seat)).toBe(false);
    expect(botSource(seat)!.instructions).toContain("You are Reviewer, a bot the person keeps.");
  });

  it("refuses an unknown bot, wrong arguments and Plan mode", async () => {
    const unknown = await ask("Nobody");
    expect(unknown.isError).toBe(true);
    expect(text(unknown)).toContain('\\"Docs\\", \\"Reviewer\\", \\"Tester\\"');
    const wrong = await operatorTools(botSource(ASKER)).call(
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
        path.join(home.dir, "bots", "reviewer", "BOT.md"),
        `---\nname: Reviewer\nagent: gemini\n${model}---\nBe Reviewer.\n`
      );
    write("model: gemini-pro\n");
    expect(text(await ask("Reviewer"))).toContain('Asked \\"Reviewer\\".');
    await seatTurn("reviewer");
    expect(startsOf(seatOf("reviewer"))[0]!.config.model).toBe("gemini-pro");

    write("");
    const refused = await ask("Reviewer", { turnId: "asking-2" });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("needs a model line in its BOT.md");
    expect(asks()).toHaveLength(1);
  });

  it("after a restart, waits for the ask still working, then delivers", async () => {
    for (const name of ["Reviewer", "Tester", "Docs"]) await ask(name);
    answer(seatOf("tester"), await seatTurn("tester"), "Two tests missing.");
    answer(seatOf("docs"), await seatTurn("docs"), "README is stale.");
    const working = await seatTurn("reviewer");
    _resetDelivery();
    follow();
    await settle();
    expect(startsOf(ASKER)).toHaveLength(0);
    answer(seatOf("reviewer"), working, "Looks fine.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
  });

  it("at start, delivers asks that settled before the quit; one that never ran was interrupted", async () => {
    seatRow("s-reviewer", "reviewer");
    seatRow("s-tester", "tester");
    endedTurn("s-reviewer", "t1");
    askRow("s-reviewer", "t1");
    askRow("s-tester", "never");
    expect(asks()).toEqual([
      ["Reviewer", "answered"],
      ["Tester", "interrupted"],
    ]);
    follow();
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    expect(String(startsOf(ASKER)[0]!.input).split("\n")[1]).toBe(
      '"Reviewer" answered. "Tester" did not answer.'
    );
  });

  it("describes a restart-interrupted turn without claiming Deus quit", async () => {
    seatRow("s-reviewer", "reviewer");
    db.prepare(
      "INSERT INTO turns (session_id, turn_id, started_at) VALUES ('s-reviewer', 't1', 1)"
    ).run();
    askRow("s-reviewer", "t1");
    expect(settleInterruptedSessions().ok).toBe(true);
    expect(asks()).toEqual([["Reviewer", "interrupted"]]);
    follow();
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    const message = String(startsOf(ASKER)[0]!.input);
    expect(message.split("\n")[1]).toBe('"Reviewer" did not answer.');
    expect(message).toContain(
      '"Reviewer" did not answer: its ask stopped before it finished. You can ask it again.'
    );
    expect(message).not.toContain("quit");
  });

  it("keeps the order asked for asks minted in the same millisecond", () => {
    seatRow("s-reviewer", "reviewer");
    seatRow("s-tester", "tester");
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
    expect(botSource(ASKER)?.tools.map((t) => t.name)).toEqual(["ask_bot"]);
    switchTo(false);
    expect(botSource("later")).toBeUndefined();
    // Asked first while on: still both; asked first while off: still neither.
    expect(botSource(ASKER)?.instructions).toContain("call ask_bot");
    switchTo(true);
    expect(botSource("later")).toBeUndefined();
    expect(botSource(ASKER)?.tools.map((t) => t.name)).toEqual(["ask_bot"]);
  });

  it("refuses in words and records nothing when a chat that kept ask_bot calls it while off", async () => {
    expect(botSource(ASKER)?.tools.map((t) => t.name)).toEqual(["ask_bot"]);
    vi.mocked(settings.getSetting).mockReturnValue(false);
    expect(botSource(ASKER)?.tools.map((t) => t.name)).toEqual(["ask_bot"]);
    const result = await ask("Reviewer");
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Nothing was asked.");
    expect(db.prepare("SELECT COUNT(*) FROM bot_asks").pluck().get()).toBe(0);
    expect(db.prepare("SELECT COUNT(*) FROM sessions WHERE bot_id IS NOT NULL").pluck().get()).toBe(
      0
    );
    // Not even the bot's repository: nothing is made before the setting is read.
    expect(fs.existsSync(path.join(home.dir, "bots", "reviewer", ".git"))).toBe(false);
  });

  it("records nothing when the asking turn is stopped while the ask is being written", async () => {
    const given = new AbortController();
    const host = operatorHost();
    const list = host.list.bind(host);
    vi.spyOn(host, "list").mockImplementation(async (...args) => {
      given.abort();
      return list(...args);
    });
    const result = await operatorTools(botSource(ASKER)).call(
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
    const seat = seatOf("reviewer");
    await vi.waitFor(() => expect(holdingTurn(seat)).toBeDefined());
    const [mine] = botAsks(ASKER);
    // What the asking chat's live read pushes, each time it is pushed.
    const pushed: string[] = [];
    const stop = onInvalidate((resources, ctx) => {
      if (resources.includes("chatBots") && ctx?.sessionIds?.includes(ASKER))
        pushed.push(chatBots(ASKER).asks[0]!.state);
    });
    expect(await stopAsk(seat, mine!.turnId)).toEqual({ stopped: "turn" });
    await settle();
    stop();
    expect(startsOf(seat)).toHaveLength(0);
    expect(asks()).toEqual([["Reviewer", "stopped"]]);
    expect(pushed.length).toBeGreaterThan(0);
    expect(pushed).not.toContain("interrupted");
    expect(pushed.at(-1)).toBe("stopped");
  });

  it.each([true, false])(
    "names the queue's reset for an ask at its usage limit, not the error's (window known: %s)",
    async (timed) => {
      await ask("Reviewer");
      const seat = seatOf("reviewer");
      const turnId = await seatTurn("reviewer");
      const resetsAt = Date.now() + 3_600_000;
      if (timed)
        emit(seat, {
          type: "session.limits",
          sessionId: seat,
          turnId,
          windows: [{ id: "primary", usedPercent: 100, resetsAt }],
          status: "limited",
          timestamp: seq,
        } as LifecycleEvent);
      end(seat, turnId, "error", {
        category: "usage_limit",
        message: "Limit reached.",
        retryAt: resetsAt + 10_000,
      });
      await settle();
      expect(queuedMessages(seat).paused).toBe("limit");
      const [row] = botAsks(ASKER);
      expect(row).toMatchObject({ state: "limited" });
      expect(row!.resetsAt).toBe(timed ? resetsAt : undefined);
    }
  );

  it("reads an ask once however many turns its delivery's id ran as", async () => {
    seatRow("s-reviewer", "reviewer");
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
    botSource(ASKER);
    switchTo(true);
    // First asked while off: no bots until a restart. Never asked: it can, as a new chat would.
    expect(chatBots(ASKER).canAsk).toBe(false);
    expect(chatBots("later").canAsk).toBe(true);
    seatRow("s-reviewer", "reviewer");
    expect(chatBots("s-reviewer").canAsk).toBe(false);
  });

  it("does nothing while off, and still reads stored asks", async () => {
    seatRow("s-reviewer", "reviewer");
    endedTurn("s-reviewer", "t1");
    askRow("s-reviewer", "t1");
    vi.mocked(settings.getSetting).mockReturnValue(false);
    expect(botSource(ASKER)).toBeUndefined();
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

describe("a bot's home", () => {
  const homeCaller = (sessionId: string, turnId = "home-turn") =>
    ({ ...caller, sessionId, turnId }) as never;
  const workIn = (home: string, workspace: string, turnId?: string) =>
    operatorTools(botSource(home)).call(
      "work_in",
      { workspace, message: "Look at it." },
      homeCaller(home, turnId),
      new AbortController().signal
    );
  const commits = (slug: string) =>
    runGit(["rev-list", "--count", "HEAD"], { cwd: path.join(home.dir, "bots", slug) }).then(
      Number
    );

  it("lives in the bot's own folder, made once, with one chat that keeps tell_user", async () => {
    const opened = await openHome("reviewer");
    expect(await openHome("reviewer")).toEqual(opened);
    const ws = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(opened.workspaceId) as {
      kind: string;
      state: string;
      slug: string;
    };
    expect(ws).toMatchObject({ kind: "home", state: "ready", slug: "reviewer" });
    const root = path.join(home.dir, "bots");
    expect(computeWorkspacePath({ kind: "home", root_path: root, slug: "reviewer" })).toBe(
      path.join(root, "reviewer")
    );
    expect(
      db
        .prepare("SELECT id, bot_id, agent_messages FROM sessions WHERE workspace_id = ?")
        .all(opened.workspaceId)
    ).toEqual([{ id: opened.sessionId, bot_id: "reviewer", agent_messages: null }]);
    expect(fs.existsSync(path.join(root, "reviewer", ".git"))).toBe(true);
    expect(fs.existsSync(path.join(root, "reviewer", "memory"))).toBe(true);
    expect(await commits("reviewer")).toBe(1);
  });

  it("never takes over a project the person keeps at the bots folder", async () => {
    db.prepare("INSERT INTO repositories (id, name, root_path) VALUES ('mine', 'bots', ?)").run(
      path.join(home.dir, "bots")
    );
    db.exec(
      "INSERT INTO workspaces (id, repository_id, slug, state) VALUES ('wm', 'mine', 'notes', 'ready')"
    );
    await expect(openHome("reviewer")).rejects.toThrow("The bots folder is one of your projects");
    expect(getRepositoryRows(db).map((r) => r.name)).toEqual(["bots", "repo"]);
  });

  it("never takes over a project at the bots folder that has no workspace yet", async () => {
    db.prepare("INSERT INTO repositories (id, name, root_path) VALUES ('mine', 'bots', ?)").run(
      path.join(home.dir, "bots")
    );
    await expect(openHome("reviewer")).rejects.toThrow("The bots folder is one of your projects");
    expect(db.prepare("SELECT COUNT(*) FROM workspaces WHERE kind = 'home'").pluck().get()).toBe(0);
    expect(getRepositoryRows(db).map((r) => r.name)).toEqual(["bots", "repo"]);
  });

  it("makes no home when Bots is turned off while its repository is being made", async () => {
    const opening = openHome("reviewer");
    vi.mocked(settings.getSetting).mockReturnValue(false);
    await expect(opening).rejects.toThrow("Bots is off");
    expect(db.prepare("SELECT COUNT(*) FROM workspaces WHERE kind = 'home'").pluck().get()).toBe(0);
  });

  it("is in no project list", async () => {
    await openHome("reviewer");
    expect(getRepositoryRows(db).map((r) => r.name)).toEqual(["repo"]);
    expect(getAllRepositories(db).map((r) => r.name)).toEqual(["repo"]);
    expect((await operatorHost().projects!(caller as never)).map((p) => p.name)).toEqual(["repo"]);
  });

  it("takes messages as any local chat, queued while it works", async () => {
    const { sessionId } = await openHome("reviewer");
    const send = (turnId: string) =>
      run(sessionsApi.sendMessage, {
        sessionId,
        content: "Hello.",
        agentHarness: "codex-app-server",
        model: "m",
        turnId,
      });
    await send("h1");
    expect(await send("h2")).toMatchObject({ queued: true });
    expect(queuedMessages(sessionId).items.map((item) => item.id)).toEqual(["h2"]);
  });

  it("works in a workspace through its seat, and the answer comes home", async () => {
    db.exec(
      "INSERT INTO workspaces (id, repository_id, slug, title, state) VALUES ('w2', 'r', 'second', 'Second', 'ready')"
    );
    const { sessionId } = await openHome("reviewer");
    expect((await workIn(sessionId, "checkout")).isError).toBeFalsy();
    const [askRow] = botAsks(sessionId);
    expect(askRow).toMatchObject({ bot: { slug: "reviewer" }, state: "working" });
    const seat = askRow!.seat.sessionId;
    expect(askRow!.seat).toMatchObject({ workspaceId: "w", workspace: "checkout" });
    expect(db.prepare("SELECT workspace_id FROM sessions WHERE id = ?").pluck().get(seat)).toBe(
      "w"
    );
    // One call per workspace in a turn; another workspace is allowed.
    expect(text(await workIn(sessionId, "checkout"))).toContain(
      "You already went into that workspace in this turn."
    );
    expect((await workIn(sessionId, "second")).isError).toBeFalsy();
    // A home is not a workspace to work in.
    expect((await workIn(sessionId, "reviewer", "home-turn-2")).isError).toBe(true);
    // The seat's turn may edit the bot's notebook; an ordinary chat's has no such folder.
    await vi.waitFor(() => expect(startsOf(seat)).toHaveLength(1));
    expect(startsOf(seat)[0]!.config.additionalDirectories).toEqual([
      path.join(home.dir, "bots", "reviewer", "memory"),
    ]);
    await run(sessionsApi.sendMessage, {
      sessionId: ASKER,
      content: "Hi.",
      agentHarness: "codex-app-server",
      model: "m",
      turnId: "plain",
    });
    expect(startsOf(ASKER)[0]!.config.additionalDirectories).toBeUndefined();
    answer(seat, startsOf(seat)[0]!.turnId, "Checked.");
    answer(seatOf("reviewer", "w2"), await seatTurnIn("w2"), "Also fine.");
    await vi.waitFor(() => expect(startsOf(sessionId).length).toBeGreaterThan(0));
    expect(String(startsOf(sessionId).at(-1)!.input)).toContain("  | Checked.");
  });

  it("runs a bot's chats on the bot's model and thinking, whoever sends", async () => {
    fs.writeFileSync(
      path.join(home.dir, "bots", "reviewer", "BOT.md"),
      "---\nname: Reviewer\nrole: Reads.\nmark: eye:green\nagent: codex-app-server\nmodel: bot-model\nthinking: high\n---\nBe Reviewer.\n"
    );
    const { sessionId } = await openHome("reviewer");
    await run(sessionsApi.sendMessage, {
      sessionId,
      content: "Hello.",
      agentHarness: "codex-app-server",
      model: "composer-model",
      thinkingLevel: "low",
      turnId: "h1",
    });
    expect(startsOf(sessionId)[0]!.config).toMatchObject({
      model: "bot-model",
      thinkingLevel: "high",
    });
    await workIn(sessionId, "checkout");
    const seat = seatOf("reviewer");
    await vi.waitFor(() => expect(startsOf(seat)).toHaveLength(1));
    expect(startsOf(seat)[0]!.config).toMatchObject({ model: "bot-model", thinkingLevel: "high" });
  });

  it("is listed to nobody but its own chat", async () => {
    const { sessionId } = await openHome("reviewer");
    const listed = async (from: string) =>
      (await operatorHost().list({ ...caller, kind: "session", sessionId: from } as never, {})).map(
        (entry) => entry.id
      );
    expect(await listed(ASKER)).not.toContain(sessionId);
    expect(await listed(sessionId)).toContain(sessionId);
    const sent = await operatorTools(botSource(ASKER)).call(
      "send_message",
      { session: sessionId, message: "Hi." },
      caller as never,
      new AbortController().signal
    );
    expect(sent.isError).toBe(true);
  });

  it("is asked, never messaged by another chat; the person still types in its tab", async () => {
    await ask("Reviewer");
    const seat = seatOf("reviewer");
    const sent = await operatorTools(botSource("other")).call(
      "send_message",
      { session: seat, message: "Hello." },
      { ...caller, sessionId: "other" } as never,
      new AbortController().signal
    );
    expect(text(sent)).toContain("That is a bot's chat. Ask the bot with ask_bot.");
    await seatTurn("reviewer");
    expect(
      await run(sessionsApi.sendMessage, {
        sessionId: seat,
        content: "From the person.",
        agentHarness: "codex-app-server",
        model: "m",
        turnId: "person",
      })
    ).toMatchObject({ queued: true });
  });

  it("names a workspace as the sidebar does, and gives a seat no starter", async () => {
    db.exec("UPDATE workspaces SET title = 'Checkout flow' WHERE id = 'w'");
    const { sessionId } = await openHome("reviewer");
    expect(text(await workIn(sessionId, "checkout"))).toContain(
      'You are working in \\"Checkout flow\\" now, in your own chat there.'
    );
    const [row] = botAsks(sessionId);
    expect(row!.seat.workspace).toBe("Checkout flow");
    const entry = (await operatorHost().list({ ...caller, kind: "session" } as never, {})).find(
      (each) => each.id === row!.seat.sessionId
    );
    expect(entry?.startedBy).toEqual({ kind: "person" });
    fs.writeFileSync(path.join(home.dir, "bots", "reviewer", "memory", "note.md"), "Cents.\n");
    homeWatch.released(row!.seat.sessionId, "t1", { ended: true, finished: true });
    await _commitsDone();
    expect(
      await runGit(["log", "-1", "--format=%s"], { cwd: path.join(home.dir, "bots", "reviewer") })
    ).toBe("Reviewer in Checkout flow\n");
  });

  it("tells a seat its ask came from its own home", async () => {
    const { sessionId } = await openHome("reviewer");
    await workIn(sessionId, "checkout");
    const seat = seatOf("reviewer");
    await vi.waitFor(() => expect(startsOf(seat)).toHaveLength(1));
    expect(readAsk(String(startsOf(seat)[0]!.input))?.from).toBe("your home");
  });

  it("makes the bot's folder a repository at its first ask, so a seat's note is its own commit", async () => {
    const folder = path.join(home.dir, "bots", "reviewer");
    expect(fs.existsSync(path.join(folder, ".git"))).toBe(false);
    await ask("Reviewer");
    const seat = seatOf("reviewer");
    const turn = await seatTurn("reviewer");
    fs.writeFileSync(path.join(folder, "memory", "note.md"), "Cents, not floats.\n");
    answer(seat, turn, "Noted.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    // The app follows turns with the bots' watch; this file's engine runs only the delivery's.
    homeWatch.released(seat, turn, { ended: true, finished: true });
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

  it("commits what a turn changed in its folder, and pushes the bots read after every turn", async () => {
    const opened = await openHome("reviewer");
    const pushed: string[][] = [];
    const stop = onInvalidate((resources) => void pushed.push([...resources]));
    fs.appendFileSync(
      path.join(home.dir, "bots", "reviewer", "BOT.md"),
      "Check migrations first.\n"
    );
    homeWatch.released(opened.sessionId, "t1", { ended: true, finished: true });
    await _commitsDone();
    expect(await commits("reviewer")).toBe(2);
    expect(pushed.filter((resources) => resources.includes("bots"))).toHaveLength(1);
    expect(
      await runGit(["log", "-1", "--format=%s"], { cwd: path.join(home.dir, "bots", "reviewer") })
    ).toBe("Reviewer at home\n");
    // The bot commits its own change (a revert): nothing is left for Deus, the read still goes.
    const cwd = path.join(home.dir, "bots", "reviewer");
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
    homeWatch.released(opened.sessionId, "t2", { ended: true, finished: true });
    await _commitsDone();
    stop();
    expect(await commits("reviewer")).toBe(3);
    expect(pushed.filter((resources) => resources.includes("bots"))).toHaveLength(2);
  });

  it("pushes the asking chat's read when the project its seat was in is removed", async () => {
    db.exec(`
      INSERT INTO repositories (id, name, root_path) VALUES ('rb', 'other-repo', '/tmp/other-repo');
      INSERT INTO workspaces (id, repository_id, slug, state) VALUES ('wb', 'rb', 'elsewhere', 'ready');
    `);
    const { sessionId } = await openHome("reviewer");
    expect((await workIn(sessionId, "elsewhere")).isError).toBeFalsy();
    const seat = seatOf("reviewer", "wb");
    answer(seat, await seatTurnIn("wb"), "Done.");
    await settle();
    expect(chatBots(sessionId).asks).toHaveLength(1);
    db.exec("UPDATE workspaces SET state = 'archived' WHERE id = 'wb'");
    const pushed: string[][] = [];
    const stop = onInvalidate((resources) => void pushed.push([...resources]));
    removeRepo("rb", repoRemoval("rb", holdingTurn).confirmation, holdingTurn);
    stop();
    expect(pushed.some((resources) => resources.includes("chatBots"))).toBe(true);
    expect(chatBots(sessionId).asks).toEqual([]);
  });

  it("is refused while Bots is off", async () => {
    vi.mocked(settings.getSetting).mockReturnValue(false);
    await expect(openHome("reviewer")).rejects.toThrow("Bots is off");
  });

  it("refuses to open the home of a bot with no model, in the ask's words", async () => {
    fs.writeFileSync(
      path.join(home.dir, "bots", "reviewer", "BOT.md"),
      "---\nname: Reviewer\nagent: gemini\n---\nBe Reviewer.\n"
    );
    await expect(openHome("reviewer")).rejects.toThrow(
      '"Reviewer" needs a model line in its BOT.md: Gemini has no default one.'
    );
    expect(db.prepare("SELECT COUNT(*) FROM workspaces WHERE kind = 'home'").pluck().get()).toBe(0);
  });

  it("keeps one chat: a new chat in a home is refused", async () => {
    const { workspaceId } = await openHome("reviewer");
    await expect(run(sessionsApi.createSession, { workspaceId })).rejects.toThrow(
      "A bot's home has one chat."
    );
    expect(
      db.prepare("SELECT COUNT(*) FROM sessions WHERE workspace_id = ?").pluck().get(workspaceId)
    ).toBe(1);
  });

  it("finishes a first commit cut short, so the bot as made is its first commit", async () => {
    const folder = path.join(home.dir, "bots", "reviewer");
    await runGit(["init", "-b", "main"], { cwd: folder });
    await ask("Reviewer");
    const seat = seatOf("reviewer");
    const turn = await seatTurn("reviewer");
    fs.writeFileSync(path.join(folder, "memory", "note.md"), "Cents.\n");
    answer(seat, turn, "Noted.");
    homeWatch.released(seat, turn, { ended: true, finished: true });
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

  it("gives a home a new chat when the bot's agent changed, in the same workspace", async () => {
    const before = await openHome("reviewer");
    fs.writeFileSync(
      path.join(home.dir, "bots", "reviewer", "BOT.md"),
      bot("Reviewer", "Now on Claude.").replace("codex-app-server", "claude-code")
    );
    const after = await openHome("reviewer");
    expect(after.workspaceId).toBe(before.workspaceId);
    expect(after.sessionId).not.toBe(before.sessionId);
    expect(
      db
        .prepare("SELECT id, agent_harness, is_hidden FROM sessions WHERE workspace_id = ?")
        .all(before.workspaceId)
    ).toEqual(
      expect.arrayContaining([
        { id: before.sessionId, agent_harness: "codex-app-server", is_hidden: 1 },
        { id: after.sessionId, agent_harness: "claude-code", is_hidden: 0 },
      ])
    );
  });

  it("keeps a home's chat while the person's turn runs there, whatever the bot's agent became", async () => {
    const before = await openHome("reviewer");
    engine.startTurn.mockImplementation(async () => {});
    await run(sessionsApi.sendMessage, {
      sessionId: before.sessionId,
      content: "Hello.",
      agentHarness: "codex-app-server",
      model: "m",
      turnId: "mine",
    });
    fs.writeFileSync(
      path.join(home.dir, "bots", "reviewer", "BOT.md"),
      bot("Reviewer", "Now on Claude.").replace("codex-app-server", "claude-code")
    );
    expect(await openHome("reviewer")).toEqual(before);
    expect(
      db.prepare("SELECT is_hidden FROM sessions WHERE id = ?").pluck().get(before.sessionId)
    ).toBe(0);
  });

  it("restores an archived home on open, with the same workspace and chat", async () => {
    const opened = await openHome("reviewer");
    db.prepare("UPDATE workspaces SET state = 'archived' WHERE id = ?").run(opened.workspaceId);
    expect(
      db.prepare("SELECT state FROM workspaces WHERE id = ?").pluck().get(opened.workspaceId)
    ).toBe("archived");
    expect(await openHome("reviewer")).toEqual(opened);
    expect(
      db.prepare("SELECT state FROM workspaces WHERE id = ?").pluck().get(opened.workspaceId)
    ).toBe("ready");
  });

  it("commits past the folder's own failing hook, and clears a stale index lock", async () => {
    const opened = await openHome("reviewer");
    const folder = path.join(home.dir, "bots", "reviewer");
    const hooks = path.join(folder, "my-hooks");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    // Staging runs none of the person's hooks either.
    const marker = path.join(home.dir, "staged-by-hook");
    fs.writeFileSync(path.join(hooks, "post-index-change"), `#!/bin/sh\ntouch "${marker}"\n`, {
      mode: 0o755,
    });
    await runGit(["config", "core.hooksPath", hooks], { cwd: folder });
    const lock = path.join(folder, ".git", "index.lock");
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(lock, old, old);
    fs.appendFileSync(path.join(folder, "BOT.md"), "Check migrations first.\n");
    homeWatch.released(opened.sessionId, "t1", { ended: true, finished: true });
    await _commitsDone();
    expect(await commits("reviewer")).toBe(2);
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("commits nothing when Bots is turned off before the turn's commit step runs", async () => {
    const opened = await openHome("reviewer");
    fs.appendFileSync(
      path.join(home.dir, "bots", "reviewer", "BOT.md"),
      "Check migrations first.\n"
    );
    homeWatch.released(opened.sessionId, "t1", { ended: true, finished: true });
    vi.mocked(settings.getSetting).mockReturnValue(false);
    await _commitsDone();
    expect(await commits("reviewer")).toBe(1);
  });

  it("runs a send on the bot's model whatever model or gateway it names, only on the bot's agent", async () => {
    fs.writeFileSync(
      path.join(home.dir, "bots", "reviewer", "BOT.md"),
      "---\nname: Reviewer\nrole: Reads.\nmark: eye:green\nagent: codex-app-server\nmodel: bot-model\n---\nBe Reviewer.\n"
    );
    const { sessionId } = await openHome("reviewer");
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
      `INSERT INTO sessions (id, workspace_id, agent_harness, bot_id) VALUES ('old-seat', 'w', 'claude-code', 'reviewer')`
    );
    await run(sessionsApi.sendMessage, {
      sessionId: "old-seat",
      content: "Hello.",
      agentHarness: "claude-code",
      model: "own-model",
      turnId: "o1",
    });
    expect(startsOf("old-seat")[0]!.config.model).toBe("own-model");
  });

  it("runs a new chat's first send on the bot's agent, whatever agent the send names", async () => {
    fs.writeFileSync(
      path.join(home.dir, "bots", "reviewer", "BOT.md"),
      "---\nname: Reviewer\nrole: Reads.\nmark: eye:green\nagent: codex-app-server\nmodel: bot-model\n---\nBe Reviewer.\n"
    );
    const { sessionId } = await openHome("reviewer");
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
      path.join(home.dir, "bots", "reviewer", "BOT.md"),
      "---\nname: Reviewer\nrole: Reads.\nmark: eye:green\nagent: codex-app-server\nmodel: bot-model\n---\nBe Reviewer.\n"
    );
    const { sessionId } = await openHome("reviewer");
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

  it("gives a seat in a coordinator workspace no board tools", async () => {
    db.exec("UPDATE workspaces SET role = 'coordinator' WHERE id = 'w'");
    await ask("Reviewer");
    const seat = seatOf("reviewer");
    await seatTurn("reviewer");
    expect(pinBoardTools(seat)).toBe(false);
    expect(db.prepare("SELECT board_tools FROM sessions WHERE id = ?").pluck().get(seat)).toBe(0);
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
    const seat = seatOf("reviewer", "w2");
    answer(seat, await seatTurnIn("w2"), "Fine.");
    await vi.waitFor(() => expect(startsOf("worker")).toHaveLength(1));
    end("worker", startsOf("worker")[0]!.turnId);
    await settle();
    const archive = (target: { sessions?: string[]; workspaces?: string[] }) =>
      operatorTools(botSource("other")).call(
        "archive",
        target,
        { ...caller, sessionId: "other" } as never,
        new AbortController().signal
      );
    expect(text(await archive({ sessions: [seat] }))).toContain("That is a bot's chat.");
    const archived = await archive({ workspaces: ["second"] });
    expect(archived.isError).toBeFalsy();
    expect(text(archived)).toContain("are kept");
    expect(db.prepare("SELECT state FROM workspaces WHERE id = 'w2'").pluck().get()).toBe(
      "archived"
    );
  });

  it("is refused when another chat archives a bot's chat", async () => {
    await ask("Reviewer");
    const seat = seatOf("reviewer");
    answer(seat, await seatTurn("reviewer"), "Done.");
    await vi.waitFor(() => expect(startsOf(ASKER)).toHaveLength(1));
    const archived = await operatorTools(botSource("other")).call(
      "archive",
      { sessions: [seat] },
      { ...caller, sessionId: "other" } as never,
      new AbortController().signal
    );
    expect(text(archived)).toContain("That is a bot's chat. Ask the bot with ask_bot.");
    expect(db.prepare("SELECT is_hidden FROM sessions WHERE id = ?").pluck().get(seat)).toBe(0);
  });

  it("names a queue's sender as the sidebar does even when a home shares its workspace's name", async () => {
    await openHome("reviewer");
    db.exec(`
      INSERT INTO workspaces (id, repository_id, slug, state) VALUES ('w3', 'r', 'reviewer', 'ready');
      INSERT INTO sessions (id, workspace_id, agent_harness) VALUES ('sender', 'w3', 'codex-app-server');
    `);
    await run(sessionsApi.sendMessage, {
      sessionId: ASKER,
      content: "Hi.",
      agentHarness: "codex-app-server",
      model: "m",
      turnId: "busy",
    });
    await enqueueMessage(
      {
        sessionId: ASKER,
        turnId: "queued",
        content: "From sender.",
        agentHarness: "codex-app-server",
        model: "m",
      } as never,
      { kind: "session", sessionId: "sender" }
    );
    const view = queueView({ ...caller, kind: "session", sessionId: "other" } as never, ASKER);
    expect(view.senderName({ kind: "session", sessionId: "sender" })).toBe('"reviewer:1"');
  });

  it("never returns the bots' repository as a project for its origin", async () => {
    const { workspaceId } = await openHome("reviewer");
    const hidden = db
      .prepare("SELECT repository_id FROM workspaces WHERE id = ?")
      .pluck()
      .get(workspaceId);
    db.prepare("UPDATE repositories SET git_origin_url = ? WHERE id = ?").run(
      "https://github.com/acme/bots",
      hidden
    );
    vi.spyOn(githubRemote, "defaultBranch").mockResolvedValue("main");
    const added = await addCloudRepository("acme/bots");
    expect(added.id).not.toBe(hidden);
  });

  it("while off, leaves homes out of every read and reads no ask at startup", async () => {
    await openHome("reviewer");
    vi.mocked(settings.getSetting).mockReturnValue(false);
    const prepare = vi.spyOn(db, "prepare");
    follow();
    const reads = operations([...workspaceHandlers, ...repoHandlers]);
    const groups = await reads(workspacesApi.workspaces, {});
    expect(groups.flatMap((group) => group.workspaces).map((w) => w.kind)).not.toContain("home");
    expect((await reads(reposApi.repos)).map((repo) => repo.name)).toEqual(["repo"]);
    expect(botSource(ASKER)).toBeUndefined();
    await settle();
    expect(prepare.mock.calls.some(([sql]) => String(sql).includes("bot_asks"))).toBe(false);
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
    expect(parseBot("x", "---\nname: X\nagent: gemini\n---\nB")?.model).toBeUndefined();
    expect(parseBot("x", "no frontmatter")).toBeUndefined();
    expect(parseBot("x", "---\nname: X\nagent: nope\n---\nBrief")).toBeUndefined();
    expect(parseBot("x", "---\nname: X\nagent: claude-code\n---\n")).toBeUndefined();
    // Names and roles are one bounded line; an unknown mark is the default.
    expect(
      parseBot("x", "---\nname: |\n  Two\n  lines\nagent: claude-code\n---\nB")
    ).toBeUndefined();
    expect(
      parseBot("x", `---\nname: ${"n".repeat(41)}\nagent: claude-code\n---\nB`)
    ).toBeUndefined();
    expect(parseBot("x", "---\nname: X\nmark: skull:pink\nagent: claude-code\n---\nB")?.mark).toBe(
      "bot:gray"
    );
    const bots = [parseBot("reviewer", bot("Reviewer", "Reads."))!];
    expect(findBot(bots, "@reviewer")?.slug).toBe("reviewer");
    expect(findBot(bots, "REVIEWER")?.slug).toBe("reviewer");
    // A folder named with capitals is found by its folder name in any case; a name comes first.
    const folder = [{ ...bots[0]!, slug: "CodeReview", name: "Reviewer" }];
    expect(findBot(folder, "@codereview")?.slug).toBe("CodeReview");
  });

  it("skips a bot whose brief is over the limit, never cutting it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const long = `${"Read first. ".repeat(700)}Never push.`;
    expect(parseBot("x", `---\nname: X\nagent: claude-code\n---\n${long}`)).toBeUndefined();
    expect(
      parseBot("x", `---\nname: X\nagent: claude-code\n---\n${long.slice(-7_000)}`)?.brief
    ).toContain("Never push.");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("over 8000 characters"));
  });

  it("keeps two bots whose names are each other's folders, and finds a name before a slug", () => {
    for (const [slug, name] of [
      ["a", "B"],
      ["b", "A"],
    ]) {
      fs.mkdirSync(path.join(home.dir, "bots", slug!));
      fs.writeFileSync(path.join(home.dir, "bots", slug!, "BOT.md"), bot(name!, "Swapped."));
    }
    const bots = listBots();
    expect(bots.filter((each) => each.role === "Swapped.").map((each) => each.slug)).toEqual([
      "b",
      "a",
    ]);
    expect(findBot(bots, "A")?.slug).toBe("b");
    expect(findBot(bots, "@b")?.slug).toBe("a");
  });

  it("skips a broken entry and a duplicate name, and never throws", () => {
    fs.mkdirSync(path.join(home.dir, "bots", "broken", "BOT.md"), { recursive: true });
    fs.mkdirSync(path.join(home.dir, "bots", "twin"));
    fs.writeFileSync(path.join(home.dir, "bots", "twin", "BOT.md"), bot("Reviewer", "Twin."));
    expect(listBots().map((each) => each.slug)).toEqual(["docs", "reviewer", "tester"]);
    expect(botSource(ASKER)).toBeDefined();
  });
});

describe("the ask a seat receives", () => {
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
