import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentServerClient } from "@zvada/agent-server/client";
import type { HarnessAuth, SessionLimitsEvent } from "@zvada/agent-server/protocol";
import { SCHEMA_SQL } from "@shared/schema";
import * as api from "@shared/api/subscriptions";
import { operations } from "../../helpers";
import handlers from "../../../src/api/subscriptions";
import { LocalAgents } from "../../../src/services/agent/local-agents";
import { Subscriptions } from "../../../src/services/agent/subscriptions";
import { terminalLogin } from "@shared/subscriptions";
import * as engine from "../../../src/services/agent/subscription-engine";
import { SubscriptionUsage } from "../../../src/services/agent/subscription-usage";
import { claimTurn, forgetChatTurns, wireTurn } from "../../../src/services/agent/chat-turn";

const codex = "codex-app-server";
const claude = "claude-code";
let db: Database.Database;
let root: string;
let subscriptions: Subscriptions;
let agents: LocalAgents;
vi.mock("../../../src/lib/database", () => ({ getDatabase: () => db, DB_PATH: ":memory:" }));
vi.mock("../../../src/services/agent/service", () => ({
  getSubscriptions: () => subscriptions,
  isConnected: () => true,
}));
const run = operations(handlers);

type Options = { env?: Record<string, string> };
const folder = ({ env }: Options) => env?.CODEX_HOME ?? env?.CLAUDE_CONFIG_DIR;
const auth = (harness: string, dir?: string): HarnessAuth => ({
  harness,
  state: "signed_in",
  credential: "subscription",
  source: "login",
  methods: [],
  email: dir ? "work@example.com" : "local@example.com",
  ...(dir && { store: dir }),
});
const read = vi.fn(async ({ harnesses, ...options }: Options & { harnesses: string[] }) => [
  auth(harnesses[0]!, folder(options)),
]);
const logout = vi.fn(async (harness: string, options: Options) => ({
  harness,
  store: folder(options),
  state: "signed_out",
  methods: [],
}));
const limits = vi.fn(async ({ harness, ...options }: Options & { harness: string }) => ({
  available: true,
  planType: "pro",
  windows: [
    ...(harness === claude ? [{ id: "fable:seven_day", label: "Fable", usedPercent: 70 }] : []),
    { id: "seven_day", usedPercent: 15 },
    { id: "five_hour", usedPercent: folder(options) ? 61 : 30 },
  ],
}));
const login = vi.fn(async (harness: string, method: string, options: Options) => {
  const done = Promise.withResolvers<HarnessAuth>();
  return {
    harness,
    method,
    loginId: crypto.randomUUID(),
    expiresAt: Date.now() + 15000,
    url: "https://example.test/sign-in",
    done: done.promise,
    complete: async () => {
      const result = auth(harness, folder(options));
      done.resolve(result);
      return result;
    },
    cancel: async () => done.reject(new Error("cancelled")),
  };
});
const listModels = vi.fn(
  async ({
    harness,
    sessionId,
  }: {
    harness: typeof codex | typeof claude;
    sessionId?: string;
  }) => ({
    harness,
    models: [],
    fetchedAt: 1,
    source: "live",
    login: await engine.turnCredential({ harness, sessionId, purpose: "models" }),
  })
);
const client = {
  onAuthUpdated: () => () => {},
  onCliProgress: () => () => {},
  authStatus: read,
  authLimits: limits,
  login,
  logout,
  listModels,
  prepareClis: async () => [{ state: "ready" }],
} as unknown as AgentServerClient;

function connect() {
  subscriptions = new Subscriptions(client, root);
  agents = new LocalAgents(client, undefined, subscriptions);
}

beforeEach(async () => {
  vi.clearAllMocks();
  db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  root = await mkdtemp(join(tmpdir(), "deus-login-fixtures-"));
  connect();
});

afterEach(async () => {
  await agents.dispose();
  forgetChatTurns();
  db.close();
  await rm(root, { force: true, recursive: true });
});

async function add(harness: typeof codex | typeof claude) {
  const { id, login } = await run(api.addSubscription, { harness });
  expect(await run(api.subscriptions)).toContainEqual(
    expect.objectContaining({
      id,
      state: "signing_in",
      login,
    })
  );
  expect(await agents.complete(login.loginId, "fixture")).not.toHaveProperty("store");
  await run(api.refreshSubscriptions);
  return id;
}

it("answers the real live operation immediately, coalesces idle reads and reports Claude's own model week", async () => {
  const first = await run(api.subscriptions);
  expect(first.map((row) => row.id).sort()).toEqual([terminalLogin(claude), terminalLogin(codex)]);
  expect(first.every((row) => row.state === "ready" && row.isDefault)).toBe(true);
  await run(api.refreshSubscriptions);
  const rows = await run(api.subscriptions);
  expect(read).toHaveBeenCalledTimes(2);
  expect(limits).toHaveBeenCalledTimes(2);
  expect(rows.find((row) => row.harness === claude)).toMatchObject({
    email: "local@example.com",
    name: "This computer",
    plan: "pro",
    limits: [
      { id: "five_hour", label: "5h", usedPercent: 30 },
      { id: "seven_day", label: "Week", usedPercent: 15 },
      { id: "seven_day:fable", label: "Fable", model: "Fable", usedPercent: 70 },
    ],
  });
});

it.each([codex, claude] as const)(
  "keeps %s login, model, usage and turn choices together across restart",
  async (harness) => {
    const id = await add(harness);
    const path = join(root, id);
    const key = harness === codex ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
    expect(login).toHaveBeenCalledWith(harness, harness === claude ? "claudeai" : "chatgpt", {
      env: { [key]: path },
    });
    expect((await stat(path)).mode & 0o777).toBe(0o700);
    await run(api.updateSubscription, { id, name: "Team", isDefault: true });
    await agents.dispose();
    connect();
    expect(subscriptions.select(harness, undefined)).toBe(id);
    expect(
      subscriptions.select(harness, {
        message_count: 2,
        agent_session_id: null,
        last_user_message_at: null,
      })
    ).toBe(terminalLogin(harness));
    await run(api.refreshSubscriptions);
    expect(JSON.stringify(await run(api.subscriptions))).not.toContain(root);
    expect(await run(api.subscriptions)).toContainEqual(
      expect.objectContaining({
        id,
        name: "Team",
        isDefault: true,
        state: "ready",
        email: "work@example.com",
        limits: expect.arrayContaining([expect.objectContaining({ usedPercent: 61 })]),
      })
    );
    const [picked] = await agents.models("/project", harness);
    expect(picked).toMatchObject({ login: { type: "cli_login", folder: path } });
    expect((await agents.models(undefined, harness, terminalLogin(harness)))[0]).toMatchObject({
      login: undefined,
    });
    const selected = await subscriptions.prepareTurn(id, "chat", false);
    if (harness === codex) {
      expect(selected?.home).toBeDefined();
      expect(selected?.home).not.toBe(path);
      expect((await subscriptions.prepareTurn(terminalLogin(harness), "chat", true))?.home).toBe(
        selected?.home
      );
    }
    claimTurn("chat", "one", undefined, undefined, undefined, {
      harness,
      model: "fixture",
      subscriptionId: id,
    });
    await expect(run(api.removeSubscription, { id })).rejects.toThrow(/finish/);
    forgetChatTurns();
    const controller = new AbortController();
    claimTurn("chat", "one", { controller, done: Promise.resolve() }, undefined, undefined, {
      harness,
      model: "fixture",
      subscriptionId: id,
    });
    wireTurn("chat", "one", selected);
    await expect(
      engine.turnCredential({ harness, sessionId: "chat", turnId: "one" })
    ).resolves.toEqual({
      type: "cli_login",
      folder: path,
    });
    await expect(
      engine.turnCredential({ harness, sessionId: "chat", turnId: "two" })
    ).rejects.toThrow(/no longer/);
    forgetChatTurns();
    await expect(
      engine.turnCredential({ harness, sessionId: "chat", turnId: "one" })
    ).rejects.toThrow(/no longer/);
  }
);

it("removes a cancelled new login, refuses a signed-out one and reconnects in its original folder", async () => {
  const pending = await run(api.addSubscription, { harness: codex });
  expect(() => subscriptions.select(codex, undefined, pending.id)).toThrow(/Sign in/);
  expect(() => subscriptions.models(codex, undefined, pending.id)).toThrow(/Sign in/);
  await agents.cancel(pending.login.loginId);
  await vi.waitFor(async () => expect((await run(api.subscriptions)).length).toBe(2));
  expect(agents.subscriptions?.signInHandle(pending.login.loginId)).toBeUndefined();
  const id = await add(codex);
  subscriptions.authChanged({ ...auth(codex, join(root, id)), state: "signed_out" });
  expect(() => subscriptions.select(codex, undefined, id)).toThrow(/Sign in/);
  expect(() => subscriptions.models(codex, undefined, id)).toThrow(/Sign in/);
  const again = await run(api.reconnectSubscription, { id });
  await agents.complete(again.login.loginId, "fixture");
  expect(login.mock.calls.at(-1)?.[2].env).toEqual({ CODEX_HOME: join(root, id) });
  expect(subscriptions.select(codex, undefined, id)).toBe(id);
});

it("removes Codex without moving old chats, keeps Claude's history, and refuses cross-harness picks", async () => {
  db.exec(`INSERT INTO repositories (id,name,root_path) VALUES ('r','R','/fixture');
    INSERT INTO workspaces (id,repository_id,slug,state) VALUES ('w','r','example','ready');`);
  for (const harness of [codex, claude] as const) {
    const id = await add(harness);
    await run(api.updateSubscription, { id, isDefault: true });
    db.prepare(
      "INSERT INTO sessions(id,workspace_id,agent_harness,subscription_id,message_count) VALUES (?, 'w', ?, ?, 1)"
    ).run(harness, harness, id);
    expect(() => subscriptions.select(harness === claude ? codex : claude, undefined, id)).toThrow(
      /Choose another/
    );
    const chat = {
      subscription_id: id,
      message_count: 1,
      agent_session_id: null,
      last_user_message_at: null,
    };
    if (harness === claude) {
      expect(() => subscriptions.select(claude, chat, terminalLogin(claude))).toThrow(/new chat/);
      await expect(run(api.removeSubscription, { id })).rejects.toThrow(/Claude chats still need/);
      continue;
    }
    await run(api.removeSubscription, { id });
    expect(logout).toHaveBeenCalledWith(harness, { env: { CODEX_HOME: join(root, id) } });
    expect(
      db.prepare("SELECT subscription_id FROM sessions WHERE id = ?").pluck().get(harness)
    ).toBe(id);
    expect(() => subscriptions.select(harness, chat)).toThrow(/Choose another/);
    expect(subscriptions.select(harness, chat, terminalLogin(harness))).toBe(
      terminalLogin(harness)
    );
    expect(subscriptions.select(harness, undefined)).toBe(terminalLogin(harness));
  }
  expect(logout).toHaveBeenCalledTimes(1);
});

it("checks the login a switched chat will use, not this computer's", async () => {
  const id = await add(codex);
  read.mockResolvedValue([{ harness: codex, state: "signed_out", methods: [] }]);
  await expect(agents.prepareSwitch(codex, undefined, id)).resolves.toBeUndefined();
  await expect(agents.prepareSwitch(codex, undefined, terminalLogin(codex))).rejects.toThrow(
    "Sign in to Codex"
  );
  await expect(subscriptions.prepareTurn(id, "chat", false)).rejects.toThrow("Sign in to");
  read.mockImplementation(async ({ harnesses, ...options }) => [
    auth(harnesses[0]!, folder(options)),
  ]);
});

it("uses the provider's model slug and hides unfamiliar meters without a display name", () => {
  const usage = new SubscriptionUsage();
  usage.merge(
    [
      { id: "opus_5_6:seven_day", label: "Opus 5.6", usedPercent: 33 },
      { id: "new_meter", label: "Projects", usedPercent: 40 },
      { id: "other_bucket", usedPercent: 100 },
      { id: "blank", label: "  ", usedPercent: 100 },
    ],
    30
  );
  expect(usage.limits).toMatchObject([
    { id: "seven_day:opus_5_6", label: "Opus 5.6", model: "Opus 5.6", usedPercent: 33 },
    { id: "new_meter", label: "Projects", usedPercent: 40 },
  ]);
});

it("merges partial windows in observation order and never carries an old percentage past a reset", () => {
  const usage = new SubscriptionUsage();
  usage.merge(
    [
      { id: "seven_day", usedPercent: 30 },
      { id: "five_hour", usedPercent: 71, resetsAt: 80 },
    ],
    30
  );
  usage.merge([{ id: "five_hour", usedPercent: 92 }], 50);
  usage.merge([{ id: "five_hour", observedAt: 35, usedPercent: 40 }], 65);
  expect(usage.limits).toMatchObject([{ usedPercent: 92, resetsAt: 80 }, { usedPercent: 30 }]);
  usage.merge([{ id: "five_hour", resetsAt: 180 }], 81);
  expect(usage.limits[0]?.usedPercent).toBeUndefined();
});

it("keeps live windows on their own row when another login polls, including a late completion", async () => {
  const id = await add(codex);
  const event: SessionLimitsEvent = {
    type: "session.limits",
    sessionId: "chat",
    turnId: "one",
    timestamp: Date.now() + 1000,
    windows: [{ id: "seven_day", usedPercent: 93 }],
  };
  subscriptions.limits(id, event);
  await subscriptions.refresh();
  const rows = subscriptions.snapshot();
  expect(rows.find((row) => row.id === id)?.limits[1]?.usedPercent).toBe(93);
  expect(rows.find((row) => row.id === terminalLogin(codex))?.limits[1]?.usedPercent).toBe(15);
});

it("does not restore a signed-out login when an older status read finally answers", async () => {
  const pending = Promise.withResolvers<HarnessAuth[]>();
  read.mockReturnValueOnce(pending.promise);
  const poll = subscriptions.refresh();
  const harness = read.mock.calls[0]![0].harnesses[0]! as typeof codex | typeof claude;
  subscriptions.authChanged({ harness, state: "signed_out", methods: [] });
  pending.resolve([auth(harness)]);
  await poll;
  const row = subscriptions.snapshot().find((entry) => entry.harness === harness);
  expect(row).toMatchObject({ state: "signed_out", limits: [] });
});

it.each([codex, claude] as const)(
  "leaves terminal auth to %s for turns and models while signed out or signing in",
  async (harness) => {
    const id = terminalLogin(harness);
    await subscriptions.refresh();
    read.mockClear();
    const login = {
      harness,
      loginId: "pending",
      method: "fixture",
      expiresAt: Date.now() + 60_000,
    };
    for (const loginUnderWay of [undefined, login]) {
      subscriptions.authChanged({ harness, state: "signed_out", methods: [], loginUnderWay });
      expect(subscriptions.snapshot().find((row) => row.id === id)?.state).toBe(
        loginUnderWay ? "signing_in" : "signed_out"
      );
      expect(subscriptions.select(harness, undefined)).toBe(id);
      expect(subscriptions.select(harness, undefined, id)).toBe(id);
      const selected = await subscriptions.prepareTurn(id, "chat", false);
      expect(selected.folder).toBeUndefined();
      expect(await subscriptions.models(harness, "/project", id)).toMatchObject({ source: "live" });
      expect(listModels).toHaveBeenLastCalledWith({ harness, cwd: "/project" });
    }
    expect(read).not.toHaveBeenCalled();
  }
);

it("finishes opening the chat home before shutdown releases the database directory", async () => {
  const pending = Promise.withResolvers<string>();
  const open = vi.spyOn(engine, "codexSessionHome").mockReturnValueOnce(pending.promise);
  try {
    const preparing = subscriptions.prepareTurn(terminalLogin(codex), "first", false);
    const finished = vi.fn();
    const stopping = agents.dispose()!.then(finished);
    await new Promise((resolve) => setImmediate(resolve));
    expect(finished).not.toHaveBeenCalled();
    pending.resolve(join(root, "first"));
    await Promise.all([preparing, stopping]);
    expect(finished).toHaveBeenCalledOnce();
  } finally {
    pending.resolve(join(root, "first"));
    open.mockRestore();
  }
});

it("drops a pending usage read when the terminal changes identity", async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof limits>>>();
  limits.mockReturnValueOnce(pending.promise);
  const poll = subscriptions.refresh();
  await vi.waitFor(() => expect(limits).toHaveBeenCalled());
  const { harness } = limits.mock.calls[0]![0];
  subscriptions.authChanged({ ...auth(harness), email: "someone-else@example.com" });
  pending.resolve({
    available: true,
    planType: "pro",
    windows: [{ id: "seven_day", usedPercent: 99 }],
  });
  await poll;
  const row = subscriptions.snapshot().find((entry) => entry.harness === harness);
  expect(row).toMatchObject({ email: "someone-else@example.com", limits: [] });
});

// No network, installed CLI or login is needed. The compiled engine speaks
// both real wire protocols to recording executables in an isolated home.
it.runIf("authLimits" in AgentServerClient.prototype)(
  "reads both terminal and named accounts through the embedded server and the Claude SDK",
  async () => {
    const { AgentRuntime, CollectingSink, createAgentRegistry } =
      await import("@zvada/agent-server/core");
    const { startEngine, stopEngine } = await import("../../../../agent-server");
    const dir = await realpath(root);
    const log = join(dir, "requests.log");
    const files = { claude: join(dir, "claude.cjs"), codex: join(dir, "codex.cjs") };
    const codexId = crypto.randomUUID();
    const claudeId = crypto.randomUUID();
    for (const [id, harness] of [
      [codexId, codex],
      [claudeId, claude],
    ] as const) {
      await mkdir(join(dir, id));
      db.prepare("INSERT INTO subscriptions (id,harness,name) VALUES (?,?,'Work')").run(
        id,
        harness
      );
    }
    await mkdir(join(dir, ".codex"));
    const prelude = `#!${process.execPath}
const record = method => require("node:fs").appendFileSync(${JSON.stringify(log)},method+"\\n");
const reply = value => console.log(JSON.stringify(value));
const lines = handler => require("node:readline").createInterface({input:process.stdin})
  .on("line", line=>handler(JSON.parse(line)));
`;
    await writeFile(
      files.claude,
      prelude +
        `
if (process.argv.includes("--version")) { console.log("2.1.99 (Claude Code)"); process.exit(); }
const named = process.env.CLAUDE_CONFIG_DIR === ${JSON.stringify(join(dir, claudeId))};
if (process.argv.includes("status")) {
  reply({loggedIn:true,authMethod:"claude.ai",email:named?"studio@example.test":"personal@example.test",subscriptionType:"max"});
  process.exit();
}
lines(msg=>{
  if(msg.type==="user") {
    record(named?"user:work":"user:terminal");
    reply({type:"result",subtype:"success",is_error:false,result:"Done",session_id:crypto.randomUUID(),
      uuid:crypto.randomUUID(),duration_ms:1,total_cost_usd:0,num_turns:1,usage:{input_tokens:1,output_tokens:1}});
    return;
  }
  if(msg.type!=="control_request") return;
  const action = msg.request.subtype;
  record(action);
  const response = action==="get_usage" ? {
    subscription_type:"max",
    rate_limits:{seven_day:{utilization:39},future_meter:{utilization:100},
      five_hour:{utilization:null},seven_day_sonnet:{utilization:-1},
      model_scoped:[{display_name:"Fable",utilization:named?67:24}]},
  } : {models:[]};
  reply({type:"control_response",response:{subtype:"success",request_id:msg.request_id,response}});
});
`,
      { mode: 0o700 }
    );
    await writeFile(
      files.codex,
      prelude +
        `
if (process.argv.includes("--version")) { console.log("codex-cli 0.169.1"); process.exit(); }
const named = process.env.CODEX_HOME === ${JSON.stringify(join(dir, codexId))};
lines(msg=>{
  if(msg.id===undefined) return;
  record(msg.method);
  const responses = {
    "account/read":{account:{type:"chatgpt",planType:"pro",email:named?"team@example.test":"home@example.test"}},
    "config/read":{config:{}},
    "account/rateLimits/read":{rateLimits:{planType:"pro",primary:{windowDurationMins:300,usedPercent:named?17:52}}},
  };
  reply({id:msg.id,result:responses[msg.method]??{}});
});
`,
      { mode: 0o700 }
    );
    vi.stubEnv("HOME", dir);
    for (const key of [
      "CODEX_HOME",
      "CLAUDE_CONFIG_DIR",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "OPENAI_API_KEY",
    ])
      vi.stubEnv(key, undefined);
    await agents.dispose();
    try {
      const runtime = new AgentRuntime(
        createAgentRegistry({
          harnesses: [claude, codex],
          credentials: engine.turnCredential,
          nativeProcesses: { lifeline: false },
          provision: { overrides: files, log: () => {} },
        })
      );
      const wire = startEngine({ request: vi.fn(), credentials: engine.turnCredential }, runtime);
      const real = await AgentServerClient.attach(wire);
      subscriptions = new Subscriptions(real, dir);
      agents = new LocalAgents(real, undefined, subscriptions);
      await run(api.refreshSubscriptions);
      const rows = await run(api.subscriptions);
      const used = (id: string) =>
        rows.find((row) => row.id === id)?.limits.map((window) => window.usedPercent);
      expect(used(terminalLogin(codex))).toEqual([52]);
      expect(used(codexId)).toEqual([17]);
      expect(used(terminalLogin(claude))).toEqual([39, 24]);
      expect(used(claudeId)).toEqual([39, 67]);
      expect(rows.find((row) => row.id === claudeId)?.limits[1]?.model).toBe("Fable");
      expect(JSON.stringify(rows)).not.toContain(dir);
      const requests = (await readFile(log, "utf8")).split("\n");
      expect(requests.filter((name) => name === "get_usage")).toHaveLength(2);
      expect(requests.filter((name) => name === "account/rateLimits/read")).toHaveLength(2);
      expect(requests.some((method) => method.startsWith("user:"))).toBe(false);
      expect(requests).not.toContain("thread/start");

      const selected = await subscriptions.prepareTurn(claudeId, "fixture", false);
      claimTurn(
        "fixture",
        "one",
        { controller: new AbortController(), done: Promise.resolve() },
        undefined,
        undefined,
        { harness: claude, model: "opus", subscriptionId: claudeId }
      );
      wireTurn("fixture", "one", selected);
      const turn = await runtime.run(
        {
          sessionId: "fixture",
          turnId: "one",
          input: "test",
          config: { harness: claude, cwd: dir, model: "opus" },
        },
        new CollectingSink()
      );
      expect(turn.error).toBeUndefined();
      const turns = (await readFile(log, "utf8"))
        .split("\n")
        .filter((method) => method.startsWith("user:"));
      expect(turns).toEqual(["user:work"]);
    } finally {
      await agents.dispose();
      await stopEngine();
      vi.unstubAllEnvs();
    }
  },
  30000
);
