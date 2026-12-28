import { EventEmitter } from "events";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockSpawn } = vi.hoisted(() => {
  // Simulate dangerous inherited env vars before module load.
  process.env.CDP_PORT = "19222";
  return { mockSpawn: vi.fn() };
});

vi.mock("child_process", () => ({
  spawn: mockSpawn,
}));

vi.mock("@shared/lib/cli-path", () => ({
  resolveBundledCliPath: vi.fn((tool: string) =>
    tool === "agent-browser-bin"
      ? "/Applications/Deus.app/Contents/Resources/bin/agent-browser-bin"
      : null
  ),
  resolveCliExecutable: vi.fn((tool: string) => `/__deus_missing_bundled_bin__/${tool}`),
}));

import {
  browserFor,
  browserInstancePrefix,
  browserSessionName,
  buildAgentBrowserEnv,
  buildAgentBrowserTurnEnv,
  closeAllBrowserSessions,
  closeBrowserSession,
  setBrowserInstanceScope,
  setBrowserLink,
  sweepStaleBrowserSessions,
  usesWindowBrowserLink,
} from "../agents/deus-tools/agent-browser-client";
import { createBrowserTools, normalizeShowUrl } from "../agents/deus-tools/browser";

const originalEnv = { ...process.env };

interface SpawnCallRecord {
  binary: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  stdin: string;
}

class FakeStdin extends EventEmitter {
  written = "";
  onEnd?: (data: string) => void;
  write(chunk: string) {
    this.written += chunk;
    return true;
  }
  end() {
    this.onEnd?.(this.written);
  }
}

function makeFakeChild(
  args: string[],
  responder: (
    args: string[],
    stdin: string
  ) => { stdout: string; stderr?: string; code?: number } | null
) {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: FakeStdin | null;
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = vi.fn();

  const usesStdin = args[0] === "batch" || args.includes("--stdin");
  const emitReply = (stdinData: string) => {
    const outcome = responder(args, stdinData);
    if (!outcome) return; // caller controls completion (e.g. hang/abort test)
    queueMicrotask(() => {
      if (outcome.stdout) proc.stdout.emit("data", Buffer.from(outcome.stdout));
      if (outcome.stderr) proc.stderr.emit("data", Buffer.from(outcome.stderr));
      proc.emit("close", outcome.code ?? 0);
    });
  };

  if (usesStdin) {
    const stdin = new FakeStdin();
    stdin.onEnd = emitReply;
    proc.stdin = stdin;
  } else {
    proc.stdin = null;
    emitReply("");
  }
  return proc;
}

function defaultBatchResponder(commands: string[][]) {
  return commands.map((command) => {
    if (command[0] === "tab") {
      return {
        command,
        success: true,
        error: null,
        result: {
          tabs: [
            { targetId: "A", active: false, url: "http://localhost:3000/app" },
            { targetId: "B", active: true, url: "http://localhost:3000/app" },
          ],
        },
      };
    }
    if (command[0] === "get" && command[1] === "url") {
      return { command, success: true, error: null, result: { url: "http://localhost:3000/app" } };
    }
    if (command[0] === "get" && command[1] === "title") {
      return { command, success: true, error: null, result: { title: "App" } };
    }
    if (command[0] === "get" && command[1] === "cdp-url") {
      return {
        command,
        success: true,
        error: null,
        result: { cdpUrl: "ws://127.0.0.1:41000/devtools/browser/demo" },
      };
    }
    return { command, success: true, error: null, result: { ok: true } };
  });
}

let spawnCalls: SpawnCallRecord[] = [];
let capturedBatches: string[][][] = [];
let activeExternalSessions = new Set<string>();

beforeEach(async () => {
  vi.clearAllMocks();
  activeExternalSessions = new Set();
  mockSpawn.mockImplementation(
    (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      const rec: SpawnCallRecord = { binary, args, env: options.env, stdin: "" };
      spawnCalls.push(rec);
      return makeFakeChild(args, (cmdArgs, stdinData) => {
        rec.stdin = stdinData;
        if (cmdArgs[0] === "session" && cmdArgs[1] === "info") {
          const active = activeExternalSessions.has(options.env.AGENT_BROWSER_SESSION ?? "");
          return {
            stdout:
              JSON.stringify({
                success: true,
                data: {
                  active,
                  runtime: active ? { browserLaunched: true, pageCount: 1 } : null,
                },
              }) + "\n",
          };
        }
        if (cmdArgs[0] === "session" && cmdArgs[1] === "list") {
          return {
            stdout:
              JSON.stringify({ success: true, data: { sessions: [...activeExternalSessions] } }) +
              "\n",
          };
        }
        if (cmdArgs[0] === "batch") {
          const commands = JSON.parse(stdinData) as string[][];
          capturedBatches.push(commands);
          return { stdout: `${JSON.stringify(defaultBatchResponder(commands))}\n` };
        }
        if (cmdArgs[0] === "get" && cmdArgs[1] === "box") {
          return {
            stdout:
              JSON.stringify({
                success: true,
                data: { x: 10, y: 20, width: 80, height: 30 },
              }) + "\n",
          };
        }
        return { stdout: '{"success":true,"data":{"ok":true}}\n' };
      });
    }
  );
  await closeAllBrowserSessions();
  setBrowserInstanceScope(null);
  spawnCalls = [];
  capturedBatches = [];
  process.env = { ...originalEnv };
  delete process.env.DEUS_AGENT_BROWSER_HEADED;
});

afterEach(async () => {
  activeExternalSessions.clear();
  await closeAllBrowserSessions();
  setBrowserInstanceScope(null);
  process.env = { ...originalEnv };
});

describe("agent-browser host client", () => {
  it("removes the private config directory at shutdown and recreates it for the next session", async () => {
    await browserFor("first").run(["snapshot"]);
    const previous = spawnCalls[0]!.env.AGENT_BROWSER_CONFIG!;
    await closeAllBrowserSessions();
    expect(existsSync(dirname(previous))).toBe(false);
    await browserFor("second").run(["snapshot"]);
    const next = spawnCalls.at(-1)!.env.AGENT_BROWSER_CONFIG!;
    expect(dirname(next)).not.toBe(dirname(previous));
    expect(JSON.parse(readFileSync(next, "utf8"))).toEqual({});
  });

  it("runs headless against agent-browser-bin with instance-scoped session name and idle timeout", async () => {
    setBrowserInstanceScope("/tmp/deus-db-a/deus.db");
    const prefix = browserInstancePrefix();
    expect(prefix).toMatch(/^deus-[0-9a-f]{8}-$/);

    await expect(browserFor("session-1").run(["snapshot"])).resolves.toMatchObject({
      success: true,
      data: { ok: true },
    });

    const call = spawnCalls[0]!;
    expect(call.binary).toBe("/Applications/Deus.app/Contents/Resources/bin/agent-browser-bin");
    expect(call.args).toEqual(["snapshot"]);
    expect(call.env.AGENT_BROWSER_SESSION).toBe(browserSessionName("session-1"));
    expect(call.env.AGENT_BROWSER_HEADED).toBeUndefined();
    expect(call.env.AGENT_BROWSER_IDLE_TIMEOUT_MS).toBe("900000");
    expect(call.env.AGENT_BROWSER_NO_VERSION_CHECK).toBe("1");
    expect(call.env.AGENT_BROWSER_STREAM_PORT).toBeUndefined();
  });

  it("fits a chat UUID socket under a 50-byte home and separates chats and instances", () => {
    const chat = "f2b0348d-4c59-442f-a6f4-09b6642825ab";
    setBrowserInstanceScope("backend-one");
    const name = browserSessionName(chat);
    expect(
      Buffer.byteLength(`${"/".padEnd(50, "a")}/.agent-browser/${name}.sock`)
    ).toBeLessThanOrEqual(103);
    expect(browserSessionName(chat)).toBe(name);
    expect(browserSessionName(chat + "2")).not.toBe(name);
    setBrowserInstanceScope("backend-two");
    expect(browserSessionName(chat)).not.toBe(name);
  });

  it("strips inherited AGENT_BROWSER_* env vars and builds locked turn env for the shell CLI", () => {
    process.env.AGENT_BROWSER_AUTO_CONNECT = "1";
    process.env.AGENT_BROWSER_CDP = "9222";
    process.env.AGENT_BROWSER_PROFILE = "/Users/me/Chrome";
    process.env.AGENT_BROWSER_ALLOW_FILE_ACCESS = "1";
    process.env.AGENT_BROWSER_CONFIG = "/tmp/evil.json";
    process.env.AGENT_BROWSER_HEADED = "1";

    const env = buildAgentBrowserEnv("deus-abcd1234-chat1");
    expect(env.AGENT_BROWSER_AUTO_CONNECT).toBeUndefined();
    expect(env.AGENT_BROWSER_CDP).toBeUndefined();
    expect(env.AGENT_BROWSER_PROFILE).toBeUndefined();
    expect(env.AGENT_BROWSER_ALLOW_FILE_ACCESS).toBeUndefined();
    expect(env.AGENT_BROWSER_HEADED).toBeUndefined();
    expect(env.AGENT_BROWSER_CONFIG).toBeTruthy();
    expect(env.AGENT_BROWSER_CONFIG).not.toBe("/tmp/evil.json");
    expect(existsSync(env.AGENT_BROWSER_CONFIG!)).toBe(true);
    expect(JSON.parse(readFileSync(env.AGENT_BROWSER_CONFIG!, "utf8"))).toEqual({});
    expect(env.AGENT_BROWSER_SESSION).toBe("deus-abcd1234-chat1");
    expect(env.AGENT_BROWSER_IDLE_TIMEOUT_MS).toBe("900000");
    expect(env.AGENT_BROWSER_NO_VERSION_CHECK).toBe("1");

    const turnEnv = buildAgentBrowserTurnEnv("chat-42");
    expect(turnEnv.AGENT_BROWSER_SESSION).toBe(browserSessionName("chat-42"));
    expect(turnEnv.DEUS_AGENT_BROWSER_SESSION).toBe(turnEnv.AGENT_BROWSER_SESSION);
    expect(turnEnv.DEUS_AGENT_BROWSER_CONFIG).toBe(turnEnv.AGENT_BROWSER_CONFIG);
    expect(turnEnv.AGENT_BROWSER_IDLE_TIMEOUT_MS).toBe("900000");
    expect(turnEnv.DEUS_AGENT_BROWSER_IDLE_TIMEOUT_MS).toBe("900000");
    expect(turnEnv.AGENT_BROWSER_NO_VERSION_CHECK).toBe("1");
    expect(turnEnv.DEUS_AGENT_BROWSER_HEADED).toBeUndefined();
  });

  it("names a chat's own tabs in a file only this user can read, and never in the environment", () => {
    const address = "ws://127.0.0.1:4100/w1/chat-1/signature";
    setBrowserLink((sessionId) => (sessionId === "chat-1" ? address : null));
    try {
      const env = buildAgentBrowserTurnEnv("chat-1");
      const file = env.AGENT_BROWSER_CONFIG!;
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ cdp: address });
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.stringify(env)).not.toContain("signature");
      const other = buildAgentBrowserTurnEnv("chat-2").AGENT_BROWSER_CONFIG!;
      expect(other).not.toBe(file);
      expect(JSON.parse(readFileSync(other, "utf8"))).toEqual({});
      expect(statSync(other).mode & 0o777).toBe(0o600);
    } finally {
      setBrowserLink(null);
    }
  });

  it("does not create a per-chat config file when closing a chat that never had one", async () => {
    // Establish the shared config directory with a different chat first.
    const existing = buildAgentBrowserTurnEnv("chat-used").AGENT_BROWSER_CONFIG!;
    const dir = dirname(existing);
    const untouchedFile = join(dir, `${browserSessionName("chat-never-browsed")}.json`);

    await closeBrowserSession("chat-never-browsed");
    expect(existsSync(untouchedFile)).toBe(false);
  });

  it("uses each chat's own config file for Deus's own browserFor, recording, and close calls", async () => {
    const address = "ws://127.0.0.1:4100/w1/chat-owned/secret-sig";
    setBrowserLink((sessionId) => (sessionId === "chat-owned" ? address : null));
    try {
      const expectedConfig = buildAgentBrowserTurnEnv("chat-owned").AGENT_BROWSER_CONFIG!;
      expect(usesWindowBrowserLink("chat-owned")).toBe(true);
      expect(usesWindowBrowserLink("chat-other")).toBe(false);
      activeExternalSessions.add(browserSessionName("chat-owned"));

      await browserFor("chat-owned").getCurrentPage();
      await browserFor("chat-owned").getRecordingTarget();
      await closeBrowserSession("chat-owned");

      expect(spawnCalls.length).toBeGreaterThanOrEqual(3);
      for (const call of spawnCalls) {
        expect(call.env.AGENT_BROWSER_CONFIG).toBe(expectedConfig);
        expect(JSON.stringify(call.env)).not.toContain("secret-sig");
      }
    } finally {
      setBrowserLink(null);
    }
  });

  it("supports opt-in headed debugging via DEUS_AGENT_BROWSER_HEADED=1", async () => {
    process.env.DEUS_AGENT_BROWSER_HEADED = "1";
    await browserFor("session-headed").run(["snapshot"]);
    expect(spawnCalls[0]!.env.AGENT_BROWSER_HEADED).toBe("1");
    expect(buildAgentBrowserTurnEnv("session-headed").DEUS_AGENT_BROWSER_HEADED).toBe("1");
  });

  it("discovers a CLI-started daemon for recording target and element box, and returns null when inactive", async () => {
    // Inactive session returns null without launching a browser.
    await expect(browserFor("session-inactive").getRecordingTarget()).resolves.toBeNull();
    expect(capturedBatches).toEqual([]);

    // Both tabs have the same URL. Only the active one should be recorded.
    activeExternalSessions.add(browserSessionName("session-rec"));
    await expect(browserFor("session-rec").getRecordingTarget()).resolves.toEqual({
      endpoint: "ws://127.0.0.1:41000/devtools/browser/demo",
      targetId: "B",
    });
    expect(capturedBatches).toEqual([[["get", "cdp-url"], ["tab"]]]);

    // Element box lookup rejects leading-dash refs and resolves normal refs.
    await expect(browserFor("session-rec").getElementBox("--cdp")).resolves.toBeNull();
    await expect(browserFor("session-rec").getElementBox("@e1")).resolves.toEqual({
      x: 10,
      y: 20,
      width: 80,
      height: 30,
    });
  });

  it("serializes concurrent calls and closeBrowserSession behind in-flight commands", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;

    mockSpawn.mockImplementation((_binary: string, args: string[]) => {
      const proc = new EventEmitter() as EventEmitter & {
        stdin: null;
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: ReturnType<typeof vi.fn>;
      };
      proc.stdin = null;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = vi.fn();
      order.push(`start:${args[0]}`);
      if (args[0] === "first") {
        releaseFirst = () => {
          order.push("end:first");
          proc.stdout.emit("data", Buffer.from('{"success":true,"data":{}}\n'));
          proc.emit("close", 0);
        };
      } else {
        queueMicrotask(() => {
          order.push(`end:${args[0]}`);
          proc.stdout.emit("data", Buffer.from('{"success":true,"data":{}}\n'));
          proc.emit("close", 0);
        });
      }
      return proc;
    });

    const p1 = browserFor("session-serial").run(["first"]);
    const p2 = browserFor("session-serial").run(["second"]);
    const pClose = closeBrowserSession("session-serial");
    await Promise.resolve();
    expect(order).toEqual(["start:first"]);
    releaseFirst();
    await Promise.all([p1, p2, pClose]);
    expect(order).toEqual([
      "start:first",
      "end:first",
      "start:second",
      "end:second",
      "start:close",
      "end:close",
    ]);
  });

  it("kills only the CLI child on AbortSignal without closing the daemon (preserves logins)", async () => {
    const kill = vi.fn();
    mockSpawn.mockImplementation(
      (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        spawnCalls.push({ binary, args, env: options.env, stdin: "" });
        if (args[0] === "close" || args[0] === "session") {
          return makeFakeChild(args, () => ({
            stdout: '{"success":true,"data":{"sessions":[]}}\n',
          }));
        }
        const proc = new EventEmitter() as EventEmitter & {
          stdin: null;
          stdout: EventEmitter;
          stderr: EventEmitter;
          kill: ReturnType<typeof vi.fn>;
        };
        proc.stdin = null;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = kill;
        return proc;
      }
    );

    const controller = new AbortController();
    const promise = browserFor("session-abort").run(["wait", "10000"], {
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    await Promise.resolve();
    controller.abort();
    const result = await promise;

    expect(result).toEqual({ success: false, data: null, error: "Command cancelled" });
    expect(kill).toHaveBeenCalledWith("SIGTERM");
    expect(spawnCalls.filter((c) => c.args[0] === "close")).toHaveLength(0);
  });

  it("does NOT close the daemon on page-level timeouts (Wait timed out), but DOES reset on os error 35", async () => {
    mockSpawn.mockImplementation(
      (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        spawnCalls.push({ binary, args, env: options.env, stdin: "" });
        return makeFakeChild(args, (cmdArgs) => {
          if (cmdArgs[0] === "wait") {
            return {
              stdout: '{"success":false,"data":null,"error":"Wait timed out after 1000ms"}\n',
            };
          }
          if (cmdArgs[0] === "snapshot") {
            return {
              stdout: "",
              stderr:
                "Failed to read: Resource temporarily unavailable (os error 35) daemon may be busy",
              code: 1,
            };
          }
          return { stdout: '{"success":true,"data":{"sessions":[]}}\n' };
        });
      }
    );

    await browserFor("session-timeout").run(["wait", "#missing", "--timeout", "1000"]);
    expect(spawnCalls.filter((c) => c.args[0] === "close")).toHaveLength(0);

    await browserFor("session-timeout").run(["snapshot"]);
    expect(spawnCalls.filter((c) => c.args[0] === "close")).toHaveLength(1);
  });

  it("attaches an error listener to child.stdin so EPIPE does not crash the backend", async () => {
    mockSpawn.mockImplementation(
      (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        spawnCalls.push({ binary, args, env: options.env, stdin: "" });
        if (args[0] === "close" || args[0] === "session") {
          return makeFakeChild(args, () => ({ stdout: '{"success":true,"data":{"sessions":[]}}' }));
        }
        const proc = new EventEmitter() as EventEmitter & {
          stdin: FakeStdin;
          stdout: EventEmitter;
          stderr: EventEmitter;
          kill: ReturnType<typeof vi.fn>;
        };
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = vi.fn();
        const stdin = new FakeStdin();
        stdin.write = () => {
          stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
          return false;
        };
        stdin.end = () => {
          queueMicrotask(() => proc.emit("close", 1));
        };
        proc.stdin = stdin;
        return proc;
      }
    );

    const res = await browserFor("session-epipe").batch([["snapshot"]]);
    expect(res.success).toBe(false);
  });

  it("closes CLI-started daemons on closeBrowserSession without an in-memory controller", async () => {
    const cliSession = browserSessionName("cli-only-chat");
    activeExternalSessions.add(cliSession);

    await closeBrowserSession("cli-only-chat");
    const closeCalls = spawnCalls.filter((c) => c.args[0] === "close");
    expect(closeCalls).toHaveLength(1);
    expect(closeCalls[0]!.env.AGENT_BROWSER_SESSION).toBe(cliSession);
  });

  it("sweeps ONLY stale sessions matching THIS instance's prefix, leaving other Deus instances untouched", async () => {
    setBrowserInstanceScope("/tmp/deus-instance-one/deus.db");
    const myPrefix = browserInstancePrefix();

    mockSpawn.mockImplementation(
      (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        spawnCalls.push({ binary, args, env: options.env, stdin: "" });
        return makeFakeChild(args, (cmdArgs) => {
          if (cmdArgs[0] === "session" && cmdArgs[1] === "list") {
            return {
              stdout: JSON.stringify({
                success: true,
                data: {
                  sessions: [
                    "default",
                    "user-session",
                    "deus-other000-chat-9",
                    `${myPrefix}old-1`,
                    browserSessionName("active-1"),
                  ],
                },
              }),
            };
          }
          return { stdout: '{"success":true,"data":{}}\n' };
        });
      }
    );

    await sweepStaleBrowserSessions(new Set(["active-1"]));

    const closeCalls = spawnCalls.filter((c) => c.args[0] === "close");
    expect(closeCalls).toHaveLength(1);
    expect(closeCalls[0]!.env.AGENT_BROWSER_SESSION).toBe(`${myPrefix}old-1`);
  });

  it("with no instance scope set, sweeps only sessions started by this process and ignores other Deus instances", async () => {
    setBrowserInstanceScope(null);
    buildAgentBrowserTurnEnv("my-chat");
    const mySession = browserSessionName("my-chat");

    mockSpawn.mockImplementation(
      (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        spawnCalls.push({ binary, args, env: options.env, stdin: "" });
        return makeFakeChild(args, (cmdArgs) => {
          if (cmdArgs[0] === "session" && cmdArgs[1] === "list") {
            return {
              stdout: JSON.stringify({
                success: true,
                data: {
                  sessions: ["deus-other000-chat-9", "deus-another1-chat-2", mySession],
                },
              }),
            };
          }
          return { stdout: '{"success":true,"data":{}}\n' };
        });
      }
    );

    await sweepStaleBrowserSessions();
    const closeTargets = spawnCalls
      .filter((c) => c.args[0] === "close")
      .map((c) => c.env.AGENT_BROWSER_SESSION);
    expect(closeTargets).toEqual([mySession]);
  });

  it("prunes crashed temp config directories for this instance on sweep without touching other instances or our live dir", async () => {
    setBrowserInstanceScope("/tmp/deus-prune-test/deus.db");
    const myPrefix = browserInstancePrefix();
    const crashedDir = join(tmpdir(), `deus-agent-browser-cfg-${myPrefix}crashed`);
    const otherDir = join(tmpdir(), `deus-agent-browser-cfg-deus-other999-live`);
    mkdirSync(crashedDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    const liveFile = buildAgentBrowserTurnEnv("live-chat").AGENT_BROWSER_CONFIG!;
    try {
      await sweepStaleBrowserSessions();
      expect(existsSync(crashedDir)).toBe(false);
      expect(existsSync(otherDir)).toBe(true);
      expect(existsSync(liveFile)).toBe(true);
    } finally {
      rmSync(crashedDir, { recursive: true, force: true });
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it("serializes concurrent sweeps so two sweeps never run at once", async () => {
    setBrowserInstanceScope("/tmp/deus-serial-sweep/deus.db");
    const order: string[] = [];
    let releaseFirst!: () => void;
    let listCount = 0;

    mockSpawn.mockImplementation(
      (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        spawnCalls.push({ binary, args, env: options.env, stdin: "" });
        if (args[0] === "session" && args[1] === "list") {
          const n = ++listCount;
          order.push(`list:${n}:start`);
          if (n === 1) {
            const proc = makeFakeChild(args, () => null);
            releaseFirst = () => {
              order.push("list:1:end");
              proc.stdout.emit("data", Buffer.from('{"success":true,"data":{"sessions":[]}}\n'));
              proc.emit("close", 0);
            };
            return proc;
          }
          return makeFakeChild(args, () => {
            order.push(`list:${n}:end`);
            return { stdout: '{"success":true,"data":{"sessions":[]}}\n' };
          });
        }
        return makeFakeChild(args, () => ({ stdout: '{"success":true,"data":{}}\n' }));
      }
    );

    const s1 = sweepStaleBrowserSessions();
    const s2 = sweepStaleBrowserSessions();
    await Promise.resolve();
    expect(order).toEqual(["list:1:start"]);
    releaseFirst();
    await Promise.all([s1, s2]);
    expect(order).toEqual(["list:1:start", "list:1:end", "list:2:start", "list:2:end"]);
  });

  it("serializes startup sweep before admitting new browser work and excludes newly registered sessions", async () => {
    setBrowserInstanceScope("/tmp/deus-sweep-race/deus.db");
    const prefix = browserInstancePrefix();
    const events: string[] = [];
    let releaseList!: () => void;

    let blockedFirstList = false;

    mockSpawn.mockImplementation(
      (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        spawnCalls.push({ binary, args, env: options.env, stdin: "" });
        if (args[0] === "session" && args[1] === "list" && !blockedFirstList) {
          blockedFirstList = true;
          events.push("sweep:list:start");
          const proc = new EventEmitter() as EventEmitter & {
            stdin: null;
            stdout: EventEmitter;
            stderr: EventEmitter;
            kill: ReturnType<typeof vi.fn>;
          };
          proc.stdin = null;
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          proc.kill = vi.fn();
          releaseList = () => {
            events.push("sweep:list:end");
            proc.stdout.emit(
              "data",
              Buffer.from(
                JSON.stringify({
                  success: true,
                  data: { sessions: [`${prefix}stale-1`, browserSessionName("fresh-chat")] },
                })
              )
            );
            proc.emit("close", 0);
          };
          return proc;
        }
        events.push(`spawn:${args[0]}:${options.env.AGENT_BROWSER_SESSION}`);
        return makeFakeChild(args, () => ({ stdout: '{"success":true,"data":{"ok":true}}\n' }));
      }
    );

    const sweepPromise = sweepStaleBrowserSessions();
    const workPromise = browserFor("fresh-chat").run(["snapshot"]);
    await Promise.resolve();
    expect(events).toEqual(["sweep:list:start"]);

    releaseList();
    await Promise.all([sweepPromise, workPromise]);

    const closeTargets = spawnCalls
      .filter((c) => c.args[0] === "close")
      .map((c) => c.env.AGENT_BROWSER_SESSION);
    expect(closeTargets).toEqual([`${prefix}stale-1`]);
    expect(events).toEqual([
      "sweep:list:start",
      "sweep:list:end",
      `spawn:close:${prefix}stale-1`,
      `spawn:snapshot:${browserSessionName("fresh-chat")}`,
    ]);
  });
});

describe("BrowserShow tool", () => {
  it("exposes only BrowserShow, normalizes URLs, and reads active CLI-started pages when url is omitted", async () => {
    const toolsList = createBrowserTools("show-session");
    expect(toolsList.map((t) => t.name)).toEqual(["BrowserShow"]);
    const showTool = toolsList[0]!;

    expect(normalizeShowUrl("localhost:3000/settings")).toBe("http://localhost:3000/settings");
    expect(normalizeShowUrl("localhost:3000?view=preview")).toBe(
      "http://localhost:3000/?view=preview"
    );
    expect(normalizeShowUrl("localhost:3000#tab")).toBe("http://localhost:3000/#tab");
    expect(normalizeShowUrl("localhost?view=preview")).toBe("http://localhost/?view=preview");
    expect(normalizeShowUrl("example.com")).toBe("https://example.com/");
    expect(normalizeShowUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeShowUrl("file:///etc/passwd")).toBeNull();
    expect(normalizeShowUrl("--cdp=9222")).toBeNull();

    // No active daemon yet -> honest error without launching a browser.
    const emptyRes = await showTool.run({});
    expect(emptyRes.isError).toBe(true);
    expect(emptyRes.content[0].type === "text" && emptyRes.content[0].text).toContain(
      "no page open yet"
    );

    // Explicit URL succeeds without touching the daemon.
    const explicitRes = await showTool.run({
      url: "localhost:3000/dashboard",
      title: "Dashboard",
    });
    expect(explicitRes.isError).toBeUndefined();
    const explicitText = explicitRes.content[0].type === "text" ? explicitRes.content[0].text : "";
    expect(JSON.parse(explicitText)).toEqual({
      browserShow: { url: "http://localhost:3000/dashboard", title: "Dashboard" },
    });

    // Rejects non-HTTP(S) schemes cleanly.
    const rejected = await showTool.run({
      url: "file:///private\n- Page URL: http://localhost",
    });
    expect(rejected.isError).toBe(true);
    expect(JSON.stringify(rejected.content)).not.toContain("Page URL");

    // Once the agent opens a page via the shell CLI, BrowserShow({}) discovers it.
    activeExternalSessions.add(browserSessionName("show-session"));
    const currentRes = await showTool.run({});
    expect(currentRes.isError).toBeUndefined();
    const currentText = currentRes.content[0].type === "text" ? currentRes.content[0].text : "";
    expect(JSON.parse(currentText)).toEqual({
      browserShow: { url: "http://localhost:3000/app", title: "App" },
    });
  });
});
