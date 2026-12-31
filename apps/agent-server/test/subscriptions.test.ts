// Exercise the real Deus host link, runtime and Codex adapter. Both the choice
// of account and the app-server on the other end of the connection are fixtures.
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { AgentServerClient } from "@zvada/agent-server/client";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  AgentRegistry,
  AgentRuntime,
  CodexAppServerAgent,
  CollectingSink,
  createCodexAppServerTransformer,
  type CredentialSource,
  type CodexConnection,
  type CodexNotification,
} from "@zvada/agent-server/core";
import { heldCredential, setHost } from "../host-link";

class Codex implements CodexConnection {
  closed = false;
  exitError = undefined;
  account?: string;
  started = false;
  resumed?: string;
  handler?: Parameters<CodexConnection["setRequestHandler"]>[0];
  private listeners = new Set<(event: CodexNotification) => void>();
  private closers = new Set<() => void>();

  constructor(
    public thread: string,
    private readonly login?: string
  ) {}
  async initialize() {}
  setRequestHandler(handler: typeof this.handler) {
    this.handler = handler;
  }
  onNotification(handler: (event: CodexNotification) => void) {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }
  onClose(handler: () => void) {
    this.closers.add(handler);
    return () => this.closers.delete(handler);
  }
  close() {
    this.closed = true;
    for (const handler of this.closers) handler();
  }
  async closeAndWait() {
    this.close();
    return true;
  }
  send(method: string, params: Record<string, unknown>) {
    for (const listener of this.listeners) listener({ method, params });
  }
  async request(method: string, params: Record<string, unknown>) {
    switch (method) {
      case "getAuthStatus": {
        if (!this.login) throw new Error("Unselected login");
        const claims = { "https://api.openai.com/auth": { chatgpt_account_id: this.login } };
        return {
          authMethod: "chatgpt",
          authToken: `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`,
        };
      }
      case "config/batchWrite":
        return { status: "ok", overriddenMetadata: null };
      case "config/mcpServer/reload":
        return {};
      case "config/read":
        return { config: { mcp_servers: {} } };
      case "account/login/start":
        this.account = String(params.chatgptAccountId);
        return { type: "chatgptAuthTokens" };
      case "thread/resume":
        this.resumed = this.thread = String(params.threadId);
        return { thread: { id: this.thread } };
      case "thread/start":
        return { thread: { id: this.thread } };
      case "turn/start":
        this.started = true;
        this.send("turn/started", { threadId: this.thread, turn: { id: "native" } });
        return {};
      default:
        throw new Error(`Unexpected Codex method ${method}`);
    }
  }

  finish(failed = false) {
    const error = { message: "Quota exhausted", codexErrorInfo: "usageLimitExceeded" };
    this.send("turn/completed", {
      threadId: this.thread,
      turn: { id: "native", ...(failed && { status: "failed", error }) },
    });
  }
}

function trial() {
  const connections: Codex[] = [];
  const registry = new AgentRegistry().register(
    new CodexAppServerAgent({
      credentials: heldCredential,
      createClient: () => {
        const client = new Codex(`thread-${connections.length}`);
        connections.push(client);
        return client;
      },
    }),
    createCodexAppServerTransformer
  );
  const runtime = new AgentRuntime(registry);
  onTestFinished(async () => {
    setHost(null);
    await runtime.shutdown({ drainTimeoutMs: 0 });
  });

  const sink = new CollectingSink();
  const active = new Map<string, { turnId: string; account: string }>();
  setHost({
    request: vi.fn(),
    title: vi.fn(),
    async credentials(request) {
      if (request.purpose === "models") return;
      const turn = active.get(request.sessionId);
      if (!turn || turn.turnId !== request.turnId) throw new Error("No selected account");
      return {
        type: "chatgpt",
        accountId: turn.account,
        accessToken: request.rejectedSha256 ? "fake-renewed" : `fake-${turn.account}`,
      };
    },
  });
  const start = (
    sessionId: string,
    account: string,
    {
      turnId = "one",
      resumeSessionId,
      home,
    }: { turnId?: string; resumeSessionId?: string; home?: string } = {}
  ) => {
    if (active.has(sessionId)) throw new Error("This chat is busy");
    active.set(sessionId, { turnId, account });
    return runtime
      .run(
        {
          sessionId,
          turnId,
          input: "test",
          config: {
            harness: "codex-app-server",
            cwd: process.cwd(),
            resumeSessionId,
            env: home ? { CODEX_HOME: home } : undefined,
          },
        },
        sink
      )
      .finally(() => active.delete(sessionId));
  };
  return { start, sink, connections, runtime };
}

it("keeps overlapping chats separate and changes one subscription between turns", async () => {
  const { start, sink, connections } = trial();
  // Reuse a turn ID across three chats. A lookup by turn ID alone is ambiguous.
  const browserRun = start("browser", "work");
  const deviceRun = start("device", "personal");
  const searchRun = start("search", "work");
  await vi.waitFor(() => {
    expect(connections.filter((client) => client.started)).toHaveLength(3);
  });
  const clientFor = (id: string) => {
    const thread = sink.byType("session.created").find((e) => e.sessionId === id)?.nativeSessionId;
    return connections.find((client) => client.thread === thread)!;
  };
  const browser = clientFor("browser");
  const device = clientFor("device");
  const search = clientFor("search");
  expect([browser.account, device.account, search.account]).toEqual(["work", "personal", "work"]);

  const reset = Math.floor(Date.now() / 1000) + 35 * 60;
  browser.send("account/rateLimits/updated", {
    rateLimits: {
      planType: "pro",
      rateLimitReachedType: "rate_limit_reached",
      primary: { windowDurationMins: 300, usedPercent: 100, resetsAt: reset },
    },
  });
  device.send("account/rateLimits/updated", {
    rateLimits: {
      planType: "plus",
      primary: { windowDurationMins: 300, usedPercent: 32, resetsAt: reset + 3600 },
    },
  });
  search.send("account/rateLimits/updated", {
    rateLimits: {
      planType: "pro",
      secondary: { windowDurationMins: 10080, usedPercent: 71, resetsAt: reset + 86400 },
    },
  });
  browser.finish(true);
  const limit = await browserRun;
  expect(limit.error?.category).toBe("usage_limit");
  // Only an explicit new turn can change the login. The other chats are still running.
  const next = start("browser", "personal", {
    turnId: "two",
    resumeSessionId: limit.nativeSessionId,
  });
  await vi.waitFor(() => expect(connections[3]?.started).toBe(true));
  const resumed = connections[3]!;
  expect(browser.closed).toBe(true);
  expect(resumed.account).toBe("personal");
  expect(resumed.resumed).toBe(browser.thread);
  expect([device.closed, search.closed]).toEqual([false, false]);
  // The other Work chat still renews its own login, even after the switch.
  await expect(
    search.handler!("account/chatgptAuthTokens/refresh", { previousAccountId: "work" })
  ).resolves.toMatchObject({ chatgptAccountId: "work", accessToken: "fake-renewed" });
  resumed.finish();
  search.finish();
  device.finish();
  const [continued, ...others] = await Promise.all([next, deviceRun, searchRun]);
  expect(continued.resumed).toBe(true);
  for (const outcome of [continued, ...others]) expect(outcome.error).toBeUndefined();
  const reports = sink.byType("session.limits");
  expect(reports).toHaveLength(3);
  const report = (sessionId: string) => reports.find((e) => e.sessionId === sessionId);
  expect(report("browser")).toMatchObject({
    turnId: "one",
    status: "limited",
    windows: [{ id: "five_hour", blocking: true, usedPercent: 100, resetsAt: reset * 1000 }],
  });
  expect(report("device")).toMatchObject({
    planType: "plus",
    windows: [{ id: "five_hour", usedPercent: 32 }],
  });
  expect(report("search")).toMatchObject({
    windows: [{ id: "seven_day", usedPercent: 71 }],
  });
});

it("refuses a missing selection before opening a native connection", async () => {
  const { runtime, sink, connections } = trial();
  const outcome = await runtime.run(
    {
      sessionId: "orphan",
      turnId: "one",
      input: "test",
      config: { harness: "codex-app-server", cwd: process.cwd() },
    },
    sink
  );
  expect(outcome.error?.message).toContain("No selected account");
  expect(connections).toHaveLength(0);
});

it("cannot use one explicit turn home per subscription across two chats", async () => {
  const home = await mkdtemp(join(tmpdir(), "deus-subscription-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const { start, connections } = trial();
  const first = start("browser", "work", { home });
  await vi.waitFor(() => expect(connections[0]?.started).toBe(true));
  const second = await start("search", "work", { home });
  expect(second.error?.message).toContain("belongs to another session");
  expect(connections).toHaveLength(1);
  connections[0]!.finish();
  expect((await first).error).toBeUndefined();
});

// The pinned client predates the in-process folder answer. Exercise the same
// host hook on the local engine build, with no executable or real login.
it.runIf("authLimits" in AgentServerClient.prototype)(
  "keeps the chat home and thread when the folder selected by the host changes",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "deus-chat-login-")));
    const home = join(root, "chat");
    const folders = [join(root, "work"), join(root, "personal")];
    await Promise.all([home, ...folders].map((path) => mkdir(path)));
    const readers: string[] = [];
    const turns: Codex[] = [];
    const choose = async ({ turnId }: Parameters<CredentialSource>[0]) => ({
      type: "cli_login" as const,
      folder: folders[turnId === "first" ? 0 : 1]!,
    });
    setHost({
      request: vi.fn(),
      title: vi.fn(),
      credentials: choose as unknown as CredentialSource,
    });
    const runtime = new AgentRuntime(
      new AgentRegistry().register(
        new CodexAppServerAgent({
          credentials: heldCredential,
          userLogin: true,
          createClient: ({ env }) => {
            const store = env?.CODEX_HOME;
            if (store !== home) {
              if (!store || !folders.includes(store)) throw new Error("Unselected login");
              readers.push(store);
              return new Codex("reader", store === folders[0] ? "work" : "personal");
            }
            const client = new Codex("fixture-thread");
            turns.push(client);
            return client;
          },
        }),
        createCodexAppServerTransformer
      )
    );
    onTestFinished(async () => {
      setHost(null);
      await runtime.shutdown({ drainTimeoutMs: 0 });
      await rm(root, { force: true, recursive: true });
    });
    const run = (turnId: string, resumeSessionId?: string) =>
      runtime.run(
        {
          sessionId: "example",
          turnId,
          input: "test",
          config: {
            harness: "codex-app-server",
            cwd: root,
            env: { CODEX_HOME: home },
            resumeSessionId,
          },
        },
        new CollectingSink()
      );
    const first = run("first");
    await vi.waitFor(() => expect(turns[0]?.started).toBe(true));
    turns[0]!.finish();
    const prior = await first;
    expect(prior.error).toBeUndefined();
    const second = run("second", prior.nativeSessionId);
    await vi.waitFor(() => expect(turns[1]?.started).toBe(true));
    turns[1]!.finish();
    expect((await second).error).toBeUndefined();
    expect(readers).toEqual(folders);
    expect(turns.map((turn) => turn.account)).toEqual(["work", "personal"]);
    expect(turns[1]!.resumed).toBe(turns[0]!.thread);
  }
);
