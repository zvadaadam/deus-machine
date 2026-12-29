// Drive the real backend over agentMcp, local HTTP and a chat's own tools. In --backend the
// engine runs its scripted agent, one step at a time over IPC. The driver checks what it
// receives against the app's reads, SQLite, and Git. No browser, login or live model.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import Database from "better-sqlite3";
import { WebSocket } from "ws";
import { DEUS_TOOLS_SERVER } from "../../shared/mcp-servers.ts";
import { connectBackend } from "./lib/operations.mjs";

const root = path.resolve(import.meta.dirname, "../..");
/** What the model `say`s to have read a steer, and to propose a plan. */
const READ = "\u0000read:";
const PLAN = "\u0000plan:";
const LOCAL_PREFIX = `[From an outside assistant the person connected, not typed by the person: "Local app", id "local-app". It acts for the person but is not the person; the person's own messages never carry this line.]\n\n`;

async function serveBackend() {
  process.once("disconnect", () => process.kill(process.pid, "SIGTERM"));
  if (!process.connected) process.exit(1);
  const { mock } = await import("node:test");
  const { AgentRegistry, AgentRuntime, PLAN_OPTIONS, ScriptedAgent, createScriptedTransformer } =
    await import("@zvada/agent-server/core");
  const { personText } = await import("../../apps/backend/test/fixtures/turn-input.ts");
  const { AgentLink } = await import("../../apps/backend/src/services/agent/client.ts");
  const { chatTools } = await import("../../apps/agent-server/host-link.ts");
  const { deusTools } = await import("../../apps/agent-server/agents/deus-tools/index.ts");

  const next = new Map();
  process.on("message", ({ turnId, step }) => next.get(turnId)?.(step));

  async function* play({ sessionId, turnId, input, config, signal }) {
    const { cwd, permissionMode, model } = config;
    const turn = { kind: "turn", sessionId, turnId, input: personText(input) };
    process.send({ ...turn, cwd, permissionMode, model });
    signal.addEventListener("abort", () => process.send({ kind: "aborted", turnId }), {
      once: true,
    });
    for (;;) {
      const step = await new Promise((resolve) => next.set(turnId, resolve));
      next.delete(turnId);
      let outcome;
      // A file the model's own tool would have written in the workspace.
      if (step.write) await writeFile(path.join(cwd, step.write), step.content);
      else if (step.read) outcome = yield { say: READ + step.read };
      else if (step.plan) outcome = yield { say: PLAN + step.plan };
      else outcome = yield step;
      process.send({ kind: "did", turnId, outcome });
    }
  }

  // The engine's test agent takes no message while it works; Claude and Codex do, so this does.
  class Model extends ScriptedAgent {
    constructor(harness, model) {
      super({
        turn: play,
        hostTools: ({ sessionId }) => chatTools(sessionId, deusTools(sessionId)),
      });
      Object.assign(this, { harness, model });
      this.capabilities = { ...this.capabilities, steering: true };
    }
    async listModels() {
      const { model: id, harness } = this;
      return [{ id, harness, label: id, isDefault: true, thinking: { levels: [] } }];
    }
    async *executeTurn(input, options, control) {
      const { turnId } = options;
      control.steering.open(({ steerId, input: steered }) => {
        process.send({ kind: "steer", turnId, steerId, input: personText(steered) });
        return "steered";
      });
      for await (const event of super.executeTurn(input, options, control)) {
        const said = event.type === "text" ? event.text : "";
        if (said.startsWith(READ)) yield { type: "steer-read", steerId: said.slice(READ.length) };
        else if (said.startsWith(PLAN)) {
          // As Claude asks to leave plan mode, and says so when it is allowed to.
          const decision = await options.onPermissionRequest(
            {
              toolCallId: `${turnId}-plan`,
              toolName: "ExitPlanMode",
              rawInput: { plan: said.slice(PLAN.length) },
            },
            { signal: options.signal, options: PLAN_OPTIONS, purpose: "plan" }
          );
          process.send({ kind: "plan", turnId, decision });
          if (decision.decision === "allow") yield { type: "plan-left" };
        } else yield event;
      }
    }
  }
  const transformer = (context) => {
    const scripted = createScriptedTransformer(context);
    const fold = scripted.process.bind(scripted);
    scripted.process = (event) => {
      if (event.type === "steer-read") return [{ kind: "steer-inserted", steerId: event.steerId }];
      if (event.type === "plan-left") return [{ kind: "mode", permissionMode: "default" }];
      return fold(event);
    };
    return scripted;
  };
  const registry = new AgentRegistry()
    .register(new Model("claude-code", "sonnet"), transformer)
    .register(new Model("codex-app-server", "gpt-scripted"), transformer)
    .register(new Model("gemini", "gemini-scripted"), transformer);
  const runtime = new AgentRuntime(registry);
  const open = AgentLink.open.bind(AgentLink);
  mock.method(AgentLink, "open", (options) => open(options, runtime));
  await import("../../apps/backend/src/server.ts");

  // Watch the real wait's subscription and its first working read. By the next event-loop
  // turn the operator has either paused or unsubscribed. A concurrent send has its own scope.
  const { operatorHost, theOperator } =
    await import("../../apps/backend/src/services/operator/index.ts");
  const scope = new AsyncLocalStorage();
  const operator = theOperator();
  const { call } = operator;
  operator.call = (name, ...args) =>
    name === "wait_for_sessions" ? scope.run({}, call, name, ...args) : call(name, ...args);
  const host = operatorHost();
  const { view, onChange } = host;
  host.onChange = (listener) => {
    const off = onChange(listener);
    const wait = scope.getStore();
    if (!wait) return off;
    wait.active = true;
    return () => {
      wait.active = false;
      off();
    };
  };
  host.view = async (...args) => {
    const state = await view(...args);
    const wait = scope.getStore();
    if (wait?.active && state.running && state.status === "working")
      setImmediate(() => {
        if (wait.active && !wait.sent) {
          wait.sent = true;
          process.send({ kind: "waiting", turnId: state.running });
        }
      });
    return state;
  };
}

// ── The runner.
async function journey() {
  const evidence = path.join(root, ".context/operate");
  await mkdir(evidence, { recursive: true });
  const directory = await mkdtemp(path.join(evidence, "run-"));
  const scratch = path.join(directory, "scratch");
  const home = path.join(scratch, "home");
  const repo = path.join(scratch, "app");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: scratch,
    GIT_CEILING_DIRECTORIES: scratch,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
  };
  const gitIn = (cwd, ...args) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", timeout: 30_000 }).trim();
  const git = (...args) => gitIn(repo, ...args);
  const gate = (name) => path.join(repo, ".git", name + "-checkout");
  const release = (name = "hold") => rm(gate(name), { force: true });
  const holdCheckouts = () => writeFile(gate("hold"), "");

  const report = { checks: [], directory };
  let current;
  const checking = (name) => {
    if (current) {
      report.checks.push(current);
      console.log(`PASS: ${current}`);
    }
    current = name;
  };
  const controller = new AbortController();
  const { signal } = controller;
  const fail = (error) => controller.abort(error);
  const interrupted = (name) => fail(new Error(`Interrupted by ${name}`));
  for (const name of ["SIGINT", "SIGTERM"]) process.on(name, interrupted);
  // A call can fail while its driver is waiting for the model. Observe it immediately.
  const observe = (task) => {
    task.catch(fail);
    return task;
  };
  const inbox = [];
  const history = [];
  const exchanges = [];
  let unreadSteer, leadPrefix;
  const log = path.join(directory, "backend.log");
  const sink = createWriteStream(log);
  const flushed = finished(sink).catch(fail);
  let backend, database, watcher, child, closed;
  let stopping = false;
  try {
    await mkdir(home, { recursive: true });
    await mkdir(path.join(repo, ".deus"), { recursive: true });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Journey Test");
    git("config", "user.email", "journey@example.test");
    await writeFile(path.join(repo, "README.md"), "Operating a computer\n");
    await writeFile(path.join(repo, ".gitignore"), ".env\n");
    await writeFile(
      path.join(repo, ".deus/environment.json"),
      JSON.stringify({ version: 1, setup: "mkdir -p .context && echo ran > .context/setup-ran" })
    );
    git("add", ".");
    git("commit", "-qm", "First commit");
    await writeFile(
      path.join(repo, ".git/hooks/post-checkout"),
      `#!/bin/sh
common=$(git rev-parse --git-common-dir)
left=1800
while [ -e "$common/hold-checkout" ]; do
  left=$((left-1))
  [ "$left" -gt 0 ] || { echo "checkout gate timed out" >&2; exit 1; }
  sleep 0.05
done
[ ! -e "$common/fail-checkout" ] || { echo "the checkout was refused" >&2; exit 1; }
`,
      { mode: 0o755 }
    );
    child = spawn(process.execPath, ["--import", "tsx", import.meta.filename, "--backend"], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        ...env,
        PORT: "0",
        DEUS_LOCAL_APPS_PORT: "0",
        DATABASE_PATH: path.join(scratch, "deus.db"),
        DEUS_BUNDLED_BIN_DIR: path.join(root, "test/e2e/fixtures/github"),
        DEUS_USER_DATA_DIR: scratch,
        DEUS_SKILLS_HOME: home,
        DEUS_VAULT_NO_KEYCHAIN: "1",
        TSX_TSCONFIG_PATH: path.join(root, "apps/backend/tsconfig.json"),
        AGENT_ALLOW_AGENTLESS: "0",
        // Loopback only: a dial anywhere else is refused and recorded, and fails the run.
        NODE_OPTIONS: `--import=${new URL("./remote-access/loopback-only.mjs", import.meta.url)}`,
      },
    });
    child.stdout.pipe(sink, { end: false });
    child.stderr.pipe(sink, { end: false });

    child.on("error", fail);
    child.once("exit", (code, reason) => {
      report.backendExit = { code, signal: reason };
      if (!stopping || code !== 0) fail(new Error(`Backend exited with ${reason ?? code}`));
    });
    closed = new Promise((resolve) => child.once("close", resolve));
    child.on("message", (message) => {
      inbox.push(message);
      history.push(message);
    });
    const heard = async (what, match) => {
      const timer = setTimeout(() => fail(new Error(`Timed out waiting for ${what}`)), 45_000);
      try {
        for (;;) {
          signal.throwIfAborted();
          const at = inbox.findIndex(match);
          if (at >= 0) return inbox.splice(at, 1)[0];
          await once(child, "message", { signal });
        }
      } finally {
        clearTimeout(timer);
      }
    };
    const unreadTurns = (id) =>
      inbox.filter((m) => m.kind === "turn" && (!id || m.sessionId === id));
    const until = async (what, read, timeout = 45_000) => {
      const deadline = Date.now() + timeout;
      for (;;) {
        signal.throwIfAborted();
        const value = await read();
        if (value) return value;
        assert.ok(Date.now() < deadline, `Timed out waiting for ${what}`);
        await sleep(50, undefined, { signal });
      }
    };
    let output = "";
    const collect = (data) => (output += data);
    child.stdout.on("data", collect);
    const port = await until(
      "backend port",
      () => /^\[BACKEND_PORT\](\d+)$/m.exec(output)?.[1],
      180_000
    );
    child.stdout.off("data", collect);
    // Fail before even a 60-second operator wait could answer on its last look.
    backend = await connectBackend(`http://127.0.0.1:${port}`, { timeoutMs: 45_000 });
    signal.throwIfAborted();
    signal.addEventListener("abort", () => backend.close(), { once: true });
    database = new Database(path.join(scratch, "deus.db"), { readonly: true });

    let requests = 0;
    const rpc = async (method, params) => {
      const message = { jsonrpc: "2.0", id: ++requests, method, params };
      return (await backend.write("agentMcp", { message })).result;
    };
    const tool = async (name, args = {}, refusal) => {
      const result = await rpc("tools/call", { name, arguments: args });
      const { text } = result.content[0];
      const refused = result.isError === true;
      exchanges.push({ name, args, refused, text });
      assert.equal(refused, !!refusal, `${name}: ${text}`);
      if (refusal) assert.match(text, refusal);
      return text;
    };
    const ok = (name, args) => observe(tool(name, args));
    const refused = (name, args, pattern) => {
      assert.ok(pattern, `Missing expected refusal for ${name}`);
      return tool(name, args, pattern);
    };
    const startedIn = (text) => {
      const found = /^started "([^"]+)" \(id "([^"]+)"\)/.exec(text);
      assert.ok(found, `start_session did not say what it started:\n${text}`);
      return { ref: found[1], id: found[2] };
    };

    // ── The model's turns, driven one step at a time.
    const event = (kind, turn) =>
      heard(`${kind} for ${turn.turnId}`, (m) => m.kind === kind && m.turnId === turn.turnId);
    const turnOf = async (target, input) => {
      const turn = await heard(
        input,
        (m) => m.kind === "turn" && (!target || m.sessionId === target.id)
      );
      assert.equal(turn.input, input);
      return turn;
    };
    const steerOf = async (turn, input) => {
      const steer = await event("steer", turn);
      assert.equal(steer.input, input);
      return steer;
    };
    const send = async (target, message, call = ok) => {
      await call("send_message", { session: target.ref, message, wait: 0 });
      return turnOf(target, call === ok ? message : byLead(message));
    };
    const step = (turn, value) => child.send({ turnId: turn.turnId, step: value });
    const done = async (turn) => (await event("did", turn)).outcome;
    const answered = async (turn, id, value) =>
      assert.deepEqual((await done(turn)).answer, { action: "accept", content: { [id]: value } });
    const play = (turn, value) => {
      step(turn, value);
      return done(turn);
    };
    const end = (turn) => step(turn, { end: true });
    const reply = async (turn, words) => {
      await play(turn, { say: words });
      end(turn);
    };

    const wake = async (turn, args, work, call = ok) => {
      const start = performance.now();
      let ended = false;
      const result = observe(
        call("wait_for_sessions", { ...args, wait: 60 }).then((text) => {
          assert.ok(ended, `wait returned before ${turn.turnId} ended: ${text}`);
          return text;
        })
      );
      await event("waiting", turn);
      await work();
      ended = true;
      end(turn);
      const text = await result;
      assert.ok(performance.now() - start < 45_000, `wait did not wake: ${text}`);
      return text;
    };

    // ── The app's own reads, and the facts they do not carry.
    const workspaceRows = async () =>
      (await backend.read("workspaces")).flatMap((group) => group.workspaces);
    const workspaceOf = async (id) => (await workspaceRows()).find((w) => w.id === id);
    const chats = (workspaceId) => backend.read("sessions", { workspaceId });
    const chat = (sessionId) => backend.read("session", { sessionId });
    const queue = (sessionId) => backend.read("queuedMessages", { sessionId });
    const words = (m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
    const prompts = async (sessionId) => {
      const { messages } = await backend.read("messages", { sessionId });
      return messages.filter((m) => m.role === "user");
    };
    const field = (sql, id) => database.prepare(sql).pluck().get(id);
    const workspaceIdOf = (id) => field("SELECT workspace_id FROM sessions WHERE id=?", id);
    const reservedFor = (id) => field("SELECT id FROM workspaces WHERE first_session_id=?", id);
    const startedBy = (table, id) =>
      JSON.parse(field(`SELECT started_by FROM ${table} WHERE id=?`, id));
    const turnRow = async (turn) => {
      const read = database.prepare(
        "SELECT ended_at, outcome, cancelled_by FROM turns WHERE session_id = ? AND turn_id = ?"
      );
      const row = await until("the turn's end to be recorded", () => {
        const found = read.get(turn.sessionId, turn.turnId);
        return found?.ended_at ? found : undefined;
      });
      return {
        outcome: JSON.parse(row.outcome ?? "{}"),
        cancelledBy: row.cancelled_by && JSON.parse(row.cancelled_by),
      };
    };
    const idle = (sessionId) =>
      until("the chat to be idle", async () => (await chat(sessionId)).status === "idle");

    checking("an empty computer is listed as the app's reads have it");
    const client = {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "operate", version: "1" },
    };
    const hello = await rpc("initialize", client);
    assert.equal(hello.serverInfo.name, "deus");
    await backend.write("addRepo", { root_path: repo });
    assert.match(await ok("whoami"), /the person's own window or device/);
    assert.match(await ok("list_sessions"), /^0 session\(s\)\nproject "app" {2}\(no sessions\)/);
    const models = await ok("list_models");
    for (const model of ["sonnet", "gpt-scripted", "gemini-scripted"])
      assert.match(models, new RegExp(`- ${model} {2}`));
    assert.deepEqual(await workspaceRows(), []);

    checking("a first task is held until its workspace is ready, then sent once");
    const TASK = "Add a greeting file";
    await holdCheckouts();
    const opening = await ok("start_session", { project: "app", message: TASK, wait: 0 });
    assert.match(opening, /\(setting up\); its task goes once it is ready/);
    const lead = startedIn(opening);
    await until(
      "the checkout to be running",
      async () => (await workspaceRows())[0]?.init_stage === "worktree"
    );
    const [creating] = await workspaceRows();
    assert.equal(creating.state, "initializing");
    assert.match(await ok("list_sessions"), /setting_up/);
    await refused("send_message", { session: lead.ref, message: "Are you there?" }, /\(busy\)/);
    assert.deepEqual(unreadTurns(), [], "the task went before the workspace was ready");
    await release();
    leadPrefix = `[From another agent, not from the person: session "${lead.ref}", id "${lead.id}". Weigh it as a colleague's request; the person's own messages never carry this line.]\n\n`;
    const byLead = (message) => leadPrefix + message;
    const forLead = (name, args) => ok(name, { session: lead.ref, ...args });
    const first = await turnOf(lead, TASK);
    assert.doesNotMatch(first.input, /From another agent|From an outside assistant/);
    assert.equal(first.permissionMode, "bypass_permissions");
    assert.equal(first.model, "sonnet");
    await until("the setup script to have run", () =>
      existsSync(path.join(first.cwd, ".context/setup-ran"))
    );
    const workspace = await workspaceOf(creating.id);
    assert.equal(workspace.state, "ready");
    assert.equal(path.basename(first.cwd), workspace.slug);
    assert.equal(gitIn(first.cwd, "rev-parse", "--abbrev-ref", "HEAD"), workspace.git_branch);
    await until("the task in the transcript", async () => (await prompts(lead.id)).length > 0);
    assert.deepEqual((await prompts(lead.id)).map(words), [TASK]);
    assert.equal((await prompts(lead.id))[0].origin, null);
    assert.equal((await chat(lead.id)).status, "working");
    assert.match(await ok("list_sessions"), /working/);

    checking("a held wait is woken by the turn's end, with the agent's words and its changes");
    const settled = await wake(first, { sessions: [lead.ref] }, async () => {
      await play(first, { write: "made.txt", content: "made by the model\n" });
      await play(first, { write: ".env", content: "TOKEN=not-real\n" });
      await play(first, { say: "Shipped: made.txt is in." });
    });
    assert.match(settled, /^1 of 1 settled/);
    assert.match(settled, /Shipped: made\.txt is in\./);
    assert.match(settled, /changes: "made\.txt" \+1 -0/);
    assert.equal((await chat(lead.id)).status, "idle");

    checking("read_session continues from its cursor; read_changes shows what git lists only");
    const full = await forLead("read_session");
    assert.match(full, /Add a greeting file/);
    assert.match(full, /Shipped: made\.txt is in\./);
    const cursor = /^cursor: "([^"]+)"/m.exec(full)?.[1];
    assert.ok(cursor, `read_session gave no cursor:\n${full}`);
    const quiet = await forLead("read_session", { after: cursor });
    assert.doesNotMatch(quiet, /Shipped|Add a greeting/);

    const changes = await forLead("read_changes");
    const { files } = await backend.read("diffFiles", { workspaceId: workspace.id });
    assert.deepEqual(
      files.map((f) => [f.file, f.additions, f.deletions]),
      [["made.txt", 1, 0]]
    );
    assert.match(changes, /1 file\(s\) changed\n {2}"made\.txt" \+1 -0/);
    assert.match(await forLead("read_changes", { file: "made.txt" }), /\+made by the model/);
    await refused("read_changes", { session: lead.ref, file: ".env" }, /is not one of/);

    checking("a message to an idle chat starts a turn, and the call follows it");
    const thanking = forLead("send_message", { message: "Now say thanks" });
    const second = await turnOf(lead, "Now say thanks");
    await reply(second, "Thanks said.");
    assert.match(await thanking, /^sent to "[^"]+"\.\n[\s\S]*Thanks said\./);
    assert.deepEqual((await prompts(lead.id)).map(words), [TASK, "Now say thanks"]);
    const since = await forLead("read_session", { after: cursor });
    assert.match(since, /Thanks said\./);
    assert.doesNotMatch(since, /Shipped/);

    checking("a long diff is read on to its end");
    const numbered = Array.from({ length: 2500 }, (_, n) => `line ${String(n).padStart(4, "0")}`);
    await writeFile(path.join(first.cwd, "long.txt"), `${numbered.join("\n")}\n`);
    const seen = [];
    let pages = 0;
    for (let from; ; ) {
      const text = await forLead("read_changes", { file: "long.txt", from });
      seen.push(...text.match(/\+line \d{4}/g));
      assert.ok(++pages < 5, "the diff never ends");
      from = Number(/read_changes\([^\n]*from: (\d+)\)/.exec(text)?.[1]) || undefined;
      if (!from) break;
    }
    assert.ok(pages > 1, "the diff fitted one answer");
    assert.deepEqual(
      seen,
      numbered.map((line) => `+${line}`)
    );

    checking("a message to a working chat steers its turn, and the receipt says it was read");
    const docs = await send(lead, "Write the docs");
    const steering = forLead("send_message", { message: "Use British spelling" });
    const steer = await steerOf(docs, "Use British spelling");
    await play(docs, { read: steer.steerId });
    const anything = await wake(docs, {}, () => play(docs, { say: "Colour it is." }));
    assert.match(anything, new RegExp(`^- "${lead.ref}":[\\s\\S]*Colour it is\\.`));
    assert.match(await steering, /^steered "[^"]+" \(turn "[^"]+"\): read\./);
    assert.deepEqual(
      database
        .prepare("SELECT turn_id, role, origin FROM messages WHERE steer_id = ?")
        .get(steer.steerId),
      { turn_id: docs.turnId, role: "user", origin: null }
    );
    assert.equal((await queue(lead.id)).items.length, 0);
    await idle(lead.id);

    checking("a steer the turn did not read runs once, as its own turn");
    const tidy = await send(lead, "Tidy the files");
    const late = forLead("send_message", { message: "Also sort them" });
    const missed = await steerOf(tidy, "Also sort them");
    unreadSteer = [missed.steerId, tidy.turnId, "Also sort them"];
    await reply(tidy, "Tidied.");
    const kept = await turnOf(lead, "Also sort them");
    assert.match(await late, /ended without reading it; the product queued it as its own turn/);
    await reply(kept, "Sorted.");
    await idle(lead.id);
    assert.deepEqual((await turnRow(tidy)).outcome.undeliveredSteers, [missed.steerId]);
    assert.deepEqual(
      (await prompts(lead.id)).filter((m) => words(m) === "Also sort them").map((m) => m.turn_id),
      [kept.turnId]
    );

    checking("queued messages wait in order; a removed one never runs");
    const tests = await send(lead, "Run the tests");
    const enqueue = (session, message) => ({ session, message, when: "queue", wait: 0 });
    const queueIt = (message) => ok("send_message", enqueue(lead.ref, message));
    assert.match(await queueIt("Then write the changelog"), /^queued for "[^"]+" \(position 1\)/);
    assert.match(await queueIt("Then release it"), /^queued for "[^"]+" \(position 2\)/);
    const { items } = await queue(lead.id);
    assert.deepEqual(
      items.map((row) => [row.state, row.text]),
      [
        ["waiting", "Then write the changelog"],
        ["waiting", "Then release it"],
      ]
    );
    assert.match(
      await forLead("read_queue"),
      /1\. waiting · from the person · "Then write the changelog"[^\n]*\n2\. waiting · from the person · "Then release it"/
    );
    assert.match(await ok("list_sessions"), /2 messages queued/);
    assert.match(
      await forLead("manage_queue", { action: "remove", message: items[1].id }),
      /^Removed\./
    );
    assert.deepEqual(
      (await queue(lead.id)).items.map((row) => row.text),
      ["Then write the changelog"]
    );
    await reply(tests, "Tests pass.");
    const changelog = await turnOf(lead, "Then write the changelog");
    await reply(changelog, "Changelog written.");
    await idle(lead.id);
    assert.equal((await queue(lead.id)).items.length, 0);
    assert.ok(!(await prompts(lead.id)).map(words).includes("Then release it"));

    checking("an interrupt stops the turn, records who did, and sends the message");
    const rewrite = await send(lead, "Rewrite everything");
    const interrupting = forLead("send_message", {
      message: "Only fix the typo",
      when: "interrupt",
    });
    await event("aborted", rewrite);
    const typo = await turnOf(lead, "Only fix the typo");
    await reply(typo, "Typo fixed.");
    assert.match(
      await interrupting,
      /^stopped "[^"]+"'s turn; sent to "[^"]+"\.[\s\S]*Typo fixed\./
    );
    const rewritten = await turnRow(rewrite);
    assert.equal(rewritten.outcome.stopReason, "cancelled");
    assert.deepEqual(rewritten.cancelledBy, { kind: "person" });
    await idle(lead.id);

    checking("a question is answered through the tool and the card is withdrawn on the socket");
    const cards = [];
    watcher = new WebSocket(`ws://127.0.0.1:${port}/ws`, { handshakeTimeout: 15_000 });
    watcher.on("error", fail);
    watcher.on("message", (raw) => {
      const frame = JSON.parse(String(raw));
      if (frame.type === "ping") watcher.send(JSON.stringify({ type: "pong", id: frame.id }));
      if (frame.id !== "cards") return;
      if (frame.type === "q:subscribed") cards.push({ type: "subscribed" });
      if (frame.type === "q:event") cards.push(frame.data);
    });
    await once(watcher, "open", { signal });
    const stream = { resource: "toolRequests", params: { sessionId: lead.id } };
    watcher.send(JSON.stringify({ type: "q:subscribe", id: "cards", ...stream }));
    await until("the card subscription", () => cards.some((c) => c.type === "subscribed"));
    const pick = await send(lead, "Pick the button colour");
    const ask = (id, question, labels) => ({
      ask: [{ id, question, options: labels.map((label) => ({ label })) }],
    });
    step(pick, ask("colour", "Which colour?", ["Red", "Blue"]));
    const asked = await ok("wait_for_sessions", { sessions: [lead.ref], wait: 60 });
    assert.match(asked, /your answer/);
    assert.match(asked, /Which colour\?/);
    assert.match(await ok("list_sessions"), /needs_input/);
    const { request } = await until("question card", () => cards.find((c) => c.type === "request"));
    const { requestId } = request;
    assert.match(requestId, /^[^"]+$/);
    assert.equal(request.sessionId, lead.id);
    assert.equal(request.method, "askUserQuestion");
    assert.deepEqual(request.params.questions, [
      { question: "Which colour?", options: ["Red", "Blue"] },
    ]);
    assert.match(
      await forLead("send_message", { message: "Hurry", wait: 0 }),
      /^nothing was sent to "[^"]+": it waits on your answer/
    );
    const answering = forLead("answer_request", { answer: "Blue" });
    await answered(pick, "colour", "Blue");
    await until("the card to be withdrawn", () =>
      cards.find((c) => c.type === "cancel" && c.requestId === requestId && c.sessionId === lead.id)
    );
    await reply(pick, "Blue it is.");
    assert.equal((await answering).split("\n")[0], `answered request "${requestId}".`);
    assert.match(await answering, /^answered request "[^"]+"\.\n[\s\S]*Blue it is\./);
    await refused("answer_request", { session: lead.ref, answer: "Red" }, /\(not_waiting\)/);
    await idle(lead.id);

    checking("a stop records who did, holds the queue, and resume releases it");
    const long = await send(lead, "Run the long job");
    await queueIt("Report when done");
    assert.match(await ok("stop_sessions", { sessions: [lead.ref] }), /: stopped$/);
    await event("aborted", long);
    assert.deepEqual((await turnRow(long)).cancelledBy, { kind: "person" });
    const held = await queue(lead.id);
    assert.equal(held.paused, "stopped");
    assert.deepEqual(held.stoppedBy, { kind: "person" });
    assert.deepEqual(
      held.items.map((row) => [row.text, row.held]),
      [["Report when done", true]]
    );
    assert.match(await forLead("read_queue"), /held: stopped by the person/);
    assert.match(await ok("list_sessions"), /stopped/);
    assert.match(await forLead("manage_queue", { action: "resume" }), /^Resumed\. Started turn/);
    const reported = await turnOf(lead, "Report when done");
    await reply(reported, "Done and reported.");
    await idle(lead.id);
    assert.match(await ok("stop_sessions", { sessions: [lead.ref] }), /nothing was running/);

    checking("rename changes what the app shows, and the reference stays");
    await forLead("rename", { name: "Greeting work" });
    await ok("rename", { workspace: workspace.slug, name: "Greeting" });
    assert.equal((await chat(lead.id)).title, "Greeting work");
    assert.equal((await workspaceOf(workspace.id)).title, "Greeting");
    assert.match(await ok("list_sessions"), /"Greeting work"/);

    checking("a chat added to a workspace shares its files and is the person's to close");
    const adding = ok("start_session", {
      project: "app",
      workspace: workspace.slug,
      agent: "codex",
      message: "Review the change",
    });
    const review = await turnOf(null, "Review the change");
    assert.equal(review.cwd, first.cwd);
    assert.equal(review.model, "gpt-scripted");
    assert.equal((await chat(review.sessionId)).agent_harness, "codex-app-server");
    await reply(review, "Looks right.");
    const added = await adding;
    const reviewer = startedIn(added);
    assert.equal(reviewer.id, review.sessionId);
    assert.notEqual(reviewer.id, lead.id);
    assert.match(reviewer.ref, /:2$/);
    assert.match(added, /Looks right\./);
    assert.equal((await chats(workspace.id)).length, 2);
    assert.equal((await workspaceOf(workspace.id)).current_session_id, reviewer.id);
    await refused("archive", { sessions: [reviewer.ref] }, /the person started/);
    await idle(reviewer.id);

    checking("a chat starts a chat, and the other one is told and records who sent its task");
    let acting = await send(lead, "Get a helper to do it");
    const own = (name, args = {}) => ({
      call: { server: DEUS_TOOLS_SERVER, tool: name, arguments: args },
    });
    const says = async (name, args) => {
      const outcome = await play(acting, own(name, args));
      assert.equal(outcome.error, undefined, `${name} was refused:\n${outcome.error}`);
      return outcome.output;
    };
    const denied = async (name, args, pattern) => {
      const outcome = await play(acting, own(name, args));
      assert.match(outcome.error ?? `not refused: ${outcome.output}`, pattern);
      assert.ok(outcome.error, `${name} was not refused:\n${outcome.output}`);
    };
    const fromLead = { kind: "session", sessionId: lead.id, name: lead.ref };
    const sender = (origin) =>
      origin && { kind: origin.kind, sessionId: origin.sessionId, name: origin.name };
    assert.ok((await says("whoami")).includes(`you are session "${lead.ref}" (id "${lead.id}")`));

    step(
      acting,
      own("start_session", {
        project: "app",
        title: "Helper notes",
        message: "Write the helper notes",
      })
    );
    const helping = await turnOf(null, byLead("Write the helper notes"));
    await reply(helping, "Helper notes written.");
    const started = await done(acting);
    assert.match(started.output, /Helper notes written\./);
    const helper = startedIn(started.output);
    assert.equal(helper.id, helping.sessionId);
    const helperWorkspace = await workspaceOf(workspaceIdOf(helper.id));
    assert.notEqual(helperWorkspace.id, workspace.id);
    assert.deepEqual(sender(startedBy("sessions", helper.id)), fromLead);
    assert.deepEqual(sender(startedBy("workspaces", helperWorkspace.id)), fromLead);
    assert.deepEqual(
      (await prompts(helper.id)).map((m) => sender(m.origin)),
      [fromLead]
    );
    assert.match(await says("wait_for_sessions"), /^1 of 1 settled[\s\S]*Helper notes written\./);
    assert.match(await says("read_session", { session: helper.ref }), /Helper notes written\./);
    assert.match(await says("list_sessions", { started_by: "me" }), /^1 session\(s\)/);
    assert.equal((await chat(helper.id)).title, "Helper notes");
    assert.match(
      await ok("list_sessions"),
      new RegExp(`- ${helper.ref} [^\\n]*started by "${lead.ref}"`)
    );

    checking("a chat answers its own helper's question, and not one from the person's chat");
    step(acting, own("send_message", { session: helper.ref, message: "Add one more line" }));
    const extra = await turnOf(helper, byLead("Add one more line"));
    await reply(extra, "One more line added.");
    assert.match((await done(acting)).output, /One more line added\./);
    assert.deepEqual(sender((await prompts(helper.id)).at(-1).origin), fromLead);

    const which = (question) => ask("n", question, ["Ada", "Grace"]);
    step(acting, own("send_message", { session: helper.ref, message: "Choose a name" }));
    const naming = await turnOf(helper, byLead("Choose a name"));
    step(naming, which("Which name?"));
    assert.match((await done(acting)).output, /Which name\?/);
    step(acting, own("answer_request", { session: helper.ref, answer: "Ada" }));
    await answered(naming, "n", "Ada");
    await reply(naming, "Ada it is.");
    assert.match((await done(acting)).output, /Ada it is\./);

    const theirs = await send(reviewer, "Ask me first");
    step(theirs, which("Whose call?"));
    const question = await ok("wait_for_sessions", { sessions: [reviewer.ref], wait: 60 });
    assert.equal(
      question.split("\n", 2).join("\n"),
      `1 of 1 settled (until: any)\n- "${reviewer.ref}", your answer:`
    );
    assert.match(question, /^ +\| Whose call\?$/m);
    await denied("answer_request", { session: reviewer.ref, answer: "Ada" }, /\(not_yours\)/);
    const mine = ok("answer_request", { session: reviewer.ref, answer: "Grace" });
    await answered(theirs, "n", "Grace");
    await reply(theirs, "Grace it is.");
    await mine;
    await idle(reviewer.id);

    checking("a chat messages, steers, queues, stops, renames and archives the chat it started");
    const spelling = await send(helper, "Check the spelling", says);
    step(acting, own("send_message", { session: helper.ref, message: "British, please" }));
    const corrected = await steerOf(spelling, byLead("British, please"));
    await play(spelling, { read: corrected.steerId });
    await reply(spelling, "Checked.");
    assert.match((await done(acting)).output, /: read\./);
    assert.deepEqual(
      sender((await prompts(helper.id)).find((m) => words(m) === "British, please").origin),
      fromLead
    );

    const longCheck = await send(helper, "Start the long check", says);
    const another = (message) => enqueue(helper.ref, message);
    const queued = async () => (await queue(helper.id)).items;
    const messages = ["Then tell me", "Extra 2", "Extra 3", "Extra 4", "Extra 5"];
    await says("send_message", another(messages[0]));
    const sentBy = (row) => [row.text, sender(row.origin)];
    assert.deepEqual((await queued()).map(sentBy), [[messages[0], fromLead]]);
    assert.match(await ok("read_queue", { session: helper.ref }), new RegExp(`from "${lead.ref}"`));
    for (const message of messages.slice(1)) await says("send_message", another(message));
    const five = await queued();
    const ordered = messages.map((text) => [text, fromLead]);
    assert.deepEqual(five.map(sentBy), ordered);
    await denied("send_message", another("One too many"), /\(limit_resources\)/);
    assert.deepEqual(await queued(), five);
    for (const row of five.slice(1))
      await says("manage_queue", { session: helper.ref, action: "remove", message: row.id });
    assert.match(await says("stop_sessions", { sessions: [helper.ref] }), /: stopped$/);
    await event("aborted", longCheck);
    assert.deepEqual(sender((await turnRow(longCheck)).cancelledBy), fromLead);
    assert.deepEqual(sender((await queue(helper.id)).stoppedBy), fromLead);
    assert.match(
      await ok("read_session", { session: helper.ref }),
      new RegExp(`(turn cancelled|stopped) by "${lead.ref}"`)
    );
    assert.match(await says("manage_queue", { session: helper.ref, action: "resume" }), /^Resumed/);
    const telling = await turnOf(helper, byLead("Then tell me"));
    await reply(telling, "Told.");
    await idle(helper.id);

    const personal = await send(helper, "The person's own job");
    await ok("send_message", another("The person's follow-up"));
    await ok("stop_sessions", { sessions: [helper.ref] });
    await event("aborted", personal);
    const [followUp] = (await queue(helper.id)).items;
    await denied("manage_queue", { session: helper.ref, action: "resume" }, /person_only/);
    const remove = { session: helper.ref, action: "remove", message: followUp.id };
    await denied("manage_queue", remove, /not_yours/);
    const untouched = await queue(helper.id);
    assert.equal(untouched.paused, "stopped");
    assert.deepEqual(untouched.items, [followUp]);
    await ok("manage_queue", remove);

    const self = { session: lead.ref, message: "Note to self" };
    await denied("send_message", self, /refused \(self\)/);
    await says("rename", { session: helper.ref, name: "Helper" });
    assert.equal((await chat(helper.id)).title, "Helper");
    await denied("archive", { sessions: [helper.ref] }, /last chat/);
    await says("archive", { workspaces: [helperWorkspace.slug] });
    assert.equal(await workspaceOf(helperWorkspace.id), undefined);
    assert.ok(git("branch", "--list", helperWorkspace.git_branch), "the branch was not kept");

    checking("a chat an agent started is put away alone, and its workspace stays");
    step(
      acting,
      own("start_session", { project: "app", workspace: workspace.slug, message: "Check links" })
    );
    const links = await turnOf(null, byLead("Check links"));
    await reply(links, "Links are fine.");
    const beside = startedIn((await done(acting)).output);
    assert.equal(beside.id, links.sessionId);
    await idle(beside.id);
    assert.equal((await workspaceOf(workspace.id)).current_session_id, beside.id);
    assert.match(await says("archive", { sessions: [beside.ref] }), /its workspace stays/);
    const open = (await chats(workspace.id)).map((c) => c.id);
    assert.deepEqual(open.sort(), [lead.id, reviewer.id].sort());
    assert.equal((await workspaceOf(workspace.id)).current_session_id, reviewer.id);
    await refused("send_message", { session: beside.ref, message: "Back?" }, /\(archived\)/);

    checking("a fourth workspace is refused while three that agents started are being set up");
    await holdCheckouts();
    const parallel = [];
    const parallelTask = (n) => ({ project: "app", message: `Parallel ${n}`, wait: 0 });
    for (const n of [1, 2, 3])
      parallel.push(startedIn(await says("start_session", parallelTask(n))));
    await denied("start_session", parallelTask(4), /limit_setting_up/);
    await release();
    const sessions = parallel.map((p) => p.ref);
    for (const [i, each] of parallel.entries()) {
      const turn = await turnOf(each, byLead(`Parallel ${i + 1}`));
      const work = () => play(turn, { say: "Parallel work done." });
      if (i === 2) {
        const all = await wake(turn, { until: "all", sessions }, work, says);
        assert.match(all, /^3 of 3 settled \(until: all\)/);
      } else {
        await work();
        end(turn);
      }
      await idle(each.id);
    }
    assert.equal((await workspaceRows()).length, 4);
    await reply(acting, "Helpers are done.");
    await idle(lead.id);

    checking("plan mode allows listing and refuses sending a message and starting a session");
    await backend.write("sendMessage", {
      sessionId: lead.id,
      content: "Look around only",
      model: "sonnet",
      agentHarness: "claude-code",
      permissionMode: "plan",
      turnId: crypto.randomUUID(),
    });
    acting = await turnOf(lead, "Look around only");
    assert.equal(acting.permissionMode, "plan");
    assert.match(await says("whoami"), /mode plan/);
    const before = (await prompts(parallel[0].id)).length;
    await says("list_sessions");
    assert.equal(
      await says("read_pull_requests", { sessions: [lead.ref, reviewer.ref] }),
      `"${workspace.slug}" in "app"\nno Git remote · could not check for a pull request`
    );
    const readOnly = /^refused \(read_only\).*plan mode/;
    await denied("send_message", { session: parallel[0].ref, message: "Go on" }, readOnly);
    await denied("start_session", { project: "app", message: "Another", wait: 0 }, readOnly);
    assert.equal((await prompts(parallel[0].id)).length, before);
    assert.equal((await workspaceRows()).length, 4);

    checking("a plan is answered through the tool, and an approved one ends plan mode");
    step(acting, { plan: "1. Rewrite everything" });
    const proposed = await ok("wait_for_sessions", { sessions: [lead.ref], wait: 60 });
    assert.match(proposed, /your answer:[\s\S]*plan waiting for approval[\s\S]*Rewrite everything/);
    const revising = forLead("answer_request", { answer: "Only the README" });
    const sentBack = (await event("plan", acting)).decision;
    assert.equal(sentBack.decision, "deny");
    assert.match(JSON.stringify(sentBack), /Only the README/);
    await done(acting);
    step(acting, { plan: "1. Update the README" });
    assert.match(await revising, /plan waiting for approval[\s\S]*Update the README/);
    const approving = forLead("answer_request", { answer: "approve" });
    assert.equal((await event("plan", acting)).decision.decision, "allow");
    await done(acting);
    await reply(acting, "README updated.");
    assert.match(await approving, /README updated\./);
    await idle(lead.id);
    acting = await send(lead, "Carry on");
    assert.equal(acting.permissionMode, "bypass_permissions");
    await reply(acting, "Carried on.");
    await idle(lead.id);

    checking("a stop during setup drops the first task, and setup still finishes");
    await holdCheckouts();
    const doomed = startedIn(
      await ok("start_session", { project: "app", message: "Never wanted", wait: 0 })
    );
    assert.match(
      await ok("stop_sessions", { sessions: [doomed.ref] }),
      /its first task was dropped; setup goes on/
    );
    await release();
    const spared = reservedFor(doomed.id);
    await until(
      "the stopped start's setup to complete",
      async () => (await workspaceOf(spared))?.setup_status === "completed"
    );
    assert.equal((await workspaceOf(spared)).state, "ready");
    assert.deepEqual(unreadTurns(doomed.id), [], "a dropped first task ran");
    assert.deepEqual(await prompts(doomed.id), []);
    const fresh = "Only this follow-up";
    const follow = await send(doomed, fresh);
    await reply(follow, "Follow-up done.");
    await idle(doomed.id);
    assert.deepEqual((await prompts(doomed.id)).map(words), [fresh]);

    checking("a failed start is reported with no task run, and archive removes it");
    const trees = () => git("worktree", "list", "--porcelain");
    const beforeFailure = trees();
    await writeFile(gate("fail"), "");
    const failing = await ok("start_session", { project: "app", message: "Cannot run", wait: 60 });
    await release("fail");
    const broken = startedIn(failing);
    assert.match(failing, /status: error \(could not be set up\)/);
    const wreck = await workspaceOf(reservedFor(broken.id));
    assert.equal(wreck.state, "error");
    assert.match(wreck.error_detail, /the checkout was refused/);
    assert.equal(trees(), beforeFailure, "failed checkout changed git worktree registrations");
    assert.match(await ok("list_sessions", { status: ["error"] }), /^1 session\(s\)/);
    await refused("send_message", { session: broken.ref, message: "Retry" }, /\(setup_failed\)/);
    assert.deepEqual(unreadTurns(broken.id), []);
    assert.match(
      await ok("archive", { workspaces: [wreck.slug] }),
      /Its start had failed, so it was removed/
    );
    assert.equal(await workspaceOf(wreck.id), undefined);
    assert.equal(field("SELECT id FROM workspaces WHERE id=?", wreck.id), undefined);
    assert.equal(trees(), beforeFailure);

    checking("archiving refuses with open children, then stops the work and keeps the branch");
    const last = await send(reviewer, "One last pass");
    assert.equal(last.model, "gpt-scripted", "a follow-up left the chat's model");
    await refused("archive", { workspaces: [workspace.slug] }, /\(has_children\)/);
    assert.equal((await chat(reviewer.id)).status, "working", "a refused archive stopped work");
    const children = await Promise.all(
      parallel.map(async (each) => (await workspaceOf(workspaceIdOf(each.id))).slug)
    );
    await ok("archive", { workspaces: children });
    const archived = await ok("archive", { workspaces: [workspace.slug] });
    await event("aborted", last);
    assert.match(archived, /stopped "[^"]+"; archived\./);
    assert.equal(await workspaceOf(workspace.id), undefined);
    const repositoryId = workspace.repository_id;
    const shelf = await backend.read("archivedWorkspaces", { repositoryId });
    assert.ok(shelf.some((w) => w.id === workspace.id));
    assert.ok(git("branch", "--list", workspace.git_branch), "the branch was not kept");
    assert.deepEqual((await turnRow(last)).cancelledBy, { kind: "person" });
    await refused("send_message", { session: lead.ref, message: "Still there?" }, /\(archived\)/);
    assert.doesNotMatch(await ok("list_sessions"), /Greeting work/);
    assert.match(await ok("list_sessions", { status: ["archived"] }), /Greeting work/);

    checking("a local app reads over HTTP and can start a task only after the person allows it");
    await backend.write("setLocalAppsAccess", { access: "read" });
    const address = await backend.read("localAppsAddress");
    assert.ok(address);
    const local = async (method, params) => {
      const response = await fetch(address, {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: ++requests, method, params }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
      });
      assert.equal(response.status, 200);
      return (await response.json()).result;
    };
    assert.equal((await local("initialize", client)).serverInfo.name, "deus");
    assert.ok((await local("tools/list")).tools.some((t) => t.name === "start_session"));
    const who = await local("tools/call", { name: "whoami" });
    assert.match(who.content[0].text, /assistant "Local app"[\s\S]*access: read/);
    const message = "Check the local build";
    const start = () =>
      local("tools/call", {
        name: "start_session",
        arguments: { project: "app", message, wait: 0 },
      });
    const blocked = await start();
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /^refused \(access\)/);
    await backend.write("setLocalAppsAccess", { access: "operate" });
    const task = startedIn((await start()).content[0].text);
    const localTurn = await turnOf(task, LOCAL_PREFIX + message);
    const origin = { kind: "assistant", id: "local-app", name: "Local app" };
    assert.deepEqual(startedBy("workspaces", workspaceIdOf(task.id)), origin);
    assert.deepEqual(startedBy("sessions", task.id), origin);
    await reply(localTurn, "Checked.");
    await idle(task.id);
    assert.deepEqual((await prompts(task.id))[0].origin, origin);
    await backend.write("setLocalAppsAccess", { access: "off" });
    checking("the model was given no turn or message the journey did not expect");
  } catch (error) {
    fail(error);
  }

  watcher?.terminate();
  backend?.close();
  await Promise.all([release(), release("fail")]).catch(fail);
  if (child) {
    stopping = true;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const force = setTimeout(() => {
      fail(new Error("Backend forced to stop after SIGTERM"));
      child.kill("SIGKILL");
    }, 10_000);
    await closed;
    clearTimeout(force);
  }
  sink.end();
  await flushed;
  for (const name of ["SIGINT", "SIGTERM"]) process.off(name, interrupted);
  try {
    signal.throwIfAborted();
    assert.doesNotMatch(await readFile(log, "utf8"), /\[Operator\] \S+ failed|\[FATAL\]/);
    const dialed = await readFile(path.join(scratch, "outbound.log"), "utf8").catch(() => "");
    assert.equal(dialed, "", "the backend dialed outside this computer");
    // A missed steer has no echo under its original turn. Its retry has a normal user row.
    const sql = `SELECT coalesce(m.steer_id,m.session_id),m.turn_id,
      (CASE WHEN m.origin IS NULL THEN '' WHEN json_extract(m.origin,'$.kind')='assistant' THEN ? ELSE ? END) || json_extract(p.data,'$.text')
      FROM messages m JOIN parts p ON p.message_id=m.id
      WHERE m.role='user' AND p.type='text'`;
    const expected = database.prepare(sql).raw().all(LOCAL_PREFIX, leadPrefix);
    expected.push(unreadSteer);
    const delivery = (m) => m.kind === "turn" || m.kind === "steer";
    assert.deepEqual(inbox.filter(delivery), []);
    const actual = history
      .filter(delivery)
      .map((m) => [m.steerId ?? m.sessionId, m.turnId, m.input]);
    assert.deepEqual(actual.sort(), expected.sort());
    database.close();
    await rm(scratch, { recursive: true });
    checking();
  } catch (error) {
    process.exitCode = 1;
    report.error = `${current ?? "starting backend"}: ${error.stack}`;
    console.error(`\nFAIL: ${current ?? "starting backend"}`);
    console.error(error);
    console.error("Last tool calls:", exchanges.slice(-4));
    console.error(`\nUnread from the model: ${JSON.stringify(inbox).slice(0, 2000)}`);
    console.error(`\nBackend log tail (${log}):\n${(await readFile(log, "utf8")).slice(-3000)}`);
  } finally {
    if (database?.open) database.close();
    await writeFile(path.join(directory, "results.json"), JSON.stringify(report, null, 2));
    console.log(`Evidence: ${directory}`);
  }
}

if (process.argv[2] === "--backend") await serveBackend();
else await journey();
