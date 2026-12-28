// The Mac's end of an assistant connection. Only the tunnel socket, Cloud replies,
// issuer keys and model are fixtures. The registry, operator and engine run here.
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { generateKeyPair, SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as engine from "@zvada/agent-server/core";
import { LOCAL_HARNESSES } from "@shared/harnesses";
import * as api from "@shared/api/assistants";
import { sendMessage } from "@shared/api/sessions";
import type { RelayFrame, ServerFrame } from "@shared/types/relay";
import { personText } from "../../fixtures/turn-input";
import { registry } from "../../../src/api";
import { initDatabase, closeDatabase } from "../../../src/lib/database";
import { init, shutdown } from "../../../src/services/agent";
import { AgentLink } from "../../../src/services/agent/client";
import * as config from "../../../src/services/agent/cloud/config";
import { useAssistantKeys } from "../../../src/services/assistants/token";
import * as query from "../../../src/services/query-engine";
import { flushRelayLog } from "../../../src/services/relay-log";
import * as relay from "../../../src/services/relay.service";
import { sessionTools } from "../../../src/services/session-tools";
import { saveSetting } from "../../../src/services/settings.service";
import * as ws from "../../../src/services/ws.service";

const home = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "deus-assistant-")));
  // A hook's GIT_DIR or GIT_INDEX_FILE would point the fixture's commit at a real checkout.
  for (const key of Object.keys(process.env))
    if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({
    HOME: home,
    TMPDIR: home,
    DATABASE_PATH: join(home, "deus.db"),
    GIT_CEILING_DIRECTORIES: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    DEUS_SKILLS_HOME: home,
    DEUS_VAULT_NO_KEYCHAIN: "1",
    DEUS_ASSISTANT_ISSUER: "http://127.0.0.1:8001",
    DEUS_RELAY_URL: "ws://127.0.0.1:8002",
    DEUS_CLOUD_URL: "",
    AGNT_API_KEY: "",
    DEUS_CLOUD_AGNT_API_KEY: "",
    DEVELOPER_DIR: process.env.DEVELOPER_DIR,
    AGENT_DEVICE_SESSION_IDLE_TIMEOUT_MS: undefined,
    AGENT_DEVICE_STATE_DIR: undefined,
  }))
    vi.stubEnv(key, value);
  return home;
});

function stage<T>(name: string, work: Promise<T>, ms = 6000) {
  const timeout = Promise.withResolvers<never>();
  const fail = () => timeout.reject(new Error(name + " timed out after " + ms + " ms"));
  const timer = setTimeout(fail, ms);
  return Promise.race([work, timeout.promise]).finally(() => clearTimeout(timer));
}

const eventually = <T>(check: () => T, timeout = 6000) =>
  vi.waitFor(check, { timeout, interval: 10 });
const cloud = "http://127.0.0.1:8000";
const audience = cloud + "/mcp/studio";
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let db: ReturnType<typeof initDatabase>;
const root = join(home, "Shop");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5000 }).trim();
const frames: ServerFrame[] = [];
let receive: (frame: RelayFrame) => void;
vi.mock("ws", async (original) => ({
  ...(await original<typeof import("ws")>()),
  WebSocket: class extends EventEmitter {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      super();
      receive = (frame) => this.emit("message", Buffer.from(JSON.stringify(frame)));
      queueMicrotask(() => this.emit("open"));
    }
    send = (data: Buffer) => frames.push(JSON.parse(data.toString()));
    close = () => this.removeAllListeners();
  },
}));

function sign(client_id: string, aud = audience) {
  const claims = { sub: "alice", client_id, aud, iss: process.env.DEUS_ASSISTANT_ISSUER };
  const jwt = new SignJWT(claims).setExpirationTime("10m").setProtectedHeader({ alg: "ES256" });
  return stage("sign " + client_id, jwt.sign(keys.privateKey));
}
const unexpected: string[] = [];
beforeAll(async () => {
  vi.stubGlobal("fetch", async (input: Request | URL | string) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === cloud + "/me/machines") return Response.json({ machine: { id: "studio" } });
    if (url === cloud + "/me/machines/studio/tickets") return Response.json({ ticket: "ticket" });
    if (url.startsWith(cloud + "/me/assistants/")) return new Response(null, { status: 503 });
    unexpected.push(url);
    throw new Error("Unexpected request");
  });
  keys = await stage("issuer keys", generateKeyPair("ES256"));
  mkdirSync(root);
  git(root, "init", "-b", "main");
  const author = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
  git(root, ...author, "commit", "--allow-empty", "-m", "Initial");
  db = initDatabase();
  db.prepare("INSERT INTO repositories (id,name,root_path) VALUES ('r','Shop',?)").run(root);
  query.serveOperations(registry);
  ws.setProtocolHandlers(query.handleFrame, query.removeSubs);
  saveSetting("server_name", "Studio");
  saveSetting("remote_access_enabled", true);
  config.setCloudRuntimeCredentials({
    deusCloudUrl: cloud,
    baseUrl: cloud,
    deusCloudSessionToken: await sign("desktop"),
  });
  useAssistantKeys(async () => keys.publicKey);
  relay.reconcileRelay();
  await eventually(() => expect(frames[0]?.type).toBe("register"));
  receive({ type: "registered" });
  expect(relay.getRelayStatus().assistantUrl).toBe(audience);
}, 20000);

const releases = new Set<() => void>();
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  const closed = await Promise.allSettled([...releases].map(async (release) => release()));
  releases.clear();
  await stage("engine shutdown", shutdown());
  frames.length = 0;
  db.exec("DELETE FROM workspaces; DELETE FROM assistants;");
  expect(closed.filter((r) => r.status === "rejected")).toEqual([]);
  expect(relay.relayClientCount()).toBe(0);
  expect(unexpected).toEqual([]);
});
afterAll(async () => {
  try {
    relay.disconnectFromRelay();
    await stage("flush relay log", flushRelayLog());
  } finally {
    try {
      config.resetCloudConfigForTests();
      useAssistantKeys(null);
      closeDatabase();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  }
});

const list = () => stage("list assistants", query.runAsThisComputer(api.assistants, {}));
const access = (clientId: string, access: "read" | "operate") =>
  stage("set access", query.runAsThisComputer(api.setAssistantAccess, { clientId, access }));
const tool = (name: string, args = {}, id = 7) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

// Dispatch and collect separately so tests can hold a call open across another event.
async function connect(name: string, aud = audience) {
  const deviceToken = await sign(name, aud);
  const clientId = crypto.randomUUID();
  const close = () => receive({ type: "client_disconnected", clientId });
  releases.add(close);
  receive({ type: "client_connected", clientId, accountId: "alice", deviceToken });
  const next = (label: string) =>
    eventually(() => {
      const index = frames.findIndex((f) => "clientId" in f && f.clientId === clientId);
      if (index < 0) throw new Error(name + " received no " + label);
      const frame = frames.splice(index, 1)[0]!;
      return frame.type === "data" ? JSON.parse(frame.payload) : frame;
    });
  const auth = await next("admission");
  if (aud === audience) expect(auth).toMatchObject({ type: "auth_response", allowed: true });
  function send(frame: object) {
    receive({ type: "data", clientId, payload: JSON.stringify({ id: clientId, ...frame }) });
  }
  const post = (message: unknown) =>
    send({ type: "q:mutate", action: "agentMcp", params: { message } });
  async function reply(label: string) {
    const frame = await next(label);
    expect(frame).toMatchObject({ type: "q:mutate_result", id: clientId, success: true });
    close();
    releases.delete(close);
    return frame.data;
  }
  async function text(label: string, refused = false): Promise<string> {
    const answer = await reply(label);
    expect(answer, label).toMatchObject({ id: 7, jsonrpc: "2.0" });
    const { content, isError } = answer.result;
    expect(content, label).toEqual([{ type: "text", text: expect.any(String) }]);
    expect(isError ?? false, label + " " + content[0].text).toBe(refused);
    return content[0].text;
  }
  return { auth, send, next, post, reply, text };
}

async function approve(name: string, level: "read" | "operate" = "operate") {
  await connect(name);
  await access(name, level);
}

async function call(name: string, method: string, args = {}, refused = false) {
  const client = await connect(name);
  client.post(tool(method, args));
  return client.text(method, refused);
}

// The operator subscribes before its first read. Only when it actually pauses
// does waitUntil combine the wake signal with this connection's abort signal.
async function holdWait(post: () => void) {
  const subscribe = query.onInvalidate;
  const watch = vi.fn();
  let off: () => void;
  vi.spyOn(query, "onInvalidate").mockImplementationOnce((listener) => {
    off = subscribe(watch.mockImplementation(listener));
    releases.add(off);
    return () => {
      off();
      releases.delete(off);
    };
  });
  const pause = vi.spyOn(AbortSignal, "any");
  post();
  await eventually(() => expect(pause, "operator pause").toHaveBeenCalled(), 3000);
  const signal = pause.mock.results.at(-1)!.value;
  pause.mockRestore();
  expect(signal.aborted).toBe(false);
  expect(releases.has(off!), "wait subscription").toBe(true);
  return () => {
    expect(signal.aborted, "wait was not woken").toBe(true);
    expect(releases.has(off), "wait did not unsubscribe").toBe(false);
    watch.mockClear();
    query.invalidate(["sessions"]);
    expect(watch).not.toHaveBeenCalled();
  };
}

it("rejects a fresh assistant signed in for another computer without recording it", async () => {
  const { auth } = await connect("stranger", cloud + "/mcp/away");
  expect(auth).toMatchObject({ allowed: false, reason: "The sign-in is for another computer." });
  expect(await list()).toEqual([]);
});

it("pushes the approval on initialize and confines a pending assistant to MCP", async () => {
  const snapshots: unknown[] = [];
  const window = ws.addConnection(
    { send: (data) => snapshots.push(JSON.parse(String(data)).data), close() {} },
    { kind: "window" }
  );
  releases.add(() => {
    ws.removeConnection(window);
    expect(ws.getConnection(window)).toBeUndefined();
  });
  query.handleFrame(window, { type: "q:subscribe", id: "approvals", resource: "assistants" });
  const client = await connect("reader");
  client.post({ jsonrpc: "2.0", id: 5, method: "initialize" });
  expect(await client.reply("initialize")).toMatchObject({
    id: 5,
    result: { serverInfo: { name: "deus", title: "Deus on Studio" } },
  });
  expect(snapshots).toEqual([[], await list()]);
  expect(await list()).toMatchObject([
    { clientId: "reader", name: "reader", host: null, access: "pending" },
  ]);
  const notification = await connect("reader");
  notification.post({ jsonrpc: "2.0", method: "notifications/initialized" });
  expect(await notification.reply("notification")).toBeNull();
  expect(await call("reader", "send_feedback", { message: "x".repeat(40) }, true)).toMatch(
    /^refused \(access\).*not allowed on this computer yet/
  );
  expect(unexpected).toEqual([]);
  const blocked = await connect("reader");
  const pending = new Set(registry.names().filter((name) => name !== "agentMcp"));
  const only = "Assistants can use only the session tools";
  for (const id of pending) {
    const write = registry.find(id)!.kind === "write";
    blocked.send(
      write ? { type: "q:mutate", id, action: id } : { type: "q:request", id, resource: id }
    );
  }
  while (pending.size) {
    const { id, message, error } = await blocked.next("refusal for " + [...pending][0]);
    expect(pending.delete(id), id).toBe(true);
    expect(message ?? error, id).toBe(only + ", not " + id);
  }
  for (const frame of [
    { type: "q:subscribe", resource: "sessions" },
    { type: "q:subscribe", resource: "toolRequests" },
    { type: "q:tool_response", requestId: "q", result: {} },
  ]) {
    blocked.send(frame);
    const answer = await blocked.next(frame.type);
    expect(answer).toMatchObject({ type: "q:error", code: "FORBIDDEN", message: only });
  }
});

it("aborts a waiting batch on an access change and removes its listener", async () => {
  db.exec(`INSERT INTO workspaces(id,repository_id,slug,state) SELECT 'w',id,'harbor','ready' FROM repositories;
    INSERT INTO sessions(id,workspace_id) VALUES('s','w');`);
  await approve("reader", "read");
  const client = await connect("reader");
  const dispatch = vi.spyOn(registry, "run");
  const archive = tool("archive", { workspaces: ["harbor"] }, 8);
  const checkDisposal = await holdWait(() =>
    client.post([tool("wait_for_sessions", { wait: 60 }), archive])
  );
  const batch = dispatch.mock.results[0]!.value;
  await access("reader", "operate");
  expect(await client.next("access change")).toMatchObject({
    type: "auth_response",
    allowed: false,
    reason: "Assistant access changed",
  });
  const content = (words: string) => [{ type: "text", text: expect.stringContaining(words) }];
  expect(await stage("aborted batch", batch, 3000)).toStrictEqual([
    { jsonrpc: "2.0", id: 7, result: { content: content("caller gave up the wait") } },
    { jsonrpc: "2.0", id: 8, result: { isError: true, content: content("The call ended") } },
  ]);
  checkDisposal();
  expect(db.prepare("SELECT state FROM workspaces WHERE id='w'").pluck().get()).toBe("ready");
});

const model = "fixture";
const message = "Check the price.";
const task = { project: "Shop", agent: "Codex", model, title: "Price audit", message };
const checked = "Checked the price with fixture.";
const price = "The price is three.";
const origin = (name: string) => ({ kind: "assistant", id: "assistant:" + name, name });

// Supply the real AgentLink.open with a scripted runtime, as in scripted-chat.mjs.
// Hold both answers until their respective wait is listening.
async function startEngine() {
  const inputs: string[] = [];
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  for (const gate of gates) releases.add(gate.resolve);
  const agents = new engine.AgentRegistry();
  for (const harness of LOCAL_HARNESSES) {
    const agent = new engine.ScriptedAgent({
      async *turn({ input, turnIndex, config }) {
        inputs.push(personText(input));
        if (turnIndex > 1) {
          yield { hang: true };
          return;
        }
        await stage("release scripted turn " + turnIndex, gates[turnIndex].promise, 20000);
        if (turnIndex === 0)
          yield { tool: "Read", input: { file_path: "price.js" }, output: "price = 3" };
        yield { say: turnIndex === 0 ? "Checked the price with " + config.model + "." : price };
        yield { end: true };
      },
    });
    Object.defineProperty(agent, "harness", { value: harness });
    agent.listModels = async () => [
      { id: "fixture", label: "Fixture", harness, isDefault: true, thinking: { levels: [] } },
    ];
    agents.register(agent, engine.createScriptedTransformer);
  }
  const open = AgentLink.open.bind(AgentLink);
  vi.spyOn(AgentLink, "open").mockImplementationOnce((options) =>
    open(options, new engine.AgentRuntime(agents))
  );
  await stage("start scripted engine", init({ sessionTools }));
  await approve("writer");
  return {
    started: (index: number, text: string) =>
      eventually(() => expect(inputs[index], "scripted input " + index).toContain(text), 8000),
    release: (index: number) => gates[index].resolve(),
  };
}

function checkout() {
  type Row = { slug: string; first_session_id: string; started_by: string };
  const rows = db.prepare<[], Row>("SELECT * FROM workspaces").all();
  expect(rows).toMatchObject([{ state: "ready", title: task.title }]);
  const { slug, first_session_id: sessionId, started_by } = rows[0];
  expect(JSON.parse(started_by)).toEqual(origin("writer"));
  const chats = db.prepare("SELECT id,agent_harness,title,started_by FROM sessions").all();
  expect(chats).toStrictEqual([
    { id: sessionId, agent_harness: "codex-app-server", title: task.title, started_by },
  ]);
  const dir = join(root, ".deus", slug);
  expect(git(dir, "rev-parse", "--show-toplevel")).toBe(dir);
  expect(git(root, "worktree", "list", "--porcelain").split("\n")).toContain("worktree " + dir);
  const session = slug + ":1";
  return {
    session,
    sessionId,
    slug,
    head: `started "${session}" (id "${sessionId}") in "Shop" (setting up); its task goes once it is ready.`,
  };
}

it("joins a held start within the caller’s deadline", { timeout: 45000 }, async () => {
  const agent = await startEngine();
  const first = await connect("writer");
  const second = await connect("writer");
  const impatient = await connect("writer");
  const start = tool("start_session", { ...task, wait: 60 });
  first.post(start);
  await agent.started(0, task.message);
  second.post(start);
  impatient.post(tool("start_session", { ...task, wait: 0 }));
  const prefix = "an identical call from you is already in flight; its result";
  expect(await impatient.text("expired join")).toBe(
    prefix + ' was not known when this call\'s wait ended.\n  -> list_sessions(started_by: "me")'
  );
  agent.release(0);
  const primary = await first.text("primary start");
  const joined = await second.text("joined start");
  expect(joined).toBe(prefix + ":\n" + primary);
  expect(primary.split("\n").slice(0, 2)).toEqual([checkout().head, "status: done"]);
  expect(primary).toContain(checked);
});

it("reuses an answered start unless the title changes", { timeout: 45000 }, async () => {
  const agent = await startEngine();
  agent.release(0);
  const start = { ...task, wait: 60 };
  const first = await call("writer", "start_session", start);
  expect(first).toContain(checked);

  const repeat = await call("writer", "start_session", start);
  const { session, sessionId, head } = checkout();
  expect(first).toContain(head);
  expect(repeat).toContain(
    `Nothing new was started. An identical start from you already made "${session}" (id "${sessionId}")`
  );
  const turns = db.prepare("SELECT session_id FROM turns").pluck();
  expect(turns.all()).toEqual([sessionId]);

  const title = "Second price audit";
  const second = await call("writer", "start_session", { ...start, title });
  expect(second).toContain(checked);
  await agent.started(1, task.message);
  const titles = db.prepare("SELECT title FROM workspaces ORDER BY title").pluck().all();
  expect(titles).toEqual([task.title, title]);
  expect(new Set(turns.all()).size).toBe(2);
});

it("wakes on turn end and records senders and stopper", { timeout: 45000 }, async () => {
  const agent = await startEngine();
  await approve("reviewer");
  const models = await call("writer", "list_models");
  expect(models).toContain("fixture");
  expect(models).not.toContain("states could not be read");
  expect(await call("writer", "start_session", { ...task, model: "unlisted" }, true)).toContain(
    "refused (invalid_input)"
  );
  const start = await call("writer", "start_session", { ...task, wait: 0 });
  await agent.started(0, task.message);
  const { session, sessionId, slug, head } = checkout();
  expect(start).toContain(head);
  expect(await call("reviewer", "list_sessions", { workspace: slug })).toContain("working");
  expect(await call("writer", "wait_for_sessions", { sessions: [session], wait: 0 })).toContain(
    "0 of 1 settled"
  );

  async function wake(index: number, name: string, words: string) {
    const watcher = await connect(name);
    const request = tool("wait_for_sessions", { sessions: [session], wait: 60 });
    const checkDisposal = await holdWait(() => watcher.post(request));
    agent.release(index);
    const result = await watcher.text("turn " + index + " end");
    checkDisposal();
    expect(result).toContain(`1 of 1 settled (until: any)\n- "${session}":\n  status: done`);
    expect(result).toContain(words);
  }
  await wake(0, "reviewer", checked);
  const first = await call("reviewer", "read_session", { session });
  expect(first).toContain('[assistant "writer"]\n  | Check the price.');
  expect(first).toContain("· Read");
  expect(first).toContain("[agent]\n  | Checked the price with fixture.\n— turn done");
  expect(await call("reviewer", "read_session", { session: sessionId })).toBe(first);
  expect(await call("writer", "read_session", { session })).toContain("[you]");
  const after = first.match(/\ncursor: "([^"]+)"/)?.[1];
  expect(after).toBeTruthy();
  const agentHarness = "codex-app-server";
  const input = { sessionId, content: "How much?", agentHarness, model } as const;
  await stage("person sends", query.runAsThisComputer(sendMessage, input));
  await agent.started(1, "How much?");
  await wake(1, "writer", price);
  const next = await call("reviewer", "read_session", { session, after });
  expect(next).toContain("[the person]\n  | How much?");
  expect(next).toContain(price);
  expect(next).not.toContain("Check the price");
  const cursor = next.match(/\ncursor: "([^"]+)"/)?.[1];
  expect(cursor).toBeTruthy();
  expect(cursor).not.toBe(after);

  await call("reviewer", "send_message", { session, message: "Check again.", wait: 0 });
  await agent.started(2, "Check again.");
  expect(await call("writer", "stop_sessions", { sessions: [session] })).toContain("stopped");
  const final = await call("reviewer", "read_session", { session });
  expect(final).toContain("[you]\n  | Check again.");
  expect(final).toContain('— turn cancelled by assistant "writer"');
  const userMessages =
    "SELECT origin FROM messages WHERE session_id=? AND role='user' ORDER BY seq";
  const senders = db.prepare(userMessages).pluck().all(sessionId);
  const parse = (value: unknown) => value && JSON.parse(String(value));
  expect(senders.map(parse)).toEqual([origin("writer"), null, origin("reviewer")]);
  const stops = "SELECT cancelled_by FROM turns WHERE session_id=? AND cancelled_by IS NOT NULL";
  const stopped = db.prepare(stops).pluck().all(sessionId);
  expect(stopped.map(parse)).toEqual([origin("writer")]);
});
