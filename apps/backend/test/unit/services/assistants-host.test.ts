import { sessionTools } from "../../../src/services/session-tools";
// This computer as the operator tools' host (LLP 0019), against a scratch
// SQLite database built from the fresh schema: its chats as sessions, read
// from their rows; a turn sent, stopped and answered through the app's own
// paths (stood in for here); what it enforces at its commit; and the tools
// reached through MCP (`agentMcp`) and as a chat's own.

import Database from "better-sqlite3";
import { captureException } from "@sentry/node";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { z } from "zod";
import { WireRequestError } from "@zvada/agent-server/client";
import { createOperator, Refused } from "@zvada/agent-server/operator";
import { WIRE_ERROR_CODES } from "@zvada/agent-server/protocol";
import { TELL_USER } from "@shared/agent-message";
import { DEUS_TOOLS_SERVER } from "@shared/mcp-servers";
import type { ToolPart } from "@shared/protocol-types";
import { CATALOG_MODEL_LISTS, defaultModelId, pickerModels } from "@shared/models";
import type { Op } from "@shared/api/op";
import { SCHEMA_SQL } from "@shared/schema";
import { deusTools } from "../../../../agent-server/agents/deus-tools";
import { setHost } from "../../../../agent-server/host-link";

const state = vi.hoisted(() => ({
  db: null as unknown as import("better-sqlite3").Database,
  ops: {} as Record<string, (input: Record<string, unknown>) => unknown>,
  listeners: new Set<(resources: readonly string[], ctx?: { sessionIds?: string[] }) => void>(),
  live: new Map<string, string>(),
  pending: [] as {
    requestId: string;
    sessionId: string;
    method: string;
    params: Record<string, unknown>;
  }[],
  answered: [] as { requestId: string; reply: unknown }[],
  sent: [] as { input: Record<string, unknown>; origin?: unknown }[],
  stopped: [] as { sessionId: string; by: unknown }[],
  sendRefusal: null as Error | null,
  naming: null as null | (() => Promise<void>),
  feedback: [] as unknown[],
  sending: null as null | Promise<void>,
  stored: {} as Record<string, string>,
  created: 0,
}));

vi.mock(import("../../../src/services/machine-load"), async (original) => ({
  ...(await original()),
  readMachineLoad: async ({ includeDisk }) => ({
    cpu: { grade: "none", perCore: 0.5, idle: 0.7 },
    memory: { grade: "none", level: 1 },
    disk: includeDisk ? { grade: "severe", free: 0, total: 500 * 1024 ** 3 } : undefined,
  }),
}));
vi.mock("../../../src/lib/database", () => ({
  getDatabase: () => state.db,
  canonicalDatabaseFile: () => ":memory:",
}));
vi.mock("../../../src/services/query-engine", () => ({
  runAsThisComputer: async (op: Op<string, z.ZodObject>, input: unknown) => {
    const answer = state.ops[op.name];
    if (!answer) throw new Error(`no stand-in for ${op.name}`);
    return answer(op.input.parse(input ?? {}));
  },
  onInvalidate: (listener: (resources: readonly string[]) => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  },
  invalidate: (resources: string[], ctx?: { sessionIds?: string[] }) => {
    for (const listener of [...state.listeners]) listener(resources, ctx);
  },
}));
vi.mock("../../../src/services/server-name", () => ({ getServerName: () => "Proof Mac" }));
vi.mock("@sentry/node", () => ({ captureException: vi.fn() }));
vi.mock(import("../../../src/services/agent/chat-turn"), async (original) => ({
  ...(await original()),
  holdingTurn: (id: string) => {
    const turnId = state.live.get(id);
    if (turnId) return { turnId, phase: "running" as const };
  },
  setupStop: () => undefined,
}));
vi.mock("../../../src/services/agent/service", () => ({
  isConnected: () => false,
  getLocalAgents: () => ({ status: () => state.ops.localStatus?.({}) }),
  ownSettings: () => undefined,
}));
vi.mock("../../../src/services/agent/tool-relay", () => ({
  pendingFor: (sessionId: string) => state.pending.filter((r) => r.sessionId === sessionId),
  answer: (requestId: string, reply: unknown) => {
    state.answered.push({ requestId, reply });
    state.pending = state.pending.filter((r) => r.requestId !== requestId);
    return true;
  },
  isPrompt: (method: string) => method === "askUserQuestion" || method === "exitPlanMode",
}));
vi.mock("../../../src/services/agent/turns", () => ({
  sendMessage: async (input: Record<string, unknown>, origin?: unknown) => {
    if (state.sendRefusal) throw state.sendRefusal;
    state.live.set(input.sessionId as string, input.turnId as string);
    if (state.sending) await state.sending;
    state.sent.push({ input, origin });
    return { turnId: input.turnId };
  },
  stopSession: async ({ sessionId }: { sessionId: string }, by: unknown) => {
    state.stopped.push({ sessionId, by });
    const turnId = state.live.get(sessionId)!;
    state.live.delete(sessionId);
    endTurn(sessionId, turnId, "cancelled", by);
    return { unconfirmed: false };
  },
}));
// The app's own workspace creation runs; only its name lookup (git) and its
// background start are stood in for, the lookup awaitable so a test can act
// while a creation waits on it.
vi.mock("../../../src/services/workspace-checkout", () => ({
  pickWorkspaceName: async () => {
    await state.naming?.();
    const n = ++state.created;
    return { slug: `new${n}`, branchName: `lab/new${n}` };
  },
  initializeWorkspace: async () => {},
}));
vi.mock("../../../src/services/settings.service", () => ({ getSetting: vi.fn() }));
vi.mock("../../../src/services/operator/feedback", () => ({
  FEEDBACK_CATEGORIES: ["tool", "mcp", "ux", "docs", "model", "other"],
  FeedbackNotSent: class extends Error {},
  sendFeedback: async (report: unknown) => {
    state.feedback.push(report);
    return { threadId: "thread  1\u202e\nfrom" };
  },
}));
vi.mock("../../../src/services/account-session", () => ({
  currentAccountSession: () => ({ accountId: "user_a", cloudUrl: "https://cloud.test" }),
}));
vi.mock("../../../src/services/remote-machine.service", () => ({
  getMachineId: () => "0123456789abcdef",
}));
vi.mock("../../../src/services/assistants/store", () => ({
  findAssistant: (_host: unknown, clientId: string) =>
    state.stored[clientId]
      ? { clientId, access: state.stored[clientId], name: "Claude" }
      : undefined,
}));

import { LOCAL_CALLER, Registry, type Caller } from "../../../src/api/registry";
import * as db from "../../../src/db";
import handlers from "../../../src/api/assistants";
import sessionHandlers from "../../../src/api/sessions";
import workspaceHandlers from "../../../src/api/workspaces";
import * as api from "@shared/api/assistants";
import * as gh from "../../../src/services/gh.service";
import * as turns from "../../../src/services/agent/turns";
import {
  AgentServerDisconnectedError,
  AppError,
  ChatBusyError,
  ConflictError,
} from "../../../src/lib/errors";
import { hasAgentMessages } from "../../../src/services/agent/agent-messages";
import { buildTurnStartParams } from "../../../src/services/agent/run-config";
import {
  claimLocalRetry,
  deleteFailedWorkspace,
  failStart,
  finishLocalStart,
  runWorkspaceAttempt,
} from "../../../src/services/workspace-lifecycle";
import { createDeusHost } from "../../../src/services/operator/host";
import * as boards from "../../../src/services/boards/store";
import * as access from "../../../src/services/assistants/access";
import { getSetting } from "../../../src/services/settings.service";
import { _resetOperator, theOperator } from "../../../src/services/operator";
import { READ_ONLY } from "../../../src/services/assistants/sentences";
import { wireTestTurnNotices } from "../../fixtures/turn-notices";
import { assistantCaller, insertBoard, operations } from "../../helpers";

const LEAD = { kind: "session", sessionId: "s-lead" } as const;
const totalChanges = () => state.db.prepare("SELECT total_changes()").pluck().get();

function insertWorkspace(
  id: string,
  slug: string,
  options: { state?: string; first?: string; startedBy?: unknown; repo?: string } = {}
) {
  state.db
    .prepare(
      `INSERT INTO workspaces (id, repository_id, slug, state, first_session_id, started_by)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      options.repo ?? "r-shop",
      slug,
      options.state ?? "ready",
      options.first ?? null,
      options.startedBy && (options.startedBy as { kind: string }).kind !== "person"
        ? JSON.stringify(options.startedBy)
        : null
    );
}

function insertChat(id: string, workspaceId: string, startedBy?: unknown, current = true) {
  state.db
    .prepare("INSERT INTO sessions (id, workspace_id, status, started_by) VALUES (?, ?, 'idle', ?)")
    .run(id, workspaceId, startedBy ? JSON.stringify(startedBy) : null);
  if (current)
    state.db
      .prepare("UPDATE workspaces SET current_session_id = ? WHERE id = ?")
      .run(id, workspaceId);
}

function endTurn(sessionId: string, turnId: string, stopReason: string, by?: unknown) {
  state.db
    .prepare(
      `INSERT INTO turns (session_id, turn_id, ended_at, outcome, cancelled_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id, turn_id) DO UPDATE SET ended_at = excluded.ended_at, outcome = excluded.outcome,
         cancelled_by = COALESCE(excluded.cancelled_by, turns.cancelled_by)`
    )
    .run(
      sessionId,
      turnId,
      Date.now(),
      JSON.stringify({ stopReason }),
      by ? JSON.stringify(by) : null
    );
}

function message(sessionId: string, turnId: string, role: string, text: string, origin?: unknown) {
  const id = `m-${Math.random()}`;
  const part = { id: `p-${id}`, messageId: id, sessionId, type: "text", text };
  state.db
    .prepare("INSERT INTO messages (id, session_id, role, turn_id, origin) VALUES (?, ?, ?, ?, ?)")
    .run(id, sessionId, role, turnId, origin ? JSON.stringify(origin) : null);
  state.db
    .prepare(
      "INSERT INTO parts (id, message_id, session_id, type, data) VALUES (?, ?, ?, 'text', ?)"
    )
    .run(part.id, id, sessionId, JSON.stringify(part));
  return id;
}

/** Checkout finished and the workspace is ready with its first chat. */
function ready(entry: { id: string; workspace: { id: string } }) {
  const w = state.db
    .prepare("SELECT started_by FROM workspaces WHERE id = ?")
    .get(entry.workspace.id) as { started_by: string | null };
  state.db
    .prepare("INSERT INTO sessions (id, workspace_id, status, started_by) VALUES (?, ?, 'idle', ?)")
    .run(entry.id, entry.workspace.id, w.started_by);
  state.db
    .prepare("UPDATE workspaces SET state = 'ready', current_session_id = ? WHERE id = ?")
    .run(entry.id, entry.workspace.id);
  changed();
}

const changed = (sessionIds?: string[]) => {
  for (const listener of [...state.listeners]) listener(["workspaces", "sessions"], { sessionIds });
};

beforeEach(() => {
  wireTestTurnNotices();
  state.db = new Database(":memory:");
  state.db.exec(SCHEMA_SQL);
  state.db
    .prepare(
      "INSERT INTO repositories (id, name, root_path) VALUES ('r-shop', 'demo-shop', '/repos/demo-shop')"
    )
    .run();
  state.db
    .prepare(
      "INSERT INTO repositories (id, name, git_origin_url) VALUES ('r-cloud', 'widget', 'https://github.com/acme/widget')"
    )
    .run();
  insertWorkspace("w-lead", "lead");
  insertChat("s-lead", "w-lead");
  state.ops = {
    diffFiles: () => ({ files: [], total_count: 0 }),
    archiveWorkspace: ({ workspaceId }) => {
      state.db.prepare("UPDATE workspaces SET state = 'archived' WHERE id = ?").run(workspaceId);
    },
    agentModels: () => ({ lists: CATALOG_MODEL_LISTS }),
  };
  state.listeners.clear();
  state.live.clear();
  state.pending = [];
  state.answered = [];
  state.sent = [];
  state.stopped = [];
  state.sendRefusal = null;
  state.stored = { claude: "operate" };
  state.created = 0;
  state.naming = null;
  state.feedback = [];
  state.sending = null;
  _resetOperator();
});
afterEach(() => state.db.close());

describe("local agent readiness", () => {
  it.each([
    [undefined, { state: "not_installed", detail: "Not available on this computer" }],
    ["1.5.14", { state: "unknown", detail: "Installs on first use" }],
  ])("reads all agents once, including a missing CLI with version %s", async (version, gemini) => {
    const read = vi.fn(() => ({
      clis: [
        { harness: "gemini", state: "missing", version },
        { harness: "codex-app-server", state: "unmanaged" },
        { harness: "claude-code", state: "ready" },
      ],
      auth: [
        { harness: "claude-code", state: "signed_in", email: "member@example.com", methods: [] },
        { harness: "codex-app-server", state: "signed_out", methods: [] },
      ],
      logins: [],
    }));
    state.ops.agentAuth = read;
    expect(await createDeusHost().agents!(assistantWho())).toEqual([
      { harness: "claude-code", state: "ready" },
      {
        harness: "codex-app-server",
        state: "signed_out",
        detail: "sign in under Settings → AI Providers",
      },
      { harness: "gemini", ...gemini },
    ]);
    expect(read).toHaveBeenCalledExactlyOnceWith({});
    const local = await createDeusHost().agents!({
      ...LEAD,
      turnId: "lead-turn",
      harness: "claude-code",
      permissionMode: "bypass_permissions",
    });
    expect(local.find((row) => row.harness === "codex-app-server")?.detail).toContain(
      'Call PersonStep with {"step":"agent","agent":"codex-app-server"}'
    );
  });

  it("throws when Settings could not read the agents", async () => {
    state.ops.agentAuth = () => ({ auth: [], clis: [], logins: [], error: "Engine disconnected" });
    await expect(createDeusHost().agents!(assistantWho())).rejects.toThrow("Engine disconnected");
  });

  it("lists agent readiness and the host's reason when the model list is refused", async () => {
    state.ops.agentAuth = () => ({
      clis: [{ harness: "gemini", state: "ready" }],
      auth: [{ harness: "gemini", state: "signed_out", methods: [] }],
      logins: [],
    });
    const host = createDeusHost();
    vi.spyOn(host, "models").mockRejectedValue(
      new Refused({ code: "access", detail: "Ask the owner." })
    );
    const list = await createOperator(host).call(
      "list_models",
      { agent: "gemini" },
      assistantWho()
    );
    expect(list).toContain("gemini  signed out: sign in under Settings → AI Providers");
    expect(list).toContain(
      "refused (access): You may not do this here. Nothing was done. Ask the owner."
    );
  });
});

describe("chats as sessions", () => {
  it("each chat is a session numbered in its workspace; one being set up is its first, under its minted id", async () => {
    const host = createDeusHost();
    insertChat("s-second", "w-lead", LEAD);
    insertWorkspace("w-new", "fresh", { state: "initializing", first: "s-first", startedBy: LEAD });
    const all = await host.list(LOCAL_CALLER as never, {});
    expect(all.map((e) => [e.id, e.workspace.name, e.chat, e.status, e.current])).toEqual([
      ["s-lead", "lead", 1, "idle", false],
      ["s-second", "lead", 2, "idle", true],
      ["s-first", "fresh", 1, "setting_up", true],
    ]);
    expect(all.find((e) => e.id === "s-first")?.startedBy).toEqual(LEAD);
  });

  it("a view carries each message's sender, who stopped a turn, the running turn and a cursor", async () => {
    const host = createDeusHost();
    message("s-lead", "t1", "user", "do it", LEAD);
    message("s-lead", "t1", "assistant", "halfway");
    endTurn("s-lead", "t1", "cancelled", { kind: "person" });
    message("s-lead", "t2", "user", "again");
    state.live.set("s-lead", "t2");
    const view = await host.view(LOCAL_CALLER as never, "s-lead", { last: 10 });
    expect(view.status).toBe("working");
    expect(view.running).toBe("t2");
    expect(view.lastEnded).toEqual({
      turnId: "t1",
      outcome: "cancelled",
      cancelledBy: { kind: "person" },
      steers: {},
    });
    expect(view.turns.map((t) => [t.turnId, t.outcome])).toEqual([
      ["t1", "cancelled"],
      ["t2", "running"],
    ]);
    expect(view.turns[0]?.messages[0]?.origin).toEqual(LEAD);
    // The turn still running is read again, whole; the one that ended is not.
    const after = await host.view(LOCAL_CALLER as never, "s-lead", { after: view.cursor });
    expect(after.turns.map((t) => t.turnId)).toEqual(["t2"]);
    await expect(
      host.view(LOCAL_CALLER as never, "s-lead", { after: "x" as never })
    ).rejects.toThrow();
    expect(await host.turn(LOCAL_CALLER as never, "s-lead", "t1")).toMatchObject({
      state: "ended",
      outcome: "cancelled",
    });
    expect(await host.turn(LOCAL_CALLER as never, "s-lead", "t2")).toEqual({
      state: "running",
      steers: {},
    });
    expect(await host.turn(LOCAL_CALLER as never, "s-lead", "nope")).toEqual({ state: "unknown" });
  });
});

describe("sending and starting", () => {
  it("resolves the account's default and thinking once before a held first delivery", async () => {
    const host = createDeusHost();
    const harness = "codex-app-server";
    const lists = [
      {
        harness,
        source: "live",
        models: ["first", "account-pick"].map((id) => ({
          harness,
          id,
          label: id,
          isDefault: id === "account-pick",
          thinking: { levels: ["low", "medium"] },
        })),
      },
    ];
    const read = vi.fn(() => ({ lists }));
    state.ops.agentModels = read;
    const entry = await host.start!(LEAD as never, startInput({ harness }));
    expect(read).toHaveBeenCalledExactlyOnceWith({ harness, workspaceId: undefined });
    ready(entry);
    await vi.waitFor(() => expect(state.sent).toHaveLength(1));
    expect(read).toHaveBeenCalledOnce();
    expect(state.sent[0].input).toMatchObject({
      agentHarness: harness,
      model: "account-pick",
      thinkingLevel: "medium",
    });
  });

  it("quotes an empty list before creating a workspace or a chat", async () => {
    const host = createDeusHost();
    const why = "The CLI timed out while reading models.";
    const read = vi.fn(() => ({
      lists: [{ harness: "codex-app-server", models: [], source: "catalog", error: why }],
    }));
    state.ops.agentModels = read;
    const sessionsBefore = state.db.prepare("SELECT id FROM sessions").all();
    state.ops.localStatus = () => ({
      clis: [{ harness: "codex-app-server", state: "ready" }],
      auth: [{ harness: "codex-app-server", state: "signed_in", methods: [] }],
      logins: [],
    });
    await expect(
      host.start!(LEAD as never, startInput({ harness: "Codex" }))
    ).rejects.toMatchObject({
      code: "unsupported",
      message: expect.not.stringContaining("PersonStep"),
    });
    expect(state.created).toBe(0);
    state.ops.localStatus = () => ({
      clis: [{ harness: "codex-app-server", state: "missing", version: "1.0" }],
      auth: [],
      logins: [],
    });
    await expect(
      host.start!(
        LEAD as never,
        startInput({ harness: "Codex", workspace: { id: "w-lead", name: "lead" } })
      )
    ).rejects.toMatchObject({
      code: "unsupported",
      message: expect.stringContaining(
        `no models are available to choose for Codex ("${why}"). Call PersonStep with {"step":"agent","agent":"codex-app-server"}`
      ),
    });
    expect(state.db.prepare("SELECT id FROM sessions").all()).toEqual(sessionsBefore);
    expect(read.mock.calls).toEqual([
      [{ harness: "codex-app-server", workspaceId: undefined }],
      [{ harness: "codex-app-server", workspaceId: "w-lead" }],
    ]);
    expect(state.sent).toHaveLength(0);
  });

  it("sends to a fresh Codex chat on its catalog model and the person's thinking level while discovery is pending", async () => {
    state.db
      .prepare("UPDATE sessions SET agent_harness = 'codex-app-server' WHERE id = 's-lead'")
      .run();
    const pending = Promise.withResolvers<{ lists: [] }>();
    const read = vi.fn(() => pending.promise);
    state.ops.agentModels = read;
    vi.mocked(getSetting).mockReturnValueOnce("ultra");
    try {
      const reply = await createOperator(createDeusHost()).call(
        "send_message",
        { session: "lead:1", message: "continue", wait: 0 },
        assistantWho()
      );
      expect(reply).toMatch(/^sent to /);
      expect(state.sent).toHaveLength(1);
      expect(state.sent[0].input).toMatchObject({
        model: defaultModelId(CATALOG_MODEL_LISTS, "codex-app-server"),
        thinkingLevel: "ultra",
      });
      expect(read).not.toHaveBeenCalled();
    } finally {
      pending.resolve({ lists: [] });
    }
  });

  it("refuses a follow-up before discovery when the chat has neither a recorded model nor a catalog model", async () => {
    state.db.prepare("UPDATE sessions SET agent_harness = 'gemini' WHERE id = 's-lead'").run();
    const read = vi.fn(state.ops.agentModels);
    state.ops.agentModels = read;
    await expect(
      createOperator(createDeusHost()).call(
        "send_message",
        { session: "lead:1", message: "continue", wait: 0 },
        assistantWho()
      )
    ).rejects.toMatchObject({
      code: "unsupported",
      message: expect.stringMatching(
        /has no recorded model.*choose a model for Gemini in the chat.*start_session with a model.*Nothing was sent/
      ),
    });
    expect(read).not.toHaveBeenCalled();
    expect(state.sent).toHaveLength(0);
  });

  it("refuses to deliver to an unknown stored agent before reading settings or sending", async () => {
    state.db
      .prepare("UPDATE sessions SET agent_harness = 'future-agent' WHERE id = 's-lead'")
      .run();
    const host = createDeusHost();
    const read = vi.fn(state.ops.agentModels);
    state.ops.agentModels = read;
    await expect(
      createOperator(host).call(
        "send_message",
        { session: "lead:1", message: "continue", wait: 0 },
        assistantWho()
      )
    ).rejects.toMatchObject({
      code: "unsupported",
      message: expect.stringContaining('"future-agent" does not run here. Nothing was sent.'),
    });
    expect(read).not.toHaveBeenCalled();
    expect(state.sent).toHaveLength(0);
  });

  it("continues on the recorded model and thinking without asking for a list", async () => {
    const host = createDeusHost();
    const read = vi.fn();
    state.ops.agentModels = read;
    state.db
      .prepare("INSERT INTO turns (session_id, turn_id, started_at, execution) VALUES (?, ?, ?, ?)")
      .run(
        "s-lead",
        "t0",
        1,
        JSON.stringify({ harness: "claude-code", model: "older-model", thinkingLevel: "low" })
      );
    await host.send(LEAD as never, "s-lead", { turnId: "t1", message: "continue", origin: LEAD });
    expect(read).not.toHaveBeenCalled();
    expect(state.sent[0].input).toMatchObject({
      agentHarness: "claude-code",
      model: "older-model",
      thinkingLevel: "low",
    });
  });

  it("a send is the app's, with the minted turn id and the sender; a busy chat is refused as busy", async () => {
    const host = createDeusHost();
    await host.send(LEAD as never, "s-lead", { turnId: "t9", message: "hi", origin: LEAD });
    expect(state.sent[0]).toMatchObject({
      input: { sessionId: "s-lead", turnId: "t9", content: "hi" },
      origin: LEAD,
    });
    state.live.delete("s-lead");
    state.sendRefusal = new ChatBusyError("Another turn won admission");
    const follow = { session: "lead:1", message: "follow up", wait: 0 };
    expect(await createOperator(host).call("send_message", follow, assistantWho())).toContain(
      'nothing was sent to "lead:1": another turn started there first.'
    );
  });

  it("a new workspace holds its first task and sends it as the minted turn once ready; a stop drops it", async () => {
    const host = createDeusHost();
    const input = {
      turnId: "first-1",
      project: { id: "r-shop", name: "demo-shop" },
      message: "build",
      origin: LEAD,
    };
    const entry = await host.start!(LEAD as never, input as never);
    expect(entry).toMatchObject({ status: "setting_up", startedBy: LEAD });
    state.db
      .prepare("UPDATE workspaces SET setup_status = 'running' WHERE id = ?")
      .run(entry.workspace.id);
    ready(entry);
    await vi.waitFor(() => expect(state.sent.map((s) => s.input.turnId)).toEqual(["first-1"]));

    const second = await host.start!(LEAD as never, { ...input, turnId: "first-2" } as never);
    expect(await host.cancel!(LEAD as never, second.id)).toBe("first_task_dropped");
    ready(second);
    expect(state.sent).toHaveLength(1);
  });

  it("counts both starting workspaces and ready ones running setup against the agent's cap", async () => {
    const host = createDeusHost();
    const input = {
      turnId: "x",
      project: { id: "r-shop", name: "demo-shop" },
      message: "go",
      origin: LEAD,
    };
    const start = (turnId: string) => host.start!(LEAD as never, { ...input, turnId } as never);
    const first = await start("first");
    await start("second");
    await start("third");
    const limit = { refusal: { code: "limit_setting_up" } };
    await expect(start("fourth")).rejects.toMatchObject(limit);
    const status = state.db.prepare("UPDATE workspaces SET setup_status = ? WHERE id = ?");
    status.run("running", first.workspace.id);
    ready(first);
    await expect(start("fourth")).rejects.toMatchObject(limit);
    // The person's own start is not an agent's.
    await expect(
      host.start!(LOCAL_CALLER as never, { ...input, origin: { kind: "person" } } as never)
    ).resolves.toMatchObject({ status: "setting_up" });
    status.run("completed", first.workspace.id);
    await expect(start("fourth")).resolves.toMatchObject({ status: "setting_up" });
  });

  it("a start by an archived starter, or into an archived workspace, is refused at the commit", async () => {
    const host = createDeusHost();
    insertWorkspace("w-old", "old", { state: "archived" });
    insertChat("s-old", "w-old");
    const input = {
      turnId: "y",
      project: { id: "r-shop", name: "demo-shop" },
      message: "go",
      origin: LEAD,
    };
    await expect(
      host.start!(LEAD as never, { ...input, workspace: { id: "w-old", name: "old" } } as never)
    ).rejects.toMatchObject({ refusal: { code: "archived" } });
    await expect(
      host.start!({ kind: "session", sessionId: "s-old" } as never, input as never)
    ).rejects.toMatchObject({ refusal: { code: "archived" } });
  });

  it("a second opinion: a new chat in a workspace, started by the agent, sent at once", async () => {
    const host = createDeusHost();
    const entry = await host.start!(
      LEAD as never,
      {
        turnId: "second-1",
        project: { id: "r-shop", name: "demo-shop" },
        workspace: { id: "w-lead", name: "lead" },
        message: "review this",
        origin: LEAD,
      } as never
    );
    // Chats are numbered by id (UUID7, so by creation); the fixtures' ids are not UUIDs.
    expect(entry).toMatchObject({ workspace: { name: "lead" }, startedBy: LEAD, current: true });
    const chats = (await host.list(LOCAL_CALLER as never, {})).filter(
      (e) => e.workspace.name === "lead"
    );
    expect(chats.map((c) => c.chat).sort()).toEqual([1, 2]);
    expect(state.sent[0]).toMatchObject({ input: { sessionId: entry.id, turnId: "second-1" } });
  });

  it("a stop is of the turn named, by whoever stops it", async () => {
    const host = createDeusHost();
    state.live.set("s-lead", "t1");
    expect(await host.cancel!(LEAD as never, "s-lead", "other")).toBe("not_running");
    expect(await host.cancel!(LEAD as never, "s-lead", "t1")).toBe("stopped");
    // F6: named as a send's sender is, so another reader sees who, not an id.
    expect(state.stopped).toEqual([{ sessionId: "s-lead", by: { ...LEAD, name: "lead:1" } }]);
  });
});

describe("archiving one chat (the owner's ruling, 2026-11-20)", () => {
  it("a chat an agent started is hidden, the current chat moves, and it takes no messages", async () => {
    const host = createDeusHost();
    insertChat("s-second", "w-lead", LEAD);
    await host.archive!(LEAD as never, { kind: "session", id: "s-second" });
    const row = state.db.prepare("SELECT is_hidden FROM sessions WHERE id = 's-second'").get() as {
      is_hidden: number;
    };
    expect(row.is_hidden).toBe(1);
    const w = state.db
      .prepare("SELECT current_session_id FROM workspaces WHERE id = 'w-lead'")
      .get() as { current_session_id: string };
    expect(w.current_session_id).toBe("s-lead");
    expect((await host.list(LOCAL_CALLER as never, {})).map((e) => e.id)).not.toContain("s-second");
    await expect(
      host.send(LEAD as never, "s-second", { turnId: "z", message: "hi", origin: LEAD })
    ).rejects.toMatchObject({ refusal: { code: "archived" } });
  });

  it("a chat an assistant started is archived by that assistant, as an agent's is", async () => {
    const host = createDeusHost();
    state.stored.claude = "operate";
    const by = { kind: "assistant", id: "assistant:claude", name: "Claude" };
    insertChat("s-second", "w-lead", by);
    expect(await host.archive!(assistantWho(), { kind: "session", id: "s-second" })).toEqual({
      note: "The chat is put away; its workspace stays.",
    });
    const row = state.db.prepare("SELECT is_hidden FROM sessions WHERE id = 's-second'").get() as {
      is_hidden: number;
    };
    expect(row.is_hidden).toBe(1);
  });

  it("a chat the person started is not archived on its own, by an agent or an assistant", async () => {
    const host = createDeusHost();
    state.stored.claude = "operate";
    insertChat("s-mine", "w-lead");
    for (const caller of [LEAD, assistantWho()])
      await expect(
        host.archive!(caller as never, { kind: "session", id: "s-mine" })
      ).rejects.toMatchObject({
        refusal: {
          code: "unsupported",
          detail:
            "A chat the person started is closed by the person in Deus; archive its workspace instead if that is what was asked.",
        },
      });
  });

  it("a workspace's last visible chat is not archived on its own", async () => {
    const host = createDeusHost();
    insertWorkspace("w-kid", "kid", { startedBy: LEAD });
    insertChat("s-kid", "w-kid", LEAD);
    await expect(
      host.archive!(LEAD as never, { kind: "session", id: "s-kid" })
    ).rejects.toMatchObject({
      refusal: { code: "unsupported" },
    });
  });

  it("the commit refuses a chat still working, and one whose chats are not archived", async () => {
    const host = createDeusHost();
    insertChat("s-second", "w-lead", LEAD);
    state.live.set("s-second", "t1");
    await expect(
      host.archive!(LEAD as never, { kind: "session", id: "s-second" })
    ).rejects.toMatchObject({
      refusal: { code: "busy", state: "working" },
    });
    state.live.clear();
    insertWorkspace("w-kid", "kid", { startedBy: { kind: "session", sessionId: "s-second" } });
    insertChat("s-kid", "w-kid", { kind: "session", sessionId: "s-second" });
    await expect(
      host.archive!(LEAD as never, { kind: "session", id: "s-second" })
    ).rejects.toMatchObject({
      refusal: { code: "has_children", sessions: ["s-kid"] },
    });
  });
});

describe("archiving a workspace with a running turn", () => {
  const caller = {
    ...LEAD,
    turnId: "lead-turn",
    harness: "claude-code",
    permissionMode: "bypass_permissions",
  } as const;
  const target = { kind: "workspace", id: "w-work" } as const;
  const worker = { kind: "session", sessionId: "s-work" } as const;
  beforeEach(() => {
    insertWorkspace("w-work", "work", { startedBy: LEAD });
    insertChat("s-work", "w-work", LEAD);
    state.live.set("s-work", "first");
  });

  it("refuses an unarchived child before asking to stop its parent", async () => {
    insertChat("s-child", "w-lead", worker);
    await expect(createDeusHost().archive!(caller, target)).rejects.toMatchObject({
      refusal: { code: "has_children", sessions: ["s-child"] },
    });
  });

  it("refuses another starter's working chat before asking to stop the caller's chat", async () => {
    insertChat("s-other", "w-work");
    state.live.set("s-other", "other-turn");
    await expect(createDeusHost().archive!(caller, target)).rejects.toMatchObject({
      refusal: { code: "not_yours", sessions: ["s-other"], state: "working" },
    });
  });

  it.each(["working", "needs_input"])(
    "names both of the caller's active chats when the first is %s",
    async (status) => {
      insertChat("s-second", "w-work", LEAD);
      state.live.set("s-second", "second");
      if (status === "needs_input") {
        state.pending.push({
          sessionId: "s-work",
          requestId: "plan",
          method: "exitPlanMode",
          params: {},
        });
      }
      await expect(createDeusHost().archive!(caller, target)).rejects.toMatchObject({
        refusal: { code: "busy", sessions: ["s-work", "s-second"], state: status },
      });
    }
  );

  it("the operator leaves the turn running if a child starts between preflight and commit", async () => {
    const host = createDeusHost();
    const archive = host.archive!;
    vi.spyOn(host, "archive").mockImplementationOnce((who, subject) => {
      insertChat("s-child", "w-lead", worker);
      return archive(who, subject);
    });
    await expect(
      createOperator(host).call("archive", { workspaces: ["work"] }, caller)
    ).rejects.toMatchObject({
      code: "has_children",
    });
    expect(state.stopped).toEqual([]);
    expect(state.live.get("s-work")).toBe("first");
  });
});

describe("through MCP and as a chat's own tools", () => {
  const mcp = (message: unknown, caller: Caller, signal?: AbortSignal) =>
    new Registry(handlers).run(
      api.agentMcp.name,
      api.agentMcp.kind,
      { message },
      { caller, signal }
    ) as Promise<{
      result: {
        content: Array<{ text: string }>;
        isError?: boolean;
        tools?: Array<{ name: string }>;
        instructions?: string;
      };
    }>;
  const toolCall = (id: number, name: string, args: Record<string, unknown>) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const call = async (caller: Caller, name: string, args: Record<string, unknown>) => {
    const reply = await mcp(toolCall(1, name, args), caller);
    return { text: reply.result.content[0].text as string, isError: reply.result.isError === true };
  };

  function projectWithCheckout() {
    const project = mkdtempSync(join(tmpdir(), "deus-operator-"));
    onTestFinished(() => rmSync(project, { recursive: true, force: true }));
    state.db.prepare("UPDATE repositories SET root_path=? WHERE id='r-shop'").run(project);
    const root = join(project, ".deus", "lead");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, ".git"), "gitdir: ../../.git/worktrees/lead\n");
    return project;
  }

  describe("read_pull_requests", () => {
    let project: string;
    const reader = assistantCaller("read");
    const read = (sessions: string[]) => call(reader, "read_pull_requests", { sessions });
    const absent = { has_pr: false, conclusive: true };
    const hostileUrl = 'https://github.com/acme/atlas/pull/42"\nchecked now';
    const quotedUrl = JSON.stringify(hostileUrl.replace("\n", " "));
    const saveSnapshot = () =>
      state.db.exec(`UPDATE workspaces SET pr_number=42, pr_state='open',
      pr_url='https://github.com/acme/atlas/pull/42', pr_ci_status='passing',
      pr_checked_at=datetime('now', '-3 hours') WHERE id='w-lead'`);
    beforeEach(() => {
      state.stored.claude = "read";
      project = projectWithCheckout();
    });

    function addWorktree(name: string, slug = name) {
      insertWorkspace("w-" + name, slug);
      insertChat("s-" + name, "w-" + name);
      const root = join(project, ".deus", slug);
      mkdirSync(root);
      writeFileSync(join(root, ".git"), "gitdir: ../../.git/worktrees/" + name + "\n");
    }

    it("offers a read and refuses empty or oversized lists before a lookup", async () => {
      expect(
        theOperator()
          .tools()
          .find((tool) => tool.name === "read_pull_requests")?.readOnly
      ).toBe(true);
      const live = vi.spyOn(gh, "getPrStatus").mockResolvedValue(absent);
      for (const refs of [[], [" "], Array(21).fill("lead")]) {
        expect((await read(refs)).isError).toBe(true);
      }
      expect(live).not.toHaveBeenCalled();
    });

    it("resolves distinct references one at a time and checks each workspace only once", async () => {
      insertChat("s-other", "w-lead");
      const find = theOperator().find;
      let active = 0,
        peak = 0;
      const resolve = vi.spyOn(theOperator(), "find").mockImplementation(async (...args) => {
        peak = Math.max(peak, ++active);
        const entry = await find(...args);
        active--;
        return entry;
      });
      const live = vi.spyOn(gh, "getPrStatus").mockResolvedValue(absent);
      const result = await read(["lead:1", "lead:2", ...Array(18).fill("lead")]);
      expect(resolve).toHaveBeenCalledTimes(3);
      expect(peak).toBe(1);
      expect(result.text).toBe('"lead" in "demo-shop"\nno pull request · checked now');
      expect(live).toHaveBeenCalledExactlyOnceWith(join(project, ".deus", "lead"));
    });

    it("refuses the whole list before any lookup if one reference is unknown", async () => {
      const live = vi.spyOn(gh, "getPrStatus").mockResolvedValue(absent);
      const result = await read(["lead:1", "missing"]);
      expect(result.isError).toBe(true);
      expect(result.text).toContain("refused (not_found)");
      expect(live).not.toHaveBeenCalled();
    });

    it("keeps the first requested order and quotes each heading even when lookups finish out of order", async () => {
      addWorktree("two", 'two"words');
      const finished: string[] = [];
      vi.spyOn(gh, "getPrStatus").mockImplementation(async (path) => {
        if (path.endsWith("lead")) await setImmediate();
        finished.push(path);
        return absent;
      });
      const result = await read(["lead", "s-two", "lead:1"]);
      expect(result.text.split("\n\n").map((block) => block.split("\n")[0])).toEqual([
        '"lead" in "demo-shop"',
        '"two\\"words" in "demo-shop"',
      ]);
      expect(finished[0]).toContain('two"words');
    });

    it("distinguishes identically named workspaces and quotes the project too", async () => {
      insertWorkspace("w-cloud", "lead", { repo: "r-cloud" });
      insertChat("s-cloud", "w-cloud");
      state.db.prepare("UPDATE repositories SET name=? WHERE id='r-cloud'").run('my "docs"');
      vi.spyOn(gh, "getPrStatus").mockResolvedValue(absent);
      const { text } = await read(["s-cloud", "s-lead"]);
      expect(text.split("\n\n").map((block) => block.split("\n")[0])).toEqual([
        '"lead" in "my \\"docs\\""',
        '"lead" in "demo-shop"',
      ]);
    });

    function sixWorkspaces() {
      const refs = ["one", "two", "three", "four", "five", "six"];
      for (const name of refs) addWorktree(name);
      return refs;
    }

    it("shares at most three active lookups even across overlapping calls", async () => {
      const refs = sixWorkspaces();
      let active = 0,
        peak = 0;
      const live = vi.spyOn(gh, "getPrStatus").mockImplementation(async () => {
        peak = Math.max(peak, ++active);
        await setImmediate();
        active--;
        return absent;
      });
      await Promise.all([read(refs.slice(0, 4)), read(refs.slice(4))]);
      expect(live).toHaveBeenCalledTimes(6);
      expect(peak).toBe(3);
    });

    function shortCall() {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      // The operator reserves 5s before disconnect, then gives a read 1s of grace.
      return { ...reader, endsAt: Date.now() + 6_000 };
    }

    it("keeps finished blocks and gives both running and queued checks a reason at the deadline", async () => {
      const refs = sixWorkspaces();
      saveSnapshot();
      const slow = Promise.withResolvers<typeof absent>();
      const live = vi
        .spyOn(gh, "getPrStatus")
        .mockReturnValue(slow.promise)
        .mockResolvedValueOnce(absent);
      const caller = shortCall();
      const before = totalChanges();
      const start = Date.now();
      const answer = call(caller, "read_pull_requests", { sessions: [...refs, "lead"] }).then(
        (reply) => ({ ...reply, elapsed: Date.now() - start })
      );
      await vi.advanceTimersByTimeAsync(2_000);
      slow.resolve(absent);
      const { text, isError, elapsed } = await answer;
      expect(elapsed).toBe(1_000);
      expect(isError).toBe(false);
      const blocks = text.split("\n\n");
      expect(blocks).toHaveLength(7);
      expect(blocks[0]).toBe('"one" in "demo-shop"\nno pull request · checked now');
      for (const block of blocks.slice(1, 6)) {
        expect(block).toContain("this call ran out of time · could not check for a pull request");
      }
      expect(blocks[6]).toContain("this call ran out of time · not checked now · saved 3h ago");
      expect(blocks[6]).toContain('checks passing · "https://github.com/acme/atlas/pull/42"');
      expect(live).toHaveBeenCalledTimes(4);
      expect(totalChanges()).toBe(before);
    });

    it.each(["deadline", "disconnect"])(
      "after a %s starts no queued checks and holds all three slots until the lookups settle",
      async (end) => {
        const refs = sixWorkspaces();
        const slow = Promise.withResolvers<typeof absent>();
        const live = vi.spyOn(gh, "getPrStatus").mockReturnValue(slow.promise);
        const controller = new AbortController();
        const first = mcp(
          toolCall(1, "read_pull_requests", { sessions: refs }),
          shortCall(),
          controller.signal
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(live).toHaveBeenCalledTimes(3);
        if (end === "disconnect") controller.abort();
        await vi.advanceTimersByTimeAsync(2_000);
        const { result } = await first;

        const next = Promise.withResolvers<typeof absent>();
        live.mockReturnValue(next.promise);
        const second = read(["one", "two", "lead", "three"]);
        await vi.advanceTimersByTimeAsync(0);
        const whileBusy = live.mock.calls.length;
        slow.resolve(absent);
        await vi.advanceTimersByTimeAsync(0);
        const started = live.mock.calls.slice(3).map(([root]) => root.split("/").at(-1));
        next.resolve(absent);
        await second;
        expect(whileBusy).toBe(3);
        expect(started).toEqual(["one", "two", "lead"]);
        expect(live).toHaveBeenCalledTimes(7);
        expect(!!result.isError).toBe(end === "disconnect");
      }
    );

    it("starts no queued lookups after a saved-state read ends the call", async () => {
      const refs = ["lead", ...sixWorkspaces(), "extra", "cloud"];
      addWorktree("extra");
      insertWorkspace("w-cloud", "cloud", { repo: "r-cloud" });
      insertChat("s-cloud", "w-cloud");
      const slow = Promise.withResolvers<typeof absent>();
      const live = vi.spyOn(gh, "getPrStatus").mockReturnValue(slow.promise);
      vi.spyOn(db, "getWorkspaceRaw").mockImplementationOnce(() => {
        throw new Error("Cannot read the saved state");
      });
      const reply = await read(refs);
      const started = live.mock.calls.length;
      slow.resolve(absent);
      await setImmediate();
      expect(reply.isError).toBe(true);
      expect(started).toBe(3);
      expect(live).toHaveBeenCalledTimes(3);
    });

    it("keeps live results that beat the timer at the deadline without starting the next checks", async () => {
      const refs = sixWorkspaces();
      const slow = Promise.withResolvers<typeof absent>();
      const live = vi.spyOn(gh, "getPrStatus").mockReturnValue(slow.promise);
      const first = call(shortCall(), "read_pull_requests", { sessions: refs });
      await vi.advanceTimersByTimeAsync(0);
      vi.setSystemTime(Date.now() + 1_000);
      slow.resolve(absent);
      const { text } = await first;
      expect(live).toHaveBeenCalledTimes(3);
      expect(text.match(/no pull request · checked now/g)).toHaveLength(3);
      expect(text.match(/this call ran out of time/g)).toHaveLength(3);
    });

    it("skips all twenty listings when the call has already run out of time", async () => {
      const sessions = Array.from({ length: 20 }, (_, i) => {
        const name = "room" + i;
        insertWorkspace("w-" + name, name);
        insertChat("s-" + name, "w-" + name);
        return name;
      });
      const find = vi.spyOn(theOperator(), "find");
      const live = vi.spyOn(gh, "getPrStatus").mockResolvedValue(absent);
      const caller = { ...reader, endsAt: Date.now() + 5_000 };
      const result = await call(caller, "read_pull_requests", { sessions });
      expect(find).not.toHaveBeenCalled();
      expect(live).not.toHaveBeenCalled();
      expect(result.text).toBe(
        "20 session references were not read because this call ran out of time."
      );
    });

    it("keeps resolved workspaces and counts unread references once when a listing stalls", async () => {
      saveSnapshot();
      const resolve = theOperator().find;
      const find = vi
        .spyOn(theOperator(), "find")
        .mockImplementationOnce(resolve)
        .mockImplementationOnce(() => new Promise(() => {}));
      const live = vi.spyOn(gh, "getPrStatus").mockResolvedValue(absent);
      const reply = call(shortCall(), "read_pull_requests", {
        sessions: ["lead", "lead:1", "lead:1", "s-lead"],
      });
      await vi.advanceTimersByTimeAsync(2_000);
      const { text, isError } = await reply;
      expect(isError).toBe(false);
      expect(find).toHaveBeenCalledTimes(2);
      expect(live).not.toHaveBeenCalled();
      expect(text).toContain(
        '"lead" in "demo-shop"\nthis call ran out of time · not checked now · saved 3h ago'
      );
      expect(text.split("\n").at(-1)).toBe(
        "2 session references were not read because this call ran out of time."
      );
    });

    it("returns all three slots after a rejected lookup or a synchronous throw", async () => {
      const refs = sixWorkspaces();
      const next = Promise.withResolvers<typeof absent>();
      const live = vi
        .spyOn(gh, "getPrStatus")
        .mockRejectedValueOnce(new Error("offline"))
        .mockImplementationOnce(() => {
          throw new Error("failed to start");
        })
        .mockReturnValue(next.promise);
      const failed = await read(["one", "two"]);
      const retry = read(refs.slice(2));
      await setImmediate();
      const started = live.mock.calls.length;
      next.resolve(absent);
      await retry;
      expect(failed.text.match(/could not check/g)).toHaveLength(2);
      expect(started).toBe(5);
    });

    it.each([
      [{ error: "gh_not_installed" }, "GitHub CLI (gh) is not installed"],
      [{ error: "gh_not_authenticated" }, "GitHub CLI (gh) is not signed in"],
      [{ error: "timeout" }, "GitHub CLI timed out"],
      [{ no_remote: true }, "no Git remote"],
    ] as const)(
      "says why a check failed (%s), even alongside a saved state",
      async (failure, reason) => {
        vi.spyOn(gh, "getPrStatus").mockResolvedValue({ has_pr: false, ...failure });
        const { text } = await read(["lead"]);
        expect(text).toContain("could not check for a pull request");
        expect(text).toContain(reason);
        saveSnapshot();
        const saved = await read(["lead"]);
        expect(saved.text).toContain(reason);
        expect(saved.text).toContain("not checked now · saved 3h ago · pull request #42 open");
        expect(saved.text).toContain('checks passing · "https://github.com/acme/atlas/pull/42"');
      }
    );

    async function expectNoCheckout() {
      saveSnapshot();
      const live = vi.spyOn(gh, "getPrStatus").mockResolvedValue(absent);
      const before = totalChanges();
      const { text } = await read(["lead"]);
      expect(live).not.toHaveBeenCalled();
      expect(text).toContain(
        "no local checkout · not checked now · saved 3h ago · pull request #42 open"
      );
      expect(text).toContain(
        "not a draft · no review decision · no conflicts reported · checks passing"
      );
      expect(totalChanges()).toBe(before);
    }

    it("dates the saved state without a local root and leaves it alone", async () => {
      state.db.exec("UPDATE repositories SET root_path=NULL WHERE id='r-shop'");
      await expectNoCheckout();
    });

    it("uses the saved state when the workspace folder is missing", async () => {
      rmSync(join(project, ".deus", "lead"), { recursive: true });
      await expectNoCheckout();
    });

    it.each(["no .git entry", "an empty .git directory"])(
      "never looks up the enclosing project when the workspace has %s",
      async (entry) => {
        const root = join(project, ".deus", "lead");
        const git = join(root, ".git");
        rmSync(git);
        if (entry === "an empty .git directory") mkdirSync(git);
        const env = { PATH: process.env.PATH, HOME: project, GIT_CONFIG_NOSYSTEM: "1" };
        execFileSync("git", ["init", "-q", "--template=", project], { env });
        const prefix = execFileSync("git", ["rev-parse", "--show-prefix"], { cwd: root, env });
        expect(prefix.toString().trim()).toBe(".deus/lead/");
        await expectNoCheckout();
      }
    );

    it("checks for a lost checkout when a queued workspace gets its slot", async () => {
      const refs = sixWorkspaces();
      saveSnapshot();
      const first = Promise.withResolvers<typeof absent>();
      const rest = Promise.withResolvers<typeof absent>();
      const live = vi
        .spyOn(gh, "getPrStatus")
        .mockReturnValue(rest.promise)
        .mockReturnValueOnce(first.promise);
      const answer = read([...refs.slice(0, 3), "lead"]);
      await setImmediate();
      expect(live).toHaveBeenCalledTimes(3);

      const root = join(project, ".deus", "lead");
      rmSync(join(root, ".git"), { recursive: true });
      first.resolve(absent);
      await setImmediate();
      rest.resolve(absent);
      const { text } = await answer;
      expect(live).not.toHaveBeenCalledWith(root);
      expect(text.split("\n\n")[3]).toContain(
        '"lead" in "demo-shop"\nno local checkout · not checked now · saved 3h ago · pull request #42 open'
      );

      const next = Promise.withResolvers<typeof absent>();
      live.mockClear().mockReturnValue(next.promise);
      const retry = read(refs);
      await setImmediate();
      const started = live.mock.calls.length;
      next.resolve(absent);
      await retry;
      expect(started).toBe(3);
    });

    it("quotes the link from the picker before the first check without claiming a saved state", async () => {
      state.db
        .prepare("UPDATE workspaces SET pr_number=42, pr_url=? WHERE id='w-lead'")
        .run(hostileUrl);
      vi.spyOn(gh, "getPrStatus").mockResolvedValue({ has_pr: false, error: "timeout" });
      expect((await read(["lead"])).text).toBe(
        '"lead" in "demo-shop"\nGitHub CLI timed out · linked pull request #42 · not yet checked · ' +
          quotedUrl
      );
    });

    it("keeps an unavailable workspace distinct from a confirmed absence, even with a retained URL", async () => {
      saveSnapshot();
      addWorktree("new");
      state.db.exec(
        "UPDATE workspaces SET pr_url='old', pr_number=42, pr_checked_at=datetime('now') WHERE id='w-new'"
      );
      vi.spyOn(gh, "getPrStatus").mockImplementation(async (path) => {
        if (path.endsWith("new")) throw new Error("offline");
        return absent;
      });
      expect((await read(["new", "lead"])).text).toBe(
        '"new" in "demo-shop"\ncould not check for a pull request\n\n"lead" in "demo-shop"\nno pull request · checked now'
      );
    });

    it("reports the draft, review, conflicts and checks of an open pull request", async () => {
      vi.spyOn(gh, "getPrStatus").mockResolvedValue({
        has_pr: true,
        pr_state: "open",
        merge_status: "ready",
        is_draft: true,
        review_status: "changes_requested",
        ci_status: "failing",
      });
      expect((await read(["lead"])).text).toContain(
        "pull request open · draft · changes requested · no conflicts reported · checks failing"
      );
    });

    it.each(["closed", "merged"] as const)(
      "shows only the live %s state and link ahead of stale facts",
      async (prState) => {
        saveSnapshot();
        const before = totalChanges();
        vi.spyOn(gh, "getPrStatus").mockResolvedValue({
          has_pr: true,
          pr_number: 42,
          pr_state: prState,
          pr_url: hostileUrl,
          ci_status: prState === "closed" ? "unknown" : "passing",
          review_status: prState === "closed" ? "none" : "approved",
          has_conflicts: false,
        });
        const { text } = await read(["lead"]);
        expect(text).toBe(
          `"lead" in "demo-shop"\npull request #42 ${prState}\n${quotedUrl}\nchecked now`
        );
        expect(totalChanges()).toBe(before);
      }
    );

    it.each(["closed", "merged"] as const)(
      "shows only the saved %s state and link after a failed check",
      async (prState) => {
        saveSnapshot();
        state.db.prepare("UPDATE workspaces SET pr_state=? WHERE id='w-lead'").run(prState);
        vi.spyOn(gh, "getPrStatus").mockResolvedValue({ has_pr: false, error: "timeout" });
        expect((await read(["lead"])).text).toBe(
          `"lead" in "demo-shop"\nGitHub CLI timed out · not checked now · saved 3h ago · pull request #42 ${prState} · "https://github.com/acme/atlas/pull/42"`
        );
      }
    );
  });

  describe("rename", () => {
    const chatCaller = {
      ...LEAD,
      harness: "claude-code",
      turnId: "t",
      permissionMode: "bypass_permissions",
    } as const;
    beforeEach(() => {
      for (const { op, run } of [...sessionHandlers, ...workspaceHandlers]) {
        if (op.name === "updateSessionTitle" || op.name === "updateWorkspaceTitle")
          state.ops[op.name] = (input) => run(input, { caller: LOCAL_CALLER });
      }
    });
    const rename = (target: { workspace?: string; session?: string }, name: string) =>
      call(assistantCaller(), "rename", { ...target, name });

    const self = (
      name: string,
      extra = {},
      permissionMode: "plan" | "bypass_permissions" = "bypass_permissions"
    ) =>
      sessionTools("s-lead")
        .compose(deusTools("s-lead"))
        .call(
          "rename",
          { name, ...extra },
          { ...chatCaller, permissionMode },
          new AbortController().signal
        );

    it("names the calling chat and its unnamed workspace, then only the chat", async () => {
      insertChat("selected", "w-lead");
      expect((await self('  Review "A"  ')).content[0]).toMatchObject({
        text: 'Named this chat: "Review \\"A\\"". Its workspace is now named "Review \\"A\\"" too.',
      });
      expect((await self("Ready")).content[0]).toMatchObject({
        text: 'Renamed this chat: "Review \\"A\\"" → "Ready".',
      });
      expect(db.getSessionRaw(state.db, "s-lead")?.title).toBe("Ready");
      expect(db.getSessionRaw(state.db, "selected")?.title).toBeNull();
      expect(db.getWorkspaceRaw(state.db, "w-lead")?.title).toBe('Review "A"');
    });

    it.each(["sessionId", "workpace"])("refuses a misspelled rename target %s", async (key) => {
      expect(await self("X", { [key]: "other" })).toMatchObject({
        isError: true,
        content: [
          { text: expect.stringMatching(new RegExp(`refused \\(invalid_input\\).*"${key}"`)) },
        ],
      });
      expect(db.getSessionRaw(state.db, "s-lead")?.title).toBeNull();
      expect(db.getWorkspaceRaw(state.db, "w-lead")?.title).toBeNull();
    });

    it("names an empty workspace even when its chat already had a title", async () => {
      await rename({ session: "lead:1" }, "First");
      expect((await self("Review")).content[0]).toMatchObject({
        text: 'Renamed this chat: "First" → "Review". Its workspace is now named "Review" too.',
      });
    });

    it("refuses a name alone in Plan mode, both targets, and an archived caller", async () => {
      expect(await self("X", {}, "plan")).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining("refused (read_only)") }],
      });
      expect((await self("X", { session: "lead:1", workspace: "lead" })).isError).toBe(true);
      state.db.exec("UPDATE sessions SET is_hidden = 1 WHERE id = 's-lead'");
      expect((await self("X")).isError).toBe(true);
      expect(db.getSessionRaw(state.db, "s-lead")?.title).toBeNull();
      expect(db.getWorkspaceRaw(state.db, "w-lead")?.title).toBeNull();
    });

    it.each([
      LOCAL_CALLER,
      { kind: "local-device", deviceId: "phone" } as const,
      { kind: "relay-device", deviceId: "phone" } as const,
    ])("requires a target from the $kind caller", async (caller) => {
      expect(await call(caller, "rename", { name: "New" })).toMatchObject({
        isError: true,
        text: expect.stringMatching(/refused \(invalid_input\).*exactly one/),
      });
    });

    it("names another chat and workspace, then quotes their old and new names", async () => {
      insertChat("s-other", "w-lead");
      expect(await rename({ session: "lead:2" }, '  Review "A"  ')).toEqual({
        isError: false,
        text: 'Named "lead:2": "Review \\"A\\"".',
      });
      expect(await rename({ session: "lead:2" }, "Ready")).toEqual({
        isError: false,
        text: 'Renamed "lead:2": "Review \\"A\\"" → "Ready".',
      });
      expect(await rename({ workspace: "lead" }, "In review")).toEqual({
        isError: false,
        text: 'Named workspace "lead": "In review".',
      });
      expect(await rename({ workspace: "lead" }, "Merged")).toEqual({
        isError: false,
        text: 'Renamed workspace "lead": "In review" → "Merged".',
      });
      expect((await call(assistantCaller(), "list_sessions", {})).text).toContain('"Ready"');
      expect(
        state.db.prepare("SELECT title FROM workspaces WHERE slug = 'lead'").pluck().get()
      ).toBe("Merged");
    });

    it("lets a chat rename itself and its own workspace, and refuses both in plan mode", async () => {
      const source = sessionTools("s-lead").compose(deusTools("s-lead"));
      const signal = new AbortController().signal;
      for (const target of [{ session: "lead:1" }, { workspace: "lead" }]) {
        const invoke = (permissionMode: "plan" | "bypass_permissions") =>
          source.call(
            "rename",
            { ...target, name: "Self" },
            { ...chatCaller, permissionMode },
            signal
          );
        const refused = await invoke("plan");
        expect(refused).toMatchObject({
          isError: true,
          content: [{ text: expect.stringContaining("refused (read_only)") }],
        });
        const named = await invoke("bypass_permissions");
        const label = target.session ? '"lead:1"' : 'workspace "lead"';
        expect(named.content[0]).toMatchObject({ text: `Named ${label}: "Self".` });
      }
    });

    it("renames a workspace during setup and keeps that name when the first task arrives", async () => {
      const host = createDeusHost();
      const entry = await host.start!(chatCaller, startInput({ title: "Start title" }));
      expect(await rename({ session: "new1:1" }, "Too soon")).toEqual({
        isError: true,
        text: 'refused (busy): "new1:1" is being set up, so nothing was renamed.\n  -> wait_for_sessions(sessions: ["new1:1"])',
      });
      expect(await rename({ workspace: "new1" }, "Building")).toEqual({
        isError: false,
        text: 'Named workspace "new1": "Building".',
      });
      ready(entry);
      await vi.waitFor(() => expect(state.sent).toHaveLength(1));
      expect(
        state.db
          .prepare("SELECT title FROM workspaces WHERE id = ?")
          .pluck()
          .get(entry.workspace.id)
      ).toBe("Building");
      expect(
        state.db.prepare("SELECT title FROM sessions WHERE id = ?").pluck().get(entry.id)
      ).toBe("Start title");
    });

    it.each([{}, { session: "lead:1", workspace: "lead" }])(
      "requires exactly one reference (%j)",
      async (target) => {
        expect(await rename(target, "New")).toMatchObject({
          isError: true,
          text: expect.stringMatching(/refused \(invalid_input\).*exactly one/),
        });
      }
    );

    it("refuses a multiline name and a read-only assistant", async () => {
      expect(await rename({ session: "lead:1" }, "one\ntwo")).toMatchObject({
        isError: true,
        text: expect.stringContaining("refused (invalid_input)"),
      });
      expect(
        await call(assistantCaller("read"), "rename", { workspace: "lead", name: "New" })
      ).toMatchObject({
        isError: true,
        text: expect.stringContaining(READ_ONLY),
      });
      expect(
        state.db.prepare("SELECT title FROM workspaces WHERE id = 'w-lead'").pluck().get()
      ).toBeNull();
    });

    it.each([
      assistantCaller(),
      LOCAL_CALLER,
      { kind: "local-device", deviceId: "phone" } as const,
      { kind: "relay-device", deviceId: "phone" } as const,
    ])(
      "ends a held wait and skips the batch's rename when the $kind disconnects",
      async (caller) => {
        vi.useFakeTimers();
        onTestFinished(() => {
          vi.useRealTimers();
        });
        state.live.set("s-lead", "running");
        const connection = new AbortController();
        const batch = mcp(
          [
            toolCall(1, "wait_for_sessions", { sessions: ["lead:1"], wait: 60 }),
            toolCall(2, "rename", { session: "lead:1", name: "Too late" }),
          ],
          caller,
          connection.signal
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(state.listeners.size).toBe(1);
        connection.abort();
        await vi.advanceTimersByTimeAsync(0);
        expect(state.listeners.size).toBe(0);
        expect(await batch).toMatchObject([
          {
            id: 1,
            result: { content: [{ text: expect.stringContaining("caller gave up the wait") }] },
          },
          {
            id: 2,
            result: {
              isError: true,
              content: [{ text: expect.stringContaining("The call ended") }],
            },
          },
        ]);
        expect(
          state.db.prepare("SELECT title FROM sessions WHERE id = 's-lead'").pluck().get()
        ).toBeNull();
      }
    );

    it("keeps a batch read-only when the person grants more access between calls", async () => {
      state.stored.claude = "read";
      const batch = mcp(
        [
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sessions" } },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "rename", arguments: { session: "lead:1", name: "Too early" } },
          },
        ],
        assistantCaller("read")
      );
      // Closing the socket stops new frames. This batch is already running.
      state.stored.claude = "operate";
      expect(await batch).toMatchObject([
        { id: 1, result: { content: [{ text: expect.stringContaining('"lead"') }] } },
        {
          id: 2,
          result: { isError: true, content: [{ text: expect.stringContaining(READ_ONLY) }] },
        },
      ]);
      expect(
        state.db.prepare("SELECT title FROM sessions WHERE id = 's-lead'").pluck().get()
      ).toBeNull();
    });

    it("checks the assistant's current access again at the write", async () => {
      const assertMayWrite = access.assertMayWrite;
      vi.spyOn(access, "assertMayWrite").mockImplementationOnce((caller) => {
        state.stored.claude = "read";
        assertMayWrite(caller);
      });
      expect(await rename({ session: "lead:1" }, "Too late")).toMatchObject({
        isError: true,
        text: expect.stringContaining(READ_ONLY),
      });
      expect(
        state.db.prepare("SELECT title FROM sessions WHERE id = 's-lead'").pluck().get()
      ).toBeNull();
    });
  });

  it("sends a held first task when setup finishes after the assistant disconnects", async () => {
    const connection = new AbortController();
    const reply = await mcp(
      toolCall(1, "start_session", { project: "demo-shop", message: "build", wait: 0 }),
      assistantCaller(),
      connection.signal
    );
    expect(reply.result.content[0].text).toContain("setting up");
    connection.abort();
    expect(state.sent).toEqual([]);
    const entry = await theOperator().find(assistantWho(), "new1:1");
    ready(entry);
    expect(state.sent).toMatchObject([
      {
        input: { sessionId: entry.id, content: "build" },
        origin: { kind: "assistant", id: "assistant:claude" },
      },
    ]);
  });

  it("shows the home-relative folder when a workspace fails to start and keeps the stored error", async () => {
    const folder = join(homedir(), "Developer", "shop");
    const error = `The project folder is missing: ${folder}.`;
    const caller = assistantCaller();
    const starting = call(caller, "start_session", {
      project: "demo-shop",
      message: "go",
      wait: 5,
    });
    const row = state.db
      .prepare("SELECT error_message FROM workspaces WHERE slug = 'new1'")
      .pluck();
    await vi.waitFor(() => expect(row.get()).toBeNull());
    state.db
      .prepare("UPDATE workspaces SET state = 'error', error_message = ? WHERE slug = 'new1'")
      .run(error);
    changed();
    const start = await starting;
    const status = await call(caller, "wait_for_sessions", { sessions: ["new1:1"], wait: 1 });
    const refusal = await call(caller, "send_message", { session: "new1:1", message: "go" });
    expect(start.isError).toBe(false);
    expect(status.isError).toBe(false);
    expect(refusal.isError).toBe(true);
    for (const { text } of [start, status, refusal]) {
      expect(text).toContain(`The project folder is missing: ${join("~", "Developer", "shop")}.`);
      expect(text).not.toContain(homedir());
    }
    expect(row.get()).toBe(error);
  });

  it.each(["assistant", "chat"] as const)(
    "no assistant or chat tool removes a project (%s tool list)",
    async (caller) => {
      const tools: readonly { name: string }[] =
        caller === "chat"
          ? sessionTools("s-lead").compose(deusTools("s-lead")).tools
          : ((
              await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }, assistantCaller("operate"))
            ).result.tools ?? []);
      expect(tools.map((tool) => tool.name).filter((name) => /project|repo/i.test(name))).toEqual([
        "add_project",
      ]);
    }
  );

  it("keeps each chat's instructions and tool list on the same setting after a change", async () => {
    for (const id of ["before", "after", "later"]) insertChat(id, "w-lead");
    let preference: boolean | null = false;
    const tools = (id: string) =>
      sessionTools(id)
        .compose(deusTools(id))
        .tools.map((t) => t.name);
    const instructions = (id: string) =>
      buildTurnStartParams(id, "turn", "gemini", "Check the build", {
        cwd: "/workspace",
        agentMessages: hasAgentMessages(id),
      }).config.systemPromptAppend;
    setHost({ hasAgentMessages, request: vi.fn() });
    try {
      await vi.mocked(getSetting).withImplementation(
        (key) => key === "agent_messages" && preference,
        async () => {
          expect(tools("before")).not.toContain(TELL_USER);
          preference = null;
          const before = instructions("before");
          const after = instructions("after");
          expect(before).not.toContain(TELL_USER);
          expect(after).toContain(`${before}\n\n# Messages to the person\n`);
          expect(after).toContain(
            `\`${TELL_USER}\` tool of the \`${DEUS_TOOLS_SERVER}\` server (call it by the name your tool list gives it)`
          );
          preference = false;
          expect(tools("after")).toContain(TELL_USER);
          expect(instructions("after")).toContain(TELL_USER);
          expect(tools("later")).not.toContain(TELL_USER);
          expect(instructions("later")).not.toContain(TELL_USER);
        }
      );
      const outside = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }, assistantCaller());
      expect((outside.result.tools ?? []).map((t) => t.name)).not.toContain(TELL_USER);
    } finally {
      setHost(null);
    }
  });

  it("reads a completed send as the agent's words in a transcript and a settled outcome", async () => {
    const sessionId = "s-lead";
    const messageId = message(sessionId, "turn", "assistant", "Build finished.");
    const send: ToolPart = {
      id: "send",
      type: "tool",
      sessionId,
      messageId,
      toolCallId: "call",
      toolName: `${DEUS_TOOLS_SERVER}.${TELL_USER}`,
      mcp: { server: DEUS_TOOLS_SERVER, tool: TELL_USER },
      state: {
        status: "completed",
        input: { arguments: { message: "Tests passed." } },
        output: "Message sent.",
        time: { start: 1, end: 2 },
      },
    };
    state.db
      .prepare(
        "INSERT INTO parts (id, message_id, session_id, seq, type, data) VALUES (?, ?, ?, 1, 'tool', ?)"
      )
      .run(send.id, messageId, sessionId, JSON.stringify(send));
    endTurn(sessionId, "turn", "end_turn");

    const caller = assistantCaller();
    const read = await call(caller, "read_session", { session: "lead" });
    const waited = await call(caller, "wait_for_sessions", { sessions: ["lead"], wait: 0 });
    expect(read.text).toContain("[agent]");
    expect(waited.text).toContain("agent said:");
    for (const { text, isError } of [read, waited]) {
      expect(isError).toBe(false);
      expect(text).toMatch(/\| Build finished\.\n +\| \n +\| Tests passed\./);
      expect(text).not.toContain(TELL_USER);
    }
  });

  it("says when a diff cannot be read, including in a settled turn's outcome", async () => {
    const why = "Could not read the changes: git returned no merge base.";
    state.ops.diffFiles = () => {
      throw new ConflictError(why);
    };
    const host = createDeusHost();
    const [entry] = await host.list(LEAD as never, {});
    await expect(host.outcome!(LEAD as never, entry!)).resolves.toBe(why);
    for (const args of [{ session: "lead:1" }, { session: "lead:1", file: "script" }]) {
      expect(await call(LOCAL_CALLER, "read_changes", args)).toMatchObject({
        isError: true,
        text: expect.stringContaining(why),
      });
    }
  });

  it("answers a definite engine-down send once, with the reason", async () => {
    const realTurns = await vi.importActual<typeof turns>("../../../src/services/agent/turns");
    const send = vi.spyOn(turns, "sendMessage").mockImplementation(realTurns.sendMessage);
    const result = await call(LOCAL_CALLER, "send_message", {
      session: "lead:1",
      message: "go",
      wait: 1,
    });
    expect(result).toMatchObject({
      isError: true,
      text: expect.stringContaining("Nothing was sent or started. Restart Deus"),
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not tell the caller the engine stopped for a different service's 503", async () => {
    state.sendRefusal = new AppError(503, "Deus Cloud is not configured.");
    const { text } = await call(LOCAL_CALLER, "send_message", {
      session: "lead:1",
      message: "go",
      wait: 1,
    });
    expect(text).toContain("not confirmed");
    expect(text).not.toContain("Restart Deus");
  });

  it("lists catalog models and uses the catalog default for starts and sends when the engine is down", async () => {
    state.ops.agentAuth = () => ({ auth: [], clis: [], logins: [], error: "Engine disconnected" });
    state.ops.agentModels = () => {
      throw new AgentServerDisconnectedError();
    };
    const { text, isError } = await call(LOCAL_CALLER, "list_models", {});
    expect(isError).toBe(false);
    expect(text).toContain("the agents' states could not be read.");
    for (const {
      harness,
      models: [first],
    } of CATALOG_MODEL_LISTS) {
      if (!first) continue;
      expect(text).toContain(harness);
      expect(text).toContain(first.id);
    }
    const operator = createOperator(createDeusHost());
    const who = assistantWho();
    expect(
      await operator.call(
        "start_session",
        { project: "demo-shop", workspace: "lead", message: "go", wait: 0 },
        who
      )
    ).toContain('started "lead:');
    await operator.call("send_message", { session: "lead:1", message: "continue", wait: 0 }, who);
    const model = defaultModelId(CATALOG_MODEL_LISTS, "claude-code");
    expect(state.sent.map((s) => s.input.model)).toEqual([model, model]);
  });

  it.each([
    { model: "opus" },
    { thinking: "high" },
    { agent: "Gemini" },
    { agent: "Gemini", model: "gemini-4-neon" },
  ])(
    "refuses a start when the list read fails and the catalog cannot choose for it: %o",
    async (choice) => {
      state.ops.agentModels = () => {
        throw new Error("Model-list request timed out");
      };
      const before = state.db.prepare("SELECT id FROM sessions").all();
      await expect(
        createOperator(createDeusHost()).call(
          "start_session",
          { project: "demo-shop", workspace: "lead", message: "go", ...choice },
          assistantWho()
        )
      ).rejects.toMatchObject({
        code: "unsupported",
        message:
          "refused (unsupported): start_session: the model list could not be read right now. Nothing was started.",
      });
      expect(state.db.prepare("SELECT id FROM sessions").all()).toEqual(before);
      expect(state.sent).toHaveLength(0);
    }
  );

  it.each<{ workspace?: string }>([{ workspace: "lead" }, {}])(
    "makes nothing for a start whose caller is gone before the commit: %o",
    async (where) => {
      const connection = new AbortController();
      // The host reads the model list after the package's last look and before its commit.
      state.ops.agentModels = () => {
        connection.abort();
        return { lists: CATALOG_MODEL_LISTS };
      };
      const rows = () =>
        ["sessions", "workspaces"].map(
          (table) => state.db.prepare(`SELECT id FROM ${table}`).all().length
        );
      const before = rows();
      await expect(
        createOperator(createDeusHost()).call(
          "start_session",
          { project: "demo-shop", message: "go", model: "opus", wait: 0, ...where },
          assistantWho(connection.signal)
        )
      ).rejects.toMatchObject({ code: "unsupported" });
      expect(connection.signal.aborted).toBe(true);
      expect(rows()).toEqual(before);
      expect(state.sent).toHaveLength(0);
    }
  );

  it("surfaces the engine-down Restart Deus refusal on explicit-model start_session when the engine is disconnected", async () => {
    state.ops.agentModels = () => {
      throw new AgentServerDisconnectedError();
    };
    const before = state.db.prepare("SELECT id FROM sessions").all();
    await expect(
      createOperator(createDeusHost()).call(
        "start_session",
        {
          project: "demo-shop",
          workspace: "lead",
          model: "opus",
          message: "go",
        },
        assistantWho()
      )
    ).rejects.toMatchObject({
      code: "unsupported",
      message:
        "refused (unsupported): The agent engine is not running on this computer. Nothing was sent or started. Restart Deus before sending the task again.",
    });
    expect(state.db.prepare("SELECT id FROM sessions").all()).toEqual(before);
    expect(state.sent).toHaveLength(0);
  });

  it("does not silently mask a connected engine's model-list failure as catalog-only in list_models", async () => {
    state.ops.agentAuth = () => ({
      clis: [{ harness: "claude-code", state: "ready" }],
      auth: [{ harness: "claude-code", state: "signed_in", methods: [] }],
      logins: [],
    });
    state.ops.agentModels = () => {
      throw new Error("Model-list request timed out");
    };
    const { text, isError } = await call(LOCAL_CALLER, "list_models", {});
    expect(isError).toBe(false);
    expect(text).toContain("claude-code  ready");
    expect(text).toContain("models could not be read");
  });

  it.each([{}, { model: "gemini-4-neon" }])(
    "explains an empty agent list before judging the requested model: %o",
    async (choice) => {
      state.ops.agentModels = () => ({
        lists: [{ harness: "gemini", source: "catalog", models: [], error: "Sign-in required." }],
      });
      const before = state.db.prepare("SELECT id FROM sessions").all();
      await expect(
        createOperator(createDeusHost()).call(
          "start_session",
          { project: "demo-shop", workspace: "lead", agent: "Gemini", message: "go", ...choice },
          assistantWho()
        )
      ).rejects.toMatchObject({
        code: "unsupported",
        message: expect.stringMatching(
          /Sign-in required.*Settings → AI Providers.*Nothing was started/
        ),
      });
      expect(state.db.prepare("SELECT id FROM sessions").all()).toEqual(before);
      expect(state.sent).toHaveLength(0);
    }
  );

  it.each([
    [WIRE_ERROR_CODES.harnessNotAvailable, "private runtime details"],
    [WIRE_ERROR_CODES.internalError, "request timed out: turn/start"],
  ] as const)(
    "reports wire error %s once and leaves the send unconfirmed",
    async (code, details) => {
      const report = vi.mocked(captureException).mockClear();
      state.sendRefusal = new WireRequestError(code, details);
      const { text } = await call(LOCAL_CALLER, "send_message", {
        session: "lead:1",
        message: "go",
        wait: 1,
      });
      expect(text).toContain("not confirmed");
      expect(report).toHaveBeenCalledExactlyOnceWith(state.sendRefusal, {
        tags: { operatorTool: "send_message" },
      });
    }
  );

  it("an outside caller is told which computer it reaches: in the instructions and in whoami", async () => {
    const where =
      'These are the coding agents on the computer "Proof Mac" itself: its own workspaces and their chats. Cloud workspaces are not listed here.';
    const init = await mcp(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      assistantCaller("read")
    );
    expect(init.result.instructions).toBe(
      `${where} Start with list_sessions to see them; what you may do here is decided by the person on this computer.`
    );
    state.stored.claude = "read";
    const who = await call(assistantCaller("read"), "whoami", {});
    expect(who.text.split("\n").slice(1)).toEqual([
      `note: access: read. ${where} This computer: 0 local chats working, CPU none (0.50 load per core, 70% idle), memory none (macOS pressure level 1), disk severe (0.0 of 500.0 GiB free).`,
    ]);
  });

  it("counts only working local chats, as list_sessions does", async () => {
    insertWorkspace("remote", "remote");
    state.db.exec("UPDATE workspaces SET kind = 'cloud' WHERE id = 'remote'");
    insertChat("cloud", "remote");
    insertChat("waiting", "w-lead");
    for (const id of ["cloud", "waiting", "s-lead"]) state.live.set(id, "turn");
    state.pending.push({
      sessionId: "waiting",
      requestId: "plan",
      method: "exitPlanMode",
      params: {},
    });
    const read = async () => (await call(LOCAL_CALLER, "whoami", {})).text;
    expect(await read()).toContain("1 local chat working");
    state.pending = [];
    expect(await read()).toContain("2 local chats working");
  });

  it("changes no SQLite row for any read-only tool called by a read-only assistant", async () => {
    projectWithCheckout();
    state.stored.claude = "read";
    vi.spyOn(gh, "getPrStatus").mockResolvedValue({ has_pr: false, conclusive: true });
    state.ops.agentAuth = () => ({ auth: [], clis: [], logins: [] });
    insertWorkspace("w-old", "old", { state: "error" });
    const reader = assistantCaller("read");
    const args: Record<string, Record<string, unknown>> = {
      whoami: {},
      list_sessions: {},
      read_session: { session: "lead:1" },
      wait_for_sessions: { wait: 0 },
      list_models: {},
      read_queue: { session: "lead:1" },
      read_changes: { session: "lead:1" },
      read_pull_requests: { sessions: ["lead:1"] },
    };
    for (const { name, readOnly } of theOperator().tools()) {
      if (!readOnly) continue;
      if (!Object.hasOwn(args, name))
        throw new Error(`Missing arguments for read-only tool ${name}`);
      const before = totalChanges();
      const result = await call(reader, name, args[name]);
      expect(totalChanges(), name).toBe(before);
      expect(result.isError, `${name}: ${result.text}`).toBe(false);
    }
  });

  it("an assistant allowed to read reads, is refused a write, and may send feedback's write", async () => {
    state.stored.claude = "read";
    const reader = assistantCaller("read");
    expect((await call(reader, "list_sessions", {})).text).toContain('"lead"');
    const refused = await call(reader, "send_message", { session: "lead", message: "x", wait: 0 });
    expect(refused).toMatchObject({ isError: true });
    // The package's refusal, then this computer's sentence: "Nothing was done." once.
    expect(refused.text).toBe(
      `refused (access): You may not do this here. Nothing was done. ${READ_ONLY}`
    );
    expect(state.sent).toEqual([]);
  });

  it("gives whoami, worker selection and the new workspace the board and its choices", async () => {
    state.db.exec("UPDATE workspaces SET role = 'coordinator' WHERE id = 'w-lead'");
    const source = sessionTools("s-lead").compose({ name: "deus", tools: [], call: vi.fn() });
    const caller = {
      sessionId: "s-lead",
      harness: "claude-code",
      turnId: "post",
      permissionMode: "bypass_permissions",
    } as const;
    const signal = new AbortController().signal;
    const { id } = insertBoard(state.db, caller.sessionId, "Release");
    const model = defaultModelId(CATALOG_MODEL_LISTS, "codex-app-server")!;
    boards.updateBoardModels({
      boardId: id,
      coordinatorModel: "claude-code:fable",
      workerModels: ["codex-app-server:" + model],
    });
    boards.savePost(id, { body: "Check the release" }, { kind: "person", postId: caller.turnId });
    boards.recordDelivery(id, 1, caller.sessionId, null);
    const who = await source.call("whoami", {}, caller, signal);
    expect(JSON.stringify(who.content)).toContain("Release");
    expect(JSON.stringify(who.content)).toContain("disk severe");
    expect(JSON.stringify(who.content)).toContain(model);
    const start = { project: "demo-shop", message: "Check the release", wait: 0 };
    const refused = await source.call(
      "start_session",
      { ...start, agent: "Claude" },
      caller,
      signal
    );
    const onlyChoice = `choose a worker from this board: {"agent":"codex-app-server","model":"${model}"}. Nothing was started.`;
    expect(refused).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining(onlyChoice) }],
    });
    expect(state.db.prepare("SELECT count(*) FROM workspaces").pluck().get()).toBe(1);
    // A chat in a workspace that already exists is a worker too.
    insertWorkspace("w-mobile", "mobile");
    insertChat("s-mobile", "w-mobile");
    const there = { ...start, workspace: "mobile" };
    expect(
      await source.call("start_session", { ...there, agent: "Claude" }, caller, signal)
    ).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(onlyChoice) }] });
    expect(state.sent).toEqual([]);
    expect((await source.call("start_session", there, caller, signal)).isError).toBeFalsy();
    expect(state.sent).toMatchObject([{ input: { agentHarness: "codex-app-server", model } }]);
    // The list can change while the start reads the models: the pair is checked again as the chat is made.
    const chats = () => state.db.prepare("SELECT count(*) FROM sessions").pluck().get();
    const [before, lists] = [chats(), state.ops.agentModels!];
    const saveWorkers = (workerModels: string[]) =>
      boards.updateBoardModels({
        boardId: id,
        coordinatorModel: "claude-code:fable",
        workerModels,
      });
    state.ops.agentModels = (input) => {
      saveWorkers(["claude-code:sonnet"]);
      return lists(input);
    };
    expect(
      await source.call(
        "start_session",
        { ...there, title: "After the list changed" },
        caller,
        signal
      )
    ).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('{"agent":"claude-code","model":"sonnet"}') }],
    });
    expect(chats()).toBe(before);
    state.ops.agentModels = lists;
    saveWorkers(["codex-app-server:" + model]);
    const result = await source.call("start_session", start, caller, signal);
    expect(result.isError).toBeFalsy();
    expect(Object.values(boards.channelPage(id)!.board.workspaces)).toEqual([
      { name: "new1", archived: false },
    ]);
    expect(state.db.prepare("SELECT model FROM board_workers").pluck().all()).toEqual([
      "codex-app-server:" + model,
    ]);
  });

  it("a worker whose start failed runs its chosen model when it is next sent work", async () => {
    state.db.exec("UPDATE workspaces SET role = 'coordinator' WHERE id = 'w-lead'");
    const { id: boardId } = insertBoard(state.db, "s-lead", "Release");
    const usual = defaultModelId(CATALOG_MODEL_LISTS, "codex-app-server")!;
    const chosen = pickerModels(CATALOG_MODEL_LISTS, "codex-app-server").find(
      ({ id }) => id !== usual
    )!.id;
    boards.updateBoardModels({
      boardId,
      coordinatorModel: "claude-code:fable",
      workerModels: ["codex-app-server:" + chosen],
    });
    // Its first turn pins the board tools.
    sessionTools("s-lead");
    const host = createDeusHost();
    const caller = {
      ...LEAD,
      harness: "claude-code",
      turnId: "post",
      permissionMode: "bypass_permissions",
    } as const;
    const { id, workspace } = await host.start!(caller, {
      project: { id: "r-shop", name: "demo-shop" },
      message: "Task",
      turnId: "task",
      origin: LEAD,
    });
    await runWorkspaceAttempt(workspace.id, async (signal) => {
      failStart(workspace.id, "worktree", { message: "No space", detail: null }, signal);
    });
    claimLocalRetry(workspace.id);
    await runWorkspaceAttempt(workspace.id, async (signal) => {
      finishLocalStart(workspace.id, signal);
    });
    changed();
    expect(state.sent).toEqual([]);
    const send = (turnId: string) =>
      host.send(caller, id, { message: "Task", turnId, origin: LEAD });
    await send("again");
    expect(state.sent).toMatchObject([{ input: { model: chosen } }]);
    // The assignment stands in only until the chat has a model of its own.
    state.live.clear();
    state.db
      .prepare(
        "INSERT INTO turns (session_id, turn_id, ended_at, execution) VALUES (?, 'own', 1, ?)"
      )
      .run(id, JSON.stringify({ harness: "codex-app-server", model: usual }));
    await send("later");
    expect(state.sent[1]).toMatchObject({ input: { model: usual } });
  });

  it("tells a coordinator with no board to report in its chat", async () => {
    state.db.exec("UPDATE workspaces SET role = 'coordinator' WHERE id = 'w-lead'");
    const source = sessionTools("s-lead").compose({ name: "deus", tools: [], call: vi.fn() });
    const caller = {
      sessionId: "s-lead",
      harness: "claude-code",
      turnId: "typed",
      permissionMode: "bypass_permissions",
    } as const;
    const who = async () =>
      JSON.stringify(
        (await source.call("whoami", {}, caller, new AbortController().signal)).content
      );
    expect(await who()).toContain("has no board, so report in this chat");
    insertBoard(state.db, "s-lead", "Release");
    expect(await who()).toContain("You coordinate board");
  });

  it("leaves naming to a coordinator chat when it gets the board tools", () => {
    expect(sessionTools("s-lead").namesItself).toBe(false);
    state.db.exec("UPDATE workspaces SET role = 'coordinator' WHERE id = 'w-lead'");
    insertChat("s-board", "w-lead");
    expect(sessionTools("s-board").namesItself).toBe(true);
  });

  it("a coordinator in Plan can read its board and the package refuses every board write", async () => {
    const base = { name: "deus", tools: [], call: vi.fn() };
    const ordinary = new Set(
      sessionTools("s-lead")
        .compose(base)
        .tools.map((tool) => tool.name)
    );
    state.db.exec("UPDATE workspaces SET role = 'coordinator' WHERE id = 'w-lead'");
    insertChat("s-board", "w-lead");
    const source = sessionTools("s-board").compose(base);
    const boards = source.tools.filter((tool) => !ordinary.has(tool.name));
    const caller = {
      sessionId: "s-board",
      harness: "claude-code",
      turnId: "t",
      permissionMode: "plan",
    } as const;
    const signal = new AbortController().signal;
    insertBoard(state.db, "s-board", "Release desk");
    const read = await source.call("read_board", {}, caller, signal);
    expect(read.isError).toBeFalsy();
    expect(JSON.stringify(read.content)).toContain("Release desk");
    expect(boards.filter((tool) => tool.annotations?.readOnly).map((tool) => tool.name)).toEqual([
      "read_board",
    ]);
    const writes = boards.filter((tool) => !tool.annotations?.readOnly);
    expect(writes.map((tool) => tool.name).sort()).toEqual(["post_to_board", "react_to_board"]);
    for (const tool of writes) {
      expect(await source.call(tool.name, {}, caller, signal)).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining("refused (read_only)") }],
      });
    }
  });

  it.each(["list_sessions", "post_to_board"])("refuses a base tool colliding with %s", (name) => {
    state.db.exec("UPDATE workspaces SET role='coordinator' WHERE id='w-lead'");
    insertChat("new-coordinator", "w-lead");
    const assembly = sessionTools("new-coordinator");
    expect(() =>
      assembly.compose({
        name: "base",
        tools: [{ name, description: "base tool", inputSchema: { type: "object" } }],
        call: vi.fn(),
      })
    ).toThrow(`Duplicate chat tool: ${name}`);
  });

  it("a chat's tools are the operator's beside the Deus tools, each run by its own", async () => {
    const own = {
      name: "deus",
      tools: [{ name: "getDiff", description: "d", inputSchema: { type: "object" } }],
      call: vi.fn(async () => ({ content: [{ type: "text" as const, text: "own" }] })),
    };
    const source = sessionTools("s-lead").compose(own);
    expect(source.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["getDiff", "send_message", "archive"])
    );
    const caller = {
      sessionId: "s-lead",
      harness: "claude-code",
      turnId: "t",
      permissionMode: "plan",
    } as const;
    const signal = new AbortController().signal;
    await source.call("getDiff", {}, caller as never, signal);
    expect(own.call).toHaveBeenCalled();
    // Plan mode reads only: the operator's writes are refused, the Deus tools run as before.
    const refused = await source.call(
      "send_message",
      { session: "lead", message: "x" },
      caller as never,
      signal
    );
    expect(refused).toMatchObject({ isError: true });
    // Self: a chat cannot send to itself.
    const self = await source.call(
      "send_message",
      { session: "lead", message: "x" },
      { ...caller, permissionMode: "bypass_permissions" } as never,
      signal
    );
    expect(self.content[0]).toMatchObject({ text: expect.stringContaining("refused (self)") });
  });
});

const assistantWho = (signal?: AbortSignal) =>
  ({
    kind: "external",
    id: "assistant:claude",
    speaksAs: "assistant",
    name: "Claude",
    auth: assistantCaller(),
    signal,
  }) as never;
const startInput = (extra: Record<string, unknown> = {}) =>
  ({
    turnId: "first-x",
    project: { id: "r-shop", name: "demo-shop" },
    message: "go",
    origin: LEAD,
    ...extra,
  }) as never;
const workspaceCount = () =>
  (state.db.prepare("SELECT COUNT(*) AS n FROM workspaces").get() as { n: number }).n;

describe("each commit re-reads what it depends on, with no await before its write (H2 to H5)", () => {
  it("H2: access withdrawn while a new workspace's name is chosen: nothing is inserted", async () => {
    const host = createDeusHost();
    const before = workspaceCount();
    let named = false;
    state.naming = async () => {
      named = true;
      state.stored.claude = "read";
    };
    await expect(
      host.start!(
        assistantWho(),
        startInput({ origin: { kind: "assistant", id: "claude", name: "Claude" } })
      )
    ).rejects.toMatchObject({
      code: "access",
      // Refused at the commit, in the same words as the package's own refusal.
      message: `refused (access): You may not do this here. Nothing was done. ${READ_ONLY}`,
    });
    expect(named).toBe(true);
    expect(workspaceCount()).toBe(before);
  });

  it("H2: access withdrawn during setup: the held task writes no title and is not sent; the chat says why", async () => {
    const host = createDeusHost();
    const entry = await host.start!(
      assistantWho(),
      startInput({
        title: "Secret plan",
        origin: { kind: "assistant", id: "claude", name: "Claude" },
      })
    );
    state.stored.claude = "read";
    ready(entry);
    await vi.waitFor(() => {
      const row = state.db
        .prepare("SELECT title, status, error_message FROM sessions WHERE id = ?")
        .get(entry.id) as { title: string | null; status: string; error_message: string };
      expect(row.title).toBeNull();
      expect(row.status).toBe("error");
      expect(row.error_message).toMatch(/^Its first task could not be delivered\./);
    });
    expect(state.sent).toEqual([]);
    await vi.waitFor(async () => {
      const listed = (await host.list(LOCAL_CALLER as never, {})).find((e) => e.id === entry.id);
      expect(listed).toMatchObject({
        status: "error",
        error: expect.stringContaining("could not be delivered"),
      });
    });
  });

  it("H3: a starter archived while the name is chosen starts nothing", async () => {
    const host = createDeusHost();
    const before = workspaceCount();
    state.naming = async () => {
      state.db.prepare("UPDATE workspaces SET state = 'archived' WHERE id = 'w-lead'").run();
    };
    await expect(host.start!(LEAD as never, startInput())).rejects.toMatchObject({
      refusal: { code: "archived" },
    });
    expect(workspaceCount()).toBe(before);
  });

  it("H3: four agents' starts racing past the name lookup make three setups", async () => {
    const host = createDeusHost();
    for (const id of ["a", "b", "c", "d"]) {
      insertWorkspace(`w-${id}`, `home-${id}`);
      insertChat(`s-${id}`, `w-${id}`);
    }
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    state.naming = () => gate;
    const starts = ["a", "b", "c", "d"].map((id) =>
      host.start!(
        { kind: "session", sessionId: `s-${id}` } as never,
        startInput({ origin: { kind: "session", sessionId: `s-${id}` } })
      ).then(
        () => "made",
        (e: { refusal?: { code: string } }) => e.refusal?.code
      )
    );
    open();
    expect((await Promise.all(starts)).sort()).toEqual([
      "limit_setting_up",
      "made",
      "made",
      "made",
    ]);
  });

  it.each(["assistant", "chat"])(
    "records the %s that archived a workspace through the host",
    async (kind) => {
      state.stored.claude = "operate";
      const by =
        kind === "chat" ? LEAD : { kind: "assistant", id: "assistant:claude", name: "Claude" };
      insertWorkspace("w-close", "close", { startedBy: by });
      insertChat("s-close", "w-close", by);
      await createDeusHost().archive!(kind === "chat" ? (LEAD as never) : assistantWho(), {
        kind: "workspace",
        id: "w-close",
      });
      const archived = state.db
        .prepare("SELECT state,archived_by,archived_at FROM workspaces WHERE id='w-close'")
        .get();
      expect(archived).toEqual({
        state: "archived",
        archived_by: JSON.stringify(kind === "chat" ? { ...by, name: "lead:1" } : by),
        archived_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2} /),
      });
    }
  );

  it("an assistant archives a failed workspace that still has an unselected chat", async () => {
    insertWorkspace("w-close", "close", { state: "error" });
    insertChat("s-close", "w-close", undefined, false);
    state.ops.deleteWorkspace = ({ workspaceId }) => deleteFailedWorkspace(String(workspaceId));

    await createDeusHost().archive!(assistantWho(), { kind: "workspace", id: "w-close" });
    expect(state.db.prepare("SELECT state FROM workspaces WHERE id='w-close'").pluck().get()).toBe(
      "archived"
    );
  });

  it("publishes one archive when two assistant requests reach the same workspace", async () => {
    state.stored.claude = "operate";
    const caller = assistantWho();
    insertWorkspace("w-close", "close", { startedBy: caller });
    insertChat("s-close", "w-close", caller);
    const host = createDeusHost();
    const changed = vi.fn();
    state.listeners.add(changed);
    const target = { kind: "workspace", id: "w-close" } as const;
    await Promise.all([host.archive!(caller, target), host.archive!(caller, target)]);
    expect(
      changed.mock.calls.filter(([resources]) => resources.includes("workspaces"))
    ).toHaveLength(1);
    expect(state.db.prepare("SELECT state FROM workspaces WHERE id='w-close'").get()).toEqual({
      state: "archived",
    });
  });

  it("H4: a child started after the archive was asked, before its queued update, stops it", async () => {
    const host = createDeusHost();
    insertWorkspace("w-p", "parent", { startedBy: LEAD });
    insertChat("s-p", "w-p", LEAD);
    const archiving = host.archive!(LEAD as never, { kind: "workspace", id: "w-p" });
    // In the same tick, before the queue runs: a child of the parent appears.
    insertWorkspace("w-c", "child", { startedBy: { kind: "session", sessionId: "s-p" } });
    insertChat("s-c", "w-c", { kind: "session", sessionId: "s-p" });
    await expect(archiving).rejects.toMatchObject({
      refusal: { code: "has_children", sessions: ["s-c"] },
    });
    const w = state.db.prepare("SELECT state FROM workspaces WHERE id = 'w-p'").get() as {
      state: string;
    };
    expect(w.state).toBe("ready");
  });

  it("H4: a workspace whose chat started another chat in it is refused, as the package's preflight does", async () => {
    const host = createDeusHost();
    insertChat("s-second", "w-lead", { kind: "session", sessionId: "s-lead" });
    await expect(
      host.archive!(LOCAL_CALLER as never, { kind: "workspace", id: "w-lead" })
    ).rejects.toMatchObject({ refusal: { code: "has_children", sessions: ["s-second"] } });
  });

  it("H5: a workspace archived while a send reads its settings gets nothing; a stop and an answer there are refused", async () => {
    const host = createDeusHost();
    // This chat has no recorded turn, so its send reads the default thinking level.
    vi.mocked(getSetting).mockImplementationOnce(() => {
      state.db.prepare("UPDATE workspaces SET state = 'archived' WHERE id = 'w-lead'").run();
    });
    await expect(
      host.send(LEAD as never, "s-lead", { turnId: "t1", message: "hi", origin: LEAD })
    ).rejects.toMatchObject({ refusal: { code: "archived" } });
    expect(state.sent).toEqual([]);
    state.live.set("s-lead", "t0");
    await expect(host.cancel!(LOCAL_CALLER as never, "s-lead", "t0")).rejects.toMatchObject({
      refusal: { code: "archived" },
    });
    expect(state.stopped).toEqual([]);
    state.pending = [
      {
        requestId: "q1",
        sessionId: "s-lead",
        method: "askUserQuestion",
        params: { questions: [{ question: "Which?", options: ["a"] }] },
      },
    ];
    await expect(
      host.respond!(LOCAL_CALLER as never, "s-lead", {
        kind: "question",
        requestId: "q1",
        outcome: { action: "accept", content: { "0": "a" } },
      } as never)
    ).rejects.toMatchObject({ refusal: { code: "archived" } });
    expect(state.answered).toEqual([]);
  });
});

describe("the first task's hand-off, numbers, and what a view shows (H7, H8, H12, H15, H17)", () => {
  it("dates equally old prompts by their last turn end when the chats are idle", async () => {
    const host = createDeusHost();
    const promptTime = new Date(Date.now() - 12 * 60_000).toISOString();
    const insert = state.db.prepare(
      "INSERT INTO sessions (id, workspace_id, chat, updated_at, last_user_message_at) VALUES (?, 'w-lead', ?, ?, ?)"
    );
    insert.run("silent", 2, promptTime, promptTime);
    insert.run("busy", 3, promptTime, promptTime);
    endTurn("busy", "answer", "end_turn");
    const entries = await host.list(LEAD as never, {});
    const ageOf = (id: string) => entries.find((e) => e.id === id)!.lastActivityAt!;
    expect(ageOf("silent")).toBe(Date.parse(promptTime));
    expect(ageOf("busy")).toBeGreaterThan(ageOf("silent"));
  });

  it("H7: a stop while the first task is handed to the engine stops it by its minted id", async () => {
    const host = createDeusHost();
    const entry = await host.start!(LEAD as never, startInput({ turnId: "first-7" }));
    let admit!: () => void;
    state.sending = new Promise<void>((resolve) => (admit = resolve));
    ready(entry);
    // The operator saw an idle chat before the host checked its first task.
    vi.spyOn(host, "list").mockResolvedValueOnce([{ ...entry, status: "idle" }]);
    vi.spyOn(host, "view").mockResolvedValueOnce({ status: "idle", turns: [], waiting: [] });
    state.sendRefusal = new ChatBusyError(
      "The agent is starting another turn — wait for it to begin."
    );
    const follow = { session: entry.id, message: "follow up", wait: 0 };
    await expect(
      createOperator(host).call("send_message", follow, assistantWho())
    ).resolves.toContain("another turn started there first.");
    const stopping = host.cancel!(LEAD as never, entry.id);
    admit();
    expect(await stopping).toBe("stopped");
    expect(state.stopped).toEqual([{ sessionId: entry.id, by: { ...LEAD, name: "lead:1" } }]);
  });

  it("H8: chats keep the number they were made with, whatever their ids sort as; the newest visible is by number", async () => {
    const host = createDeusHost();
    insertChat("zz-second", "w-lead", LEAD);
    insertChat("aa-third", "w-lead", LEAD);
    const numbers = (await host.list(LOCAL_CALLER as never, {}))
      .filter((e) => e.workspace.name === "lead")
      .map((e) => [e.id, e.chat]);
    expect(numbers).toEqual([
      ["s-lead", 1],
      ["zz-second", 2],
      ["aa-third", 3],
    ]);
    await host.archive!(LEAD as never, { kind: "session", id: "aa-third" });
    const w = state.db
      .prepare("SELECT current_session_id FROM workspaces WHERE id = 'w-lead'")
      .get() as {
      current_session_id: string;
    };
    expect(w.current_session_id).toBe("zz-second");
  });

  it("H12: a workspace with neither a chat nor a first chat's id is omitted and listing changes no row", async () => {
    const host = createDeusHost();
    insertWorkspace("w-old", "old", { state: "error" });
    const before = totalChanges();
    const listed = await host.list(LOCAL_CALLER as never, {});
    expect(listed.map((entry) => entry.id)).toEqual(["s-lead"]);
    expect(totalChanges()).toBe(before);
  });

  it("H15: an agent the start names that does not run here makes no chat", async () => {
    const host = createDeusHost();
    const before = (state.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number })
      .n;
    await expect(
      host.start!(
        LEAD as never,
        startInput({ workspace: { id: "w-lead", name: "lead" }, harness: "acp" })
      )
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining('"acp" does not run here'),
    });
    expect(state.sent).toHaveLength(0);
    expect((state.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n).toBe(
      before
    );
  });

  it("an agent named as people say it starts on that agent; one that matches none lists the agents", async () => {
    const host = createDeusHost();
    const harnessOf = (id: string) =>
      (
        state.db.prepare("SELECT agent_harness FROM sessions WHERE id = ?").get(id) as {
          agent_harness: string;
        }
      ).agent_harness;
    for (const [said, harness] of [
      ["Claude", "claude-code"],
      ["claude code", "claude-code"],
      ["CODEX", "codex-app-server"],
      ["codex-app-server", "codex-app-server"],
    ]) {
      const entry = await host.start!(
        LEAD as never,
        startInput({ workspace: { id: "w-lead", name: "lead" }, harness: said })
      );
      expect(harnessOf(entry.id)).toBe(harness);
      expect(state.sent.at(-1)).toMatchObject({ input: { agentHarness: harness } });
    }
    await expect(
      host.start!(
        LEAD as never,
        startInput({ workspace: { id: "w-lead", name: "lead" }, harness: "gpt-pilot" })
      )
    ).rejects.toMatchObject({
      code: "invalid_input",
      message:
        'refused (invalid_input): start_session: agent: "gpt-pilot" does not run here; the agents are "claude-code" (Claude Code), "codex-app-server" (Codex), and "gemini" (Gemini). Nothing was started.',
    });
  });

  it("a thinking level the model does not offer here makes no chat; with no list of this computer's it is not judged", async () => {
    const host = createDeusHost();
    const count = () =>
      (state.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n;
    const before = count();
    // No list from this computer yet (the catalog's are provisional): passed on as today.
    await expect(
      host.start!(
        LEAD as never,
        startInput({ workspace: { id: "w-lead", name: "lead" }, thinkingLevel: "ludicrous" })
      )
    ).resolves.toMatchObject({ workspace: { name: "lead" } });
    expect(count()).toBe(before + 1);
    state.ops.agentModels = () => ({
      lists: [
        {
          harness: "claude-code",
          source: "live",
          models: [
            {
              id: "opus",
              harness: "claude-code",
              label: "Opus",
              thinking: { levels: ["low", "medium", "high"] },
            },
            { id: "haiku", harness: "claude-code", label: "Haiku", thinking: { levels: [] } },
          ],
        },
      ],
    });
    await expect(
      host.start!(
        LEAD as never,
        startInput({
          workspace: { id: "w-lead", name: "lead" },
          model: "opus",
          thinkingLevel: "ludicrous",
        })
      )
    ).rejects.toMatchObject({
      code: "invalid_input",
      message:
        'refused (invalid_input): start_session: thinking: "ludicrous" is not a level opus offers; its levels are "low", "medium", "high". Nothing was started.',
    });
    await expect(
      host.start!(
        LEAD as never,
        startInput({
          workspace: { id: "w-lead", name: "lead" },
          model: "haiku",
          thinkingLevel: "high",
        })
      )
    ).rejects.toMatchObject({
      message:
        'refused (invalid_input): start_session: thinking: "high" is not a level haiku offers; it has no thinking levels. Nothing was started.',
    });
    expect(count()).toBe(before + 1);
    // The default model's levels judge a level given without a model.
    await expect(
      host.start!(
        LEAD as never,
        startInput({ workspace: { id: "w-lead", name: "lead" }, thinkingLevel: "max" })
      )
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      host.start!(
        LEAD as never,
        startInput({
          workspace: { id: "w-lead", name: "lead" },
          model: "opus",
          thinkingLevel: "low",
        })
      )
    ).resolves.toMatchObject({ workspace: { name: "lead" } });
    expect(state.sent.at(-1)).toMatchObject({ input: { model: "opus", thinkingLevel: "low" } });
    // `off` is never judged: Claude takes it as no extended thinking on any model.
    for (const model of ["opus", "haiku"])
      await expect(
        host.start!(
          LEAD as never,
          startInput({ workspace: { id: "w-lead", name: "lead" }, model, thinkingLevel: "off" })
        )
      ).resolves.toMatchObject({ workspace: { name: "lead" } });
    expect(state.sent.at(-1)).toMatchObject({ input: { model: "haiku", thinkingLevel: "off" } });
  });

  it("Codex's off is judged like any level: refused where its model does not list it", async () => {
    const host = createDeusHost();
    state.ops.agentModels = () => ({
      lists: [
        {
          harness: "codex-app-server",
          source: "live",
          models: [
            {
              id: "gpt-5",
              harness: "codex-app-server",
              label: "GPT-5",
              thinking: { levels: ["low", "medium", "high"] },
            },
            {
              id: "gpt-5-mini",
              harness: "codex-app-server",
              label: "GPT-5 mini",
              thinking: { levels: ["off", "low", "medium", "high"] },
            },
          ],
        },
      ],
    });
    const start = (model: string) =>
      host.start!(
        LEAD as never,
        startInput({
          workspace: { id: "w-lead", name: "lead" },
          harness: "codex-app-server",
          model,
          thinkingLevel: "off",
        })
      );
    await expect(start("gpt-5")).rejects.toMatchObject({
      code: "invalid_input",
      message:
        'refused (invalid_input): start_session: thinking: "off" is not a level gpt-5 offers; its levels are "low", "medium", "high". Nothing was started.',
    });
    await expect(start("gpt-5-mini")).resolves.toMatchObject({ workspace: { name: "lead" } });
    expect(state.sent.at(-1)).toMatchObject({
      input: { model: "gpt-5-mini", thinkingLevel: "off" },
    });
  });

  it("accepts a window suffix for Claude and refuses an unlisted Gemini variant before making a chat", async () => {
    const operator = createOperator(createDeusHost());
    const start = (agent: string, model: string) =>
      operator.call(
        "start_session",
        {
          project: "demo-shop",
          workspace: "lead",
          message: "go",
          agent,
          model,
          wait: 0,
        },
        assistantWho()
      );
    await expect(start("Claude", "opus[1m]")).resolves.toContain('started "lead:');
    expect(state.sent.at(-1)?.input.model).toBe("opus[1m]");
    const before = state.db.prepare("SELECT id FROM sessions").all();
    state.ops.agentModels = () => ({
      lists: [
        {
          harness: "gemini",
          source: "live",
          models: [
            {
              id: "gemini-4-neon",
              harness: "gemini",
              label: "Gemini 4 Neon",
              thinking: { levels: ["low"] },
            },
          ],
        },
      ],
    });
    await expect(start("Gemini", "gemini-4-neon[1m]")).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining('"gemini-4-neon[1m]" is not one gemini offers here'),
    });
    expect(state.db.prepare("SELECT id FROM sessions").all()).toEqual(before);
    expect(state.sent).toHaveLength(1);
  });

  it("starts Gemini on the account's default and judges off against its live list", async () => {
    const host = createDeusHost();
    state.ops.agentModels = () => ({
      lists: [
        {
          harness: "gemini",
          source: "live",
          models: [
            {
              id: "gemini-4-neon",
              harness: "gemini",
              label: "Gemini 4 Neon",
              isDefault: true,
              thinking: { levels: ["low", "medium", "high", "xhigh"], default: "high" },
            },
          ],
        },
      ],
    });
    const input = { workspace: { id: "w-lead", name: "lead" }, harness: "gemini" };
    await expect(
      host.start!(LEAD as never, startInput({ ...input, thinkingLevel: "off" }))
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining('"off" is not a level gemini-4-neon offers'),
    });
    await host.start!(LEAD as never, startInput(input));
    expect(state.sent.at(-1)).toMatchObject({
      input: { agentHarness: "gemini", model: "gemini-4-neon" },
    });
  });

  it("a level is judged only by a list this computer's CLI gave: a catalog with models is not", async () => {
    const host = createDeusHost();
    const lists = (claude: "live" | "catalog") => ({
      lists: [
        {
          harness: "claude-code",
          source: claude,
          models: [
            { id: "opus", harness: "claude-code", label: "Opus", thinking: { levels: ["high"] } },
          ],
        },
        {
          harness: "codex-app-server",
          source: claude === "live" ? "catalog" : "live",
          models: [
            {
              id: "gpt-5",
              harness: "codex-app-server",
              label: "GPT-5",
              thinking: { levels: ["high"] },
            },
          ],
        },
      ],
    });
    const start = () =>
      host.start!(
        LEAD as never,
        startInput({
          workspace: { id: "w-lead", name: "lead" },
          model: "opus",
          thinkingLevel: "max",
        })
      );
    // Claude's CLI did not answer (its catalog, with models), Codex's did: not judged.
    state.ops.agentModels = () => lists("catalog");
    await expect(start()).resolves.toMatchObject({ workspace: { name: "lead" } });
    state.ops.agentModels = () => lists("live");
    await expect(start()).rejects.toMatchObject({
      message:
        'refused (invalid_input): start_session: thinking: "max" is not a level opus offers; its levels are "high". Nothing was started.',
    });
  });

  it("H15: a model the agent does not offer here makes no chat", async () => {
    const host = createDeusHost();
    state.ops.agentModels = () => ({
      lists: [
        {
          harness: "claude-code",
          models: [
            { id: "haiku", harness: "claude-code", label: "Haiku", thinking: { levels: [] } },
          ],
        },
      ],
    });
    const before = (state.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number })
      .n;
    await expect(
      host.start!(
        LEAD as never,
        startInput({ workspace: { id: "w-lead", name: "lead" }, model: "gpt-9" })
      )
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect((state.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n).toBe(
      before
    );
    await expect(
      host.start!(
        LEAD as never,
        startInput({ workspace: { id: "w-lead", name: "lead" }, model: "haiku" })
      )
    ).resolves.toMatchObject({ workspace: { name: "lead" } });
  });

  it("H14: a chat put away tells its own record, so a drawn chip stops being a link", async () => {
    const host = createDeusHost();
    insertChat("s-second", "w-lead", LEAD);
    const told: unknown[] = [];
    state.listeners.add((resources, ctx) => told.push([resources, ctx?.sessionIds]));
    await host.archive!(LEAD as never, { kind: "session", id: "s-second" });
    expect(told).toContainEqual([["session"], ["s-second"]]);
  });

  it("H15: a first task refused after the chat was made is that chat's error, not a refusal", async () => {
    const host = createDeusHost();
    state.sendRefusal = new AgentServerDisconnectedError();
    const entry = await host.start!(
      LEAD as never,
      startInput({ workspace: { id: "w-lead", name: "lead" }, turnId: "delivery" })
    );
    expect(entry).toMatchObject({
      status: "error",
      error: expect.stringContaining("Restart Deus"),
    });
    expect(await host.turn(LEAD as never, entry.id, "delivery")).toEqual({ state: "unknown" });
  });

  it("keeps an unknown send failure on the new session without ending an engine turn", async () => {
    const host = createDeusHost();
    state.sendRefusal = new Error("lost reply");
    const entry = await host.start!(
      LEAD as never,
      startInput({
        workspace: { id: "w-lead", name: "lead" },
        turnId: "unknown-delivery",
      })
    );
    expect(entry.error).toBe("Its first task could not be delivered.");
    expect((await host.view(LEAD as never, entry.id, {})).turns).toEqual([]);
  });

  it("H17: a read after the last message sees a later cancel; a turn with no messages is shown", async () => {
    const host = createDeusHost();
    message("s-lead", "t1", "user", "go");
    state.live.set("s-lead", "t1");
    const first = await host.view(LOCAL_CALLER as never, "s-lead", { last: 10 });
    state.live.delete("s-lead");
    endTurn("s-lead", "t1", "cancelled", { kind: "person" });
    endTurn("s-lead", "t-silent", "end_turn");

    const after = await host.view(LOCAL_CALLER as never, "s-lead", { after: first.cursor });
    expect(after.turns.map((t) => [t.turnId, t.outcome]).sort()).toEqual([
      ["t-silent", "done"],
      ["t1", "cancelled"],
    ]);
  });
});

describe("a read's cursor (H17, the review bot's incremental read)", () => {
  it("a read mid-stream, then after the turn ends: the final answer is there once, complete", async () => {
    const host = createDeusHost();
    message("s-lead", "t1", "user", "go");
    message("s-lead", "t1", "assistant", "Hal");
    state.live.set("s-lead", "t1");
    const mid = await host.view(LOCAL_CALLER as never, "s-lead", { last: 10 });
    // The streamed message's part grows in place, as persistChanges upserts it; then the turn ends.
    state.db
      .prepare(
        "UPDATE parts SET data = json_set(data, '$.text', 'Halfway and done.') WHERE type = 'text' AND json_extract(data, '$.text') = 'Hal'"
      )
      .run();
    state.live.delete("s-lead");
    endTurn("s-lead", "t1", "end_turn");
    const after = await host.view(LOCAL_CALLER as never, "s-lead", { after: mid.cursor });
    const said = after.turns.flatMap((t) => t.messages.filter((m) => m.role === "assistant"));
    expect(said).toHaveLength(1);
    expect(JSON.stringify(said[0]!.parts)).toContain("Halfway and done.");
    expect(after.turns[0]).toMatchObject({ turnId: "t1", outcome: "done" });
  });

  it("two turns ending in the same millisecond are both seen after a cursor", async () => {
    const host = createDeusHost();
    state.live.set("s-lead", "a");
    state.db
      .prepare("INSERT INTO turns (session_id, turn_id, started_at) VALUES ('s-lead', 'a', 1)")
      .run();
    state.db
      .prepare("INSERT INTO turns (session_id, turn_id, started_at) VALUES ('s-lead', 'b', 2)")
      .run();
    state.db
      .prepare("UPDATE turns SET ended_at = 500, outcome = ? WHERE turn_id = 'b'")
      .run(JSON.stringify({ stopReason: "end_turn" }));
    const first = await host.view(LOCAL_CALLER as never, "s-lead", { last: 10 });
    state.db
      .prepare("UPDATE turns SET ended_at = 500, outcome = ? WHERE turn_id = 'a'")
      .run(JSON.stringify({ stopReason: "end_turn" }));
    state.live.delete("s-lead");

    const after = await host.view(LOCAL_CALLER as never, "s-lead", { after: first.cursor });
    expect(after.turns.map((t) => [t.turnId, t.outcome])).toEqual([["a", "done"]]);
  });
});

describe("round 3 (B1, B4, B5)", () => {
  it("B1: a cursor of zero reads forward from the first message, past 500, with no gap", async () => {
    const host = createDeusHost();
    const empty = await host.view(LOCAL_CALLER as never, "s-lead", { last: 10 });
    expect(empty.cursor).toMatch(/^0\./);
    for (let i = 0; i < 501; i++) message("s-lead", "t1", i % 2 ? "assistant" : "user", `m${i}`);
    endTurn("s-lead", "t1", "end_turn");
    const text = (view: { turns: readonly { messages: readonly { parts: unknown }[] }[] }) =>
      view.turns.flatMap((t) => t.messages.map((m) => JSON.stringify(m.parts)));
    const first = await host.view(LOCAL_CALLER as never, "s-lead", { after: empty.cursor });
    const firstText = text(first);
    expect(firstText[0]).toContain('"m0"');
    expect(firstText).toHaveLength(500);
    const next = await host.view(LOCAL_CALLER as never, "s-lead", { after: first.cursor });
    expect(text(next)).toEqual([expect.stringContaining('"m500"')]);
  });

  it("B4: a first task whose setup took longer than 30 minutes is not sent, and its chat says why", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const host = createDeusHost();
      const entry = await host.start!(LEAD as never, startInput());
      vi.setSystemTime(Date.now() + 31 * 60_000);
      ready(entry);
      expect(state.sent).toEqual([]);
      const row = state.db
        .prepare("SELECT status, error_message FROM sessions WHERE id = ?")
        .get(entry.id) as { status: string; error_message: string };
      expect(row).toEqual({
        status: "error",
        error_message: "Its first task could not be delivered. Setup took longer than 30 minutes.",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("B5: after a refused first send, the last notification's read shows the error", async () => {
    const host = createDeusHost();
    const entry = await host.start!(LEAD as never, startInput());
    state.sendRefusal = new Error("engine unavailable");
    const seen: string[] = [];
    state.listeners.add((resources, ctx) => {
      if (!resources.includes("sessions") || !ctx?.sessionIds?.includes(entry.id)) return;
      void host
        .list(LOCAL_CALLER as never, {})
        .then((all) => seen.push(all.find((e) => e.id === entry.id)!.status));
    });
    ready(entry);
    await vi.waitFor(() => expect(seen.at(-1)).toBe("error"));
  });
});

describe("the acceptance pass (F5, F7, F8, F9, F10)", () => {
  const titles = (sessionId: string) =>
    state.db
      .prepare(
        "SELECT s.title AS chat, w.title AS workspace FROM sessions s JOIN workspaces w ON w.id = s.workspace_id WHERE s.id = ?"
      )
      .get(sessionId);

  it("F5: a title given at the start names the chat and its new workspace; a later title cannot replace it", async () => {
    const host = createDeusHost();
    const entry = await host.start!(LEAD as never, startInput({ title: "Child One" }));
    ready(entry);
    await vi.waitFor(() => expect(state.sent).toHaveLength(1));
    db.setInitialTitles(state.db, entry.id, "Session new1:1 reply", "message");
    expect(titles(entry.id)).toEqual({ chat: "Child One", workspace: "Child One" });
  });

  it("delivers the first task without naming either row when the title's first line is blank", async () => {
    const entry = await createDeusHost().start!(
      LEAD as never,
      startInput({ title: " \nSecond line" })
    );
    ready(entry);
    await vi.waitFor(() => expect(state.sent).toHaveLength(1));
    expect(titles(entry.id)).toEqual({ chat: null, workspace: null });
  });

  it("F5: a titled chat started in an existing untitled workspace does not rename the workspace", async () => {
    const host = createDeusHost();
    const entry = await host.start!(
      LEAD as never,
      startInput({ workspace: { id: "w-lead", name: "lead" }, title: "Second opinion" })
    );
    await vi.waitFor(() => expect(state.sent).toHaveLength(1));
    expect(titles(entry.id)).toEqual({ chat: "Second opinion", workspace: null });
  });

  it("F7, F8: a chat with a row borrows neither the workspace's title nor its time", async () => {
    const host = createDeusHost();
    insertChat("s-second", "w-lead", LEAD);
    state.db
      .prepare(
        "UPDATE workspaces SET title = 'OLD-B2', updated_at = datetime('now') WHERE id = 'w-lead'"
      )
      .run();
    state.db.prepare("UPDATE sessions SET title = 'OLD-B2' WHERE id = 's-second'").run();
    state.db
      .prepare(
        "UPDATE sessions SET last_user_message_at = '2020-01-01 00:00:00' WHERE id = 's-lead'"
      )
      .run();
    const first = (await host.list(LOCAL_CALLER as never, {})).find((e) => e.id === "s-lead")!;
    expect(first.title).toBeUndefined();
    expect(first.lastActivityAt).toBe(Date.parse("2020-01-01T00:00:00Z"));
  });

  it("F9: a read with a cursor does not point back at older messages", async () => {
    const host = createDeusHost();
    message("s-lead", "t1", "user", "one");
    message("s-lead", "t1", "assistant", "two");
    endTurn("s-lead", "t1", "end_turn");
    const first = await host.view(LOCAL_CALLER as never, "s-lead", { last: 1 });
    expect(first.older).toBe(true);
    message("s-lead", "t2", "user", "three");
    endTurn("s-lead", "t2", "end_turn");
    const next = await host.view(LOCAL_CALLER as never, "s-lead", { after: first.cursor });
    expect(next.turns.map((t) => t.turnId)).toEqual(["t2"]);
    expect(next.older).toBeUndefined();
  });

  it("F10: a caller in plan mode is refused start_session and send_message, which make nothing; list_sessions answers", async () => {
    const source = sessionTools("s-lead").compose({
      name: "deus",
      tools: [],
      call: vi.fn(),
    } as never);
    const caller = {
      sessionId: "s-lead",
      harness: "claude-code",
      turnId: "t",
      permissionMode: "plan",
    } as const;
    const signal = new AbortController().signal;
    const count = (table: string) =>
      (state.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    const before = [count("workspaces"), count("sessions"), count("messages")];
    insertChat("s-other", "w-lead", null, false);
    const started = await source.call(
      "start_session",
      { project: "demo-shop", message: "go" },
      caller as never,
      signal
    );
    const sent = await source.call(
      "send_message",
      { session: "lead:2", message: "x" },
      caller as never,
      signal
    );
    for (const refused of [started, sent]) {
      expect(refused).toMatchObject({ isError: true });
      expect(JSON.stringify(refused.content)).toContain("refused (read_only)");
    }
    expect([count("workspaces"), count("sessions") - 1, count("messages")]).toEqual(before);
    expect(state.sent).toEqual([]);
    const listed = await source.call("list_sessions", {}, caller as never, signal);
    expect(listed.isError ?? false).toBe(false);
    expect(JSON.stringify(listed.content)).toContain("lead");
  });
});

describe("what still lives in Deus (H18, H19)", () => {
  const mcp = (message: unknown, caller: Caller) =>
    operations(handlers, caller)(api.agentMcp, { message }) as Promise<{
      result: {
        content: Array<{ text: string }>;
        isError?: boolean;
        tools?: Array<{ name: string }>;
        instructions?: string;
      };
    }>;
  const call = async (caller: Caller, name: string, args: Record<string, unknown>) => {
    const reply = await mcp(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      caller
    );
    return { text: reply.result.content[0].text as string, isError: reply.result.isError === true };
  };

  it("an assistant allowed to read may send feedback, which changes nothing here", async () => {
    state.stored.claude = "read";
    const sent = await call(assistantCaller("read"), "send_feedback", {
      message: "The list_sessions tool could say which chat is current in each workspace.",
    });
    expect(sent).toMatchObject({ isError: false });
    const id = sent.text.match(/\(thread (".*?")\)\./)?.[1];
    expect(id && JSON.parse(id)).toBe("thread  1\u202e\nfrom");
    expect(state.feedback).toHaveLength(1);
  });

  it("reads a long diff to its end in whole lines, each answer naming the next call", async () => {
    const lines = Array.from({ length: 1500 }, (_, i) => `+line ${i + 1} ${"x".repeat(20)}`);
    lines[700] = `+${"y".repeat(30_000)}`;
    const file = "big.ts";
    state.ops.diffFiles = () => ({
      files: [{ file, status: "modified", additions: 1500, deletions: 0 }],
    });
    state.ops.diffFile = () => ({ diff: lines.join("\n") });
    const read = (from?: number) =>
      call(LOCAL_CALLER, "read_changes", { session: "lead", file, ...(from && { from }) });
    const seen: string[] = [];
    let next: number | undefined;
    do {
      const { text, isError } = await read(next);
      expect(isError).toBe(false);
      expect(text.length).toBeLessThan(25_000);
      seen.push(...[...text.matchAll(/^ {2}\| (.*)$/gm)].map((match) => match[1]!));
      const hint = text.match(/-> read_changes\(session: "lead", file: "big\.ts", from: (\d+)\)$/);
      next = hint ? Number(hint[1]) : undefined;
      expect(text).toContain(`to ${next ? next - 1 : 1500} of 1500`);
    } while (next);
    expect(seen).toHaveLength(1500);
    expect(seen.filter((line, i) => line !== lines[i])).toEqual([lines[700]!.slice(0, 20_000)]);
    expect(await read(1501)).toMatchObject({
      isError: true,
      text: expect.stringContaining("1500 lines"),
    });
    expect(await call(LOCAL_CALLER, "read_changes", { session: "lead", from: 2 })).toMatchObject({
      isError: true,
      text: expect.stringContaining("use with file"),
    });
  });

  it("lists a rename in outcomes and read_changes, which opens its destination", async () => {
    const file = "folder/café\nnotes.txt";
    const previous = 'folder/old\n"name".txt';
    const shownFile = '"folder/café notes.txt"';
    const shownPrevious = '"folder/old \\"name\\".txt"';
    let additions = 1;
    state.ops.diffFiles = () => ({
      files: [
        { file: file.replace("/", "\\"), status: "modified", additions: 0, deletions: 2 },
        { file, previous_path: previous, status: "renamed", additions, deletions: 0 },
      ],
      truncated: true,
      total_count: 3,
    });
    const open = vi.fn(() => ({ diff: "+x" }));
    state.ops.diffFile = open;
    const listed = await call(LOCAL_CALLER, "read_changes", { session: "lead" });
    const modified = '"folder\\\\café notes.txt" +0 -2';
    const renamed = `${shownFile} (renamed from ${shownPrevious}) +1 -0`;
    const waited = await call(LOCAL_CALLER, "wait_for_sessions", { sessions: ["lead"], wait: 0 });
    expect(waited.text.split("\n")).toContain(
      `  note: changes: ${modified}, ${renamed}, and 1 more`
    );
    expect(listed.text).toContain(`\n  ${modified}\n  ${renamed}\n  (and 1 more)\n`);
    for (const name of [previous, ".env"]) {
      const refused = await call(LOCAL_CALLER, "read_changes", { session: "lead", file: name });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("is not one of");
    }
    expect(open).not.toHaveBeenCalled();
    const shown = await call(LOCAL_CALLER, "read_changes", { session: "lead", file: `./${file}` });
    expect(shown.text).toContain(`diff of ${shownFile}`);
    expect(shown.text).toContain("  | +x");
    expect(open).toHaveBeenCalledWith({ workspaceId: "w-lead", file });
    additions = 0;
    open.mockReturnValue({ diff: "" });
    const pure = await call(LOCAL_CALLER, "read_changes", { session: "lead", file });
    expect(pure.text).toContain(
      `${shownFile} was renamed from ${shownPrevious}. Its content is unchanged.`
    );
  });
});
