import { EventEmitter } from "events";
import { dirname } from "path";
import { existsSync, readFileSync } from "fs";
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
    tool === "agent-browser" ? "/Applications/Deus.app/Contents/Resources/bin/agent-browser" : null
  ),
  resolveCliExecutable: vi.fn((tool: string) => `/__deus_missing_bundled_bin__/${tool}`),
}));

import {
  browserFor,
  browserInstancePrefix,
  browserSessionName,
  buildAgentBrowserEnv,
  closeAllBrowserSessions,
  closeBrowserSession,
  existingBrowserFor,
  setBrowserInstanceScope,
  sweepStaleBrowserSessions,
} from "../agents/deus-tools/agent-browser-client";
import {
  createBrowserTools,
  normalizeShowUrl,
  SUPPORTED_BROWSER_DEVICES,
  validateBatchActions,
} from "../agents/deus-tools/browser";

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
    if (command[0] === "snapshot") {
      return {
        command,
        success: true,
        error: null,
        result: { snapshot: '- button "Go" [ref=e1]' },
      };
    }
    if (command[0] === "get" && command[1] === "url") {
      return { command, success: true, error: null, result: { url: "http://localhost:3000/app" } };
    }
    if (command[0] === "get" && command[1] === "title") {
      return { command, success: true, error: null, result: { title: "App" } };
    }
    if (command[0] === "get" && command[1] === "box") {
      return {
        command,
        success: true,
        error: null,
        result: { x: 10, y: 20, width: 80, height: 30 },
      };
    }
    if (command[0] === "get" && command[1] === "cdp-url") {
      return {
        command,
        success: true,
        error: null,
        result: { cdpUrl: "ws://127.0.0.1:41000/devtools/page/A" },
      };
    }
    if (command[0] === "console" && !command.includes("--clear")) {
      return {
        command,
        success: true,
        error: null,
        result: {
          messages: [
            { type: "log", text: "boot" },
            { type: "warning", text: "slow" },
            { type: "error", text: "failed" },
          ],
        },
      };
    }
    if (command[0] === "network" && command[1] === "requests" && !command.includes("--clear")) {
      return {
        command,
        success: true,
        error: null,
        result: {
          requests: [
            { method: "GET", status: 200, resourceType: "Document", url: "http://localhost:3000/" },
            {
              method: "POST",
              status: 500,
              resourceType: "Fetch",
              url: "http://localhost:3000/api",
            },
          ],
        },
      };
    }
    return { command, success: true, error: null, result: { ok: true } };
  });
}

let spawnCalls: SpawnCallRecord[] = [];
let capturedBatches: string[][][] = [];

beforeEach(async () => {
  vi.clearAllMocks();
  await closeAllBrowserSessions();
  setBrowserInstanceScope(null);
  spawnCalls = [];
  capturedBatches = [];
  process.env = { ...originalEnv };
  delete process.env.DEUS_AGENT_BROWSER_HEADED;

  mockSpawn.mockImplementation(
    (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      const rec: SpawnCallRecord = { binary, args, env: options.env, stdin: "" };
      spawnCalls.push(rec);
      return makeFakeChild(args, (cmdArgs, stdinData) => {
        rec.stdin = stdinData;
        if (cmdArgs[0] === "batch") {
          const commands = JSON.parse(stdinData) as string[][];
          capturedBatches.push(commands);
          return { stdout: `${JSON.stringify(defaultBatchResponder(commands))}\n` };
        }
        return { stdout: '{"success":true,"data":{"ok":true}}\n' };
      });
    }
  );
});

afterEach(async () => {
  await closeAllBrowserSessions();
  setBrowserInstanceScope(null);
  process.env = { ...originalEnv };
});

describe("agent-browser client", () => {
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

  it("runs headless by default with instance-scoped session name and idle timeout", async () => {
    setBrowserInstanceScope("/tmp/deus-db-a/deus.db");
    const prefix = browserInstancePrefix();
    expect(prefix).toMatch(/^deus-[0-9a-f]{8}-$/);

    await expect(browserFor("session-1").run(["snapshot"])).resolves.toMatchObject({
      success: true,
      data: { ok: true },
    });

    const call = spawnCalls[0]!;
    expect(call.binary).toBe("/Applications/Deus.app/Contents/Resources/bin/agent-browser");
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

  it.each([
    ["Wait timed out", false],
    ["Failed to connect to daemon", true],
  ])("handles a snapshot batch item reporting %s", async (error, reset) => {
    mockSpawn.mockImplementationOnce((_binary: string, args: string[]) =>
      makeFakeChild(args, () => ({ stdout: JSON.stringify([{ success: false, error }]) }))
    );
    expect(await browserFor("batch-error").getSnapshot()).toEqual({ error });
    expect(spawnCalls.filter((call) => call.args[0] === "close")).toHaveLength(reset ? 1 : 0);
  });

  it("gives the follow-up reads a fresh deadline without releasing the action's queue slot", async () => {
    vi.useFakeTimers();
    try {
      const browser = browserFor("slow-navigation");
      const stages: string[] = [];
      const delayedBatch = (delayMs: number) => (_binary: string, args: string[]) => {
        const child = makeFakeChild(args, () => null);
        child.stdin!.onEnd = (input) => {
          const commands: string[][] = JSON.parse(input);
          stages.push(commands[0][0]);
          setTimeout(() => {
            child.stdout.emit("data", Buffer.from(JSON.stringify(defaultBatchResponder(commands))));
            child.emit("close", 0);
          }, delayMs);
        };
        return child;
      };
      mockSpawn
        .mockImplementationOnce(delayedBatch(24_000))
        .mockImplementationOnce(delayedBatch(7_000));
      const navigation = browser.execWithSnapshot(["open", "about:blank"], { timeoutMs: 30_000 });
      const next = browser.run(["back"]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(stages).toEqual(["open", "snapshot"]);
      expect(spawnCalls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(navigation).resolves.toMatchObject({
        snapshot: expect.any(String),
        url: "http://localhost:3000/app",
        title: "App",
      });
      await next;
      expect(spawnCalls.map((call) => call.args[0])).toEqual(["back"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves the action outcome when its follow-up snapshot loses the daemon", async () => {
    mockSpawn
      .mockImplementationOnce((_binary: string, args: string[]) =>
        makeFakeChild(args, () => ({ stdout: JSON.stringify([{ success: true }]) }))
      )
      .mockImplementationOnce((_binary: string, args: string[]) =>
        makeFakeChild(args, () => ({
          stdout: JSON.stringify([{ success: false, error: "Connection reset" }]),
        }))
      );
    expect(await browserFor("partial").execWithSnapshot(["open", "about:blank"])).toEqual({
      error: "Action succeeded but snapshot failed: Connection reset",
    });
    expect(spawnCalls.filter((call) => call.args[0] === "close")).toHaveLength(1);
  });

  it("retries an unconfirmed close before a queued page lookup", async () => {
    const browser = browserFor("lookup");
    await browser.run(["snapshot"]);
    mockSpawn.mockImplementationOnce((_binary: string, args: string[]) =>
      makeFakeChild(args, () => ({
        stdout: JSON.stringify({ success: false, error: "failed to close" }),
      }))
    );
    const closing = closeBrowserSession("lookup");
    expect(await browser.getCurrentPage()).toBeNull();
    await closing;
    expect(spawnCalls.map((call) => call.args[0])).toEqual(["snapshot", "close"]);
    expect(existingBrowserFor("lookup")).toBeUndefined();
  });

  it("keeps cleanup retryable after close cannot spawn", async () => {
    const browser = browserFor("close-retry");
    await browser.run(["snapshot"]);
    const refuse = () => {
      const child = makeFakeChild([], () => null);
      queueMicrotask(() => child.emit("error", new Error("spawn EAGAIN")));
      return child;
    };
    mockSpawn.mockImplementationOnce(refuse).mockImplementationOnce(refuse);
    const config = spawnCalls[0]!.env.AGENT_BROWSER_CONFIG!;
    await closeAllBrowserSessions();
    expect(existsSync(dirname(config))).toBe(false);
    expect(existingBrowserFor("close-retry")).toBe(browser);
    await closeBrowserSession("close-retry");
    expect(existingBrowserFor("close-retry")).toBeUndefined();
    expect(spawnCalls.at(-1)?.args[0]).toBe("close");
  });

  it("strips all inherited AGENT_BROWSER_* env vars and points AGENT_BROWSER_CONFIG at an empty Deus-owned JSON file", () => {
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
  });

  it("supports opt-in headed debugging via DEUS_AGENT_BROWSER_HEADED=1", async () => {
    process.env.DEUS_AGENT_BROWSER_HEADED = "1";
    await browserFor("session-headed").run(["snapshot"]);
    expect(spawnCalls[0]!.env.AGENT_BROWSER_HEADED).toBe("1");
  });

  it("fetches recording target and page url in a single batch call", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(browserFor("session-rec").getRecordingTarget()).resolves.toEqual({
      endpoint: "ws://127.0.0.1:41000/devtools/page/A",
      url: "http://localhost:3000/app",
    });
    expect(capturedBatches).toEqual([
      [
        ["get", "cdp-url"],
        ["get", "url"],
      ],
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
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
        if (args[0] === "close") {
          return makeFakeChild(args, () => ({ stdout: '{"success":true,"data":{}}\n' }));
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
          return { stdout: '{"success":true,"data":{}}\n' };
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
        if (args[0] === "close") return makeFakeChild(args, () => ({ stdout: '{"success":true}' }));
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

  it("closes a tracked session on closeBrowserSession and removes it from the registry", async () => {
    await browserFor("session-close-me").run(["snapshot"]);
    expect(existingBrowserFor("session-close-me")).toBeDefined();
    await closeBrowserSession("session-close-me");
    expect(existingBrowserFor("session-close-me")).toBeUndefined();
    const closeCalls = spawnCalls.filter((c) => c.args[0] === "close");
    expect(closeCalls).toHaveLength(1);
    expect(closeCalls[0]!.env.AGENT_BROWSER_SESSION).toBe(browserSessionName("session-close-me"));
  });

  it("serializes startup sweep before admitting new browser work and excludes newly registered sessions", async () => {
    setBrowserInstanceScope("/tmp/deus-sweep-race/deus.db");
    const prefix = browserInstancePrefix();
    const events: string[] = [];
    let releaseList!: () => void;

    mockSpawn.mockImplementation(
      (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        spawnCalls.push({ binary, args, env: options.env, stdin: "" });
        if (args[0] === "session" && args[1] === "list") {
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
    // Register & queue work on `fresh-chat` while startup sweep is still in flight.
    const workPromise = browserFor("fresh-chat").run(["snapshot"]);
    await Promise.resolve();
    expect(events).toEqual(["sweep:list:start"]);

    releaseList();
    await Promise.all([sweepPromise, workPromise]);

    // Sweep must close ONLY `stale-1`, never `fresh-chat`, and `fresh-chat`'s snapshot runs AFTER sweep completes.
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

  it("allocates controllers lazily — createBrowserTools and explicit BrowserShow do not register an AgentBrowser", async () => {
    const tools = Object.fromEntries(createBrowserTools("lazy-chat").map((t) => [t.name, t]));
    expect(existingBrowserFor("lazy-chat")).toBeUndefined();

    await tools.BrowserShow.run({ url: "http://localhost:3000/preview" });
    expect(existingBrowserFor("lazy-chat")).toBeUndefined();

    await tools.BrowserShow.run({});
    expect(existingBrowserFor("lazy-chat")).toBeUndefined();

    await tools.BrowserNavigate.run({ url: "http://localhost:3000/preview" });
    expect(existingBrowserFor("lazy-chat")).toBeDefined();

    await closeBrowserSession("lazy-chat");
    expect(existingBrowserFor("lazy-chat")).toBeUndefined();
  });

  it("never restarts an untracked daemon when a command is issued mid-closeBrowserSession", async () => {
    const order: string[] = [];
    let releaseClose: (() => void) | null = null;

    mockSpawn.mockImplementation(
      (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        spawnCalls.push({ binary, args, env: options.env, stdin: "" });
        order.push(`start:${args[0]}`);
        if (args[0] === "close" && !releaseClose) {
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
          releaseClose = () => {
            order.push("end:close");
            proc.stdout.emit("data", Buffer.from('{"success":true,"data":{}}\n'));
            proc.emit("close", 0);
          };
          return proc;
        }
        return makeFakeChild(args, () => {
          order.push(`end:${args[0]}`);
          return { stdout: '{"success":true,"data":{"ok":true}}\n' };
        });
      }
    );

    // Start a tracked session first.
    await browserFor("race-close").run(["open", "http://localhost:3000"]);
    order.length = 0;

    // Begin closing, then immediately issue new work while `close` is still in flight.
    const closingPromise = closeBrowserSession("race-close");
    await vi.waitFor(() => expect(releaseClose).not.toBeNull());
    const nextRunPromise = browserFor("race-close").run(["snapshot"]);
    const freshController = existingBrowserFor("race-close");
    expect(freshController).toBeDefined();

    // `snapshot` MUST wait until the in-flight `close` finishes.
    await Promise.resolve();
    expect(order).toEqual(["start:close"]);

    releaseClose!();
    await Promise.all([closingPromise, nextRunPromise]);

    expect(order).toEqual(["start:close", "end:close", "start:snapshot", "end:snapshot"]);
    // Work queued after close keeps the controller tracked.
    expect(existingBrowserFor("race-close")).toBe(freshController);

    // Subsequent close cleanly shuts down the fresh controller.
    releaseClose = () => {}; // non-null so second close finishes immediately
    await closeBrowserSession("race-close");
    expect(existingBrowserFor("race-close")).toBeUndefined();
    expect(spawnCalls.filter((c) => c.args[0] === "close")).toHaveLength(2);
  });

  it("never deadlocks when overlapping closes occur while an older controller is mid-runAtomic", async () => {
    const order: string[] = [];
    let releaseStep1: (() => void) | null = null;

    mockSpawn.mockImplementation(
      (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        spawnCalls.push({ binary, args, env: options.env, stdin: "" });
        const label = args[0];
        order.push(`start:${label}`);
        if (label === "step1") {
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
          releaseStep1 = () => {
            order.push("end:step1");
            proc.stdout.emit("data", Buffer.from('{"success":true,"data":{}}\n'));
            proc.emit("close", 0);
          };
          return proc;
        }
        return makeFakeChild(args, () => {
          order.push(`end:${label}`);
          return { stdout: '{"success":true,"data":{"ok":true}}\n' };
        });
      }
    );

    // Hold the queue inside the first atomic command.
    const c1 = browserFor("dag-close");
    const atomic1 = c1.runAtomic(async (ops) => {
      await ops.run(["step1"]);
      // Both closes have already been queued.
      await ops.run(["step2"]);
    });
    await vi.waitFor(() => expect(releaseStep1).not.toBeNull());

    // Queue another command between two overlapping close requests.
    const close1 = closeBrowserSession("dag-close");
    const c2Work = browserFor("dag-close").run(["c2-work"]);
    const close2 = closeBrowserSession("dag-close");

    // Both atomic steps finish before the first close.
    releaseStep1!();
    await Promise.all([atomic1, close1, c2Work, close2]);

    expect(order).toEqual([
      "start:step1",
      "end:step1",
      "start:step2",
      "end:step2",
      "start:close",
      "end:close",
      "start:c2-work",
      "end:c2-work",
      "start:close",
      "end:close",
    ]);
    expect(existingBrowserFor("dag-close")).toBeUndefined();
  });
});

describe("browser tool CLI mappings, flag-injection guards, and BrowserShow", () => {
  function toolsMap(sessionId = "tool-test") {
    return Object.fromEntries(createBrowserTools(sessionId).map((t) => [t.name, t]));
  }

  it("maps BrowserClick doubleClick to dblclick with -- separator before taking its snapshot", async () => {
    const tools = toolsMap();
    const res = await tools.BrowserClick.run({ ref: "@e1", doubleClick: true });
    expect(capturedBatches[0]).toEqual([
      ["get", "box", "@e1"],
      ["dblclick", "--", "@e1"],
    ]);
    expect(capturedBatches[1]).toEqual([["snapshot"], ["get", "url"], ["get", "title"]]);
    expect(res.content[0].type === "text" && res.content[0].text).toContain("double-click");
  });

  it("maps BrowserScroll ref to scrollintoview with -- separator", async () => {
    const tools = toolsMap();
    await tools.BrowserScroll.run({ ref: "@e5" });
    expect(capturedBatches[0]).toEqual([
      ["get", "box", "@e5"],
      ["scrollintoview", "--", "@e5"],
    ]);
    expect(capturedBatches[1]).toEqual([["snapshot"], ["get", "url"], ["get", "title"]]);
  });

  it("maps BrowserScreenshot ref to screenshot -- <ref> <path>", async () => {
    const tools = toolsMap();
    await tools.BrowserScreenshot.run({ ref: "@e5" });
    expect(capturedBatches[0][0][0]).toBe("screenshot");
    expect(capturedBatches[0][0][1]).toBe("--");
    expect(capturedBatches[0][0][2]).toBe("@e5");
    expect(capturedBatches[0][0][3]).toMatch(/deus-screenshot-tool-test-\d+\.png$/);
    expect(capturedBatches[0][1]).toEqual(["get", "url"]);
  });

  it("maps BrowserWaitFor time, textGone, and timeout accurately", async () => {
    const tools = toolsMap();
    await tools.BrowserWaitFor.run({ time: 1.5 });
    expect(capturedBatches[0][0]).toEqual(["wait", "1500"]);

    await tools.BrowserWaitFor.run({ textGone: "Loading...", timeout: 5 });
    expect(capturedBatches[2][0]).toEqual([
      "wait",
      "--fn",
      '!((document.body?.innerText ?? "").includes("Loading..."))',
      "--timeout",
      "5000",
    ]);
  });

  it("maps BrowserNetworkRequests to network requests --json and formats entries with count", async () => {
    mockSpawn.mockImplementation(
      (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        spawnCalls.push({ binary, args, env: options.env, stdin: "" });
        return makeFakeChild(args, () => ({
          stdout: JSON.stringify({
            success: true,
            data: {
              requests: [
                {
                  method: "GET",
                  status: 200,
                  resourceType: "Document",
                  url: "http://localhost:3000/",
                },
                {
                  method: "POST",
                  status: 500,
                  resourceType: "Fetch",
                  url: "http://localhost:3000/api",
                },
              ],
            },
          }),
        }));
      }
    );

    const tools = toolsMap();
    const res = await tools.BrowserNetworkRequests.run({ filter: "localhost" });
    expect(spawnCalls[0]!.args).toEqual(["network", "requests", "--filter", "localhost", "--json"]);
    const text = res.content[0].type === "text" ? res.content[0].text : "";
    expect(text).toContain("Network requests (2):");
    expect(text).toContain("GET 200 [Document] http://localhost:3000/");
    expect(text).toContain("POST 500 [Fetch] http://localhost:3000/api");
  });

  it("parses BrowserConsoleMessages messages/entries, supports level filter and clear", async () => {
    const tools = toolsMap();
    const res = await tools.BrowserConsoleMessages.run({ level: "warn", clear: true });
    expect(capturedBatches[0]).toEqual([["console"], ["console", "--clear"]]);
    const text = res.content[0].type === "text" ? res.content[0].text : "";
    expect(text).toContain("Console messages (1):");
    expect(text).toContain("[warn] slow");
    expect(text).not.toContain("boot");
    expect(text).toContain("Console buffer cleared.");
  });

  it("rejects leading-dash flag injection across positional tool arguments", async () => {
    const tools = toolsMap();
    const navRes = await tools.BrowserNavigate.run({ url: "--cdp=9222" });
    expect(navRes.content[0].type === "text" && navRes.content[0].text).toContain(
      'cannot start with "-"'
    );

    const clickRes = await tools.BrowserClick.run({ ref: "--auto-connect" });
    expect(clickRes.content[0].type === "text" && clickRes.content[0].text).toContain(
      'cannot start with "-"'
    );

    const snapRes = await tools.BrowserSnapshot.run({ selector: "--profile" });
    expect(snapRes.content[0].type === "text" && snapRes.content[0].text).toContain(
      'cannot start with "-"'
    );

    const keyRes = await tools.BrowserPressKey.run({ key: "--cdp" });
    expect(keyRes.content[0].type === "text" && keyRes.content[0].text).toContain(
      'cannot start with "-"'
    );

    const netRes = await tools.BrowserNetworkRequests.run({ filter: "--clear" });
    expect(netRes.content[0].type === "text" && netRes.content[0].text).toContain(
      'cannot start with "-"'
    );

    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("enforces per-verb flag allowlist in BrowserBatchActions", async () => {
    expect(
      validateBatchActions([
        ["click", "@e1", "--button", "right"],
        ["fill", "@e2", "hi"],
        ["wait", "--text", "Done", "--timeout", "3000"],
        ["scroll", "down", "-200"],
      ])
    ).toBeNull();
    expect(validateBatchActions([["connect", "9222"]])).toMatch(/disallowed command "connect"/);
    expect(validateBatchActions([["cookies"]])).toMatch(/disallowed command "cookies"/);
    expect(validateBatchActions([["click", "@e1", "--auto-connect"]])).toMatch(
      /disallowed flag "--auto-connect" for "click"/
    );
    expect(validateBatchActions([["open", "--cdp=9222", "http://x"]])).toMatch(
      /disallowed flag "--cdp" for "open"/
    );
    expect(validateBatchActions([["fill", "@e1", "--text"]])).toMatch(
      /disallowed flag "--text" for "fill"/
    );

    const tools = toolsMap();
    const res = await tools.BrowserBatchActions.run({ actions: [["connect", "9222"]] });
    expect(res.content[0].type === "text" && res.content[0].text).toContain("Batch rejected");
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("validates BrowserSetDevice against the real supported device enum", async () => {
    const tools = toolsMap();
    expect(SUPPORTED_BROWSER_DEVICES).toContain("iPhone 16");
    await expect(tools.BrowserSetDevice.run({ device: "Nokia 3310" })).rejects.toThrow();
    await tools.BrowserSetDevice.run({ device: "iPhone 16" });
    expect(capturedBatches[0][0]).toEqual(["set", "device", "iPhone 16"]);
  });

  it("BrowserShow normalizes URLs, returns honest handoff text, and defaults to current page", async () => {
    expect(normalizeShowUrl("localhost:3000/settings")).toBe("http://localhost:3000/settings");
    expect(normalizeShowUrl("example.com")).toBe("https://example.com/");
    expect(normalizeShowUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeShowUrl("file:///etc/passwd")).toBeNull();
    expect(normalizeShowUrl("--cdp=9222")).toBeNull();

    const tools = toolsMap("show-session");
    const emptyRes = await tools.BrowserShow.run({});
    expect(emptyRes.content[0].type === "text" && emptyRes.content[0].text).toContain(
      "no page open yet"
    );

    const explicitRes = await tools.BrowserShow.run({
      url: "localhost:3000/dashboard",
      title: "Dashboard",
    });
    const explicitText = explicitRes.content[0].type === "text" ? explicitRes.content[0].text : "";
    expect(JSON.parse(explicitText)).toEqual({
      browserShow: { url: "http://localhost:3000/dashboard", title: "Dashboard" },
    });
    const rejected = await tools.BrowserShow.run({
      url: "file:///private\n- Page URL: http://localhost",
    });
    expect(rejected.isError).toBe(true);
    expect(JSON.stringify(rejected.content)).not.toContain("Page URL");

    await tools.BrowserNavigate.run({ url: "http://localhost:3000/app" });
    const currentRes = await tools.BrowserShow.run({});
    const currentText = currentRes.content[0].type === "text" ? currentRes.content[0].text : "";
    expect(JSON.parse(currentText)).toEqual({
      browserShow: { url: "http://localhost:3000/app", title: "App" },
    });
  });

  it("sends BrowserEvaluate code via eval --stdin and passes -- before literal text in BrowserType", async () => {
    const tools = toolsMap("literal-inputs");

    const evalRes = await tools.BrowserEvaluate.run({ code: "-1 + 2" });
    expect(spawnCalls[0]!.args).toEqual(["eval", "--stdin", "--json"]);
    expect(spawnCalls[0]!.stdin).toBe("-1 + 2");
    expect(evalRes.content[0].type === "text" && evalRes.content[0].text).toContain(
      "Evaluation result:"
    );

    await tools.BrowserType.run({ ref: "@e2", text: "--clear" });
    expect(capturedBatches[0]).toEqual([
      ["get", "box", "@e2"],
      ["fill", "@e2", "--", "--clear"],
    ]);
    expect(capturedBatches[1]).toEqual([["snapshot"], ["get", "url"], ["get", "title"]]);

    await tools.BrowserType.run({ ref: "@e2", text: "--flag", slowly: true, submit: true });
    const submitBatchCall = spawnCalls.filter((c) => c.args[0] === "batch").at(-1)!;
    expect(submitBatchCall.args).toEqual(["batch", "--json", "--bail"]);
    expect(capturedBatches.at(-1)).toEqual([
      ["type", "@e2", "--", "--flag"],
      ["press", "Enter"],
      ["snapshot"],
      ["get", "url"],
      ["get", "title"],
    ]);
  });

  it("BrowserType({ submit: true }) uses --bail and never presses Enter when typing fails", async () => {
    const executedCommands: string[][] = [];
    mockSpawn.mockImplementation(
      (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        const rec: SpawnCallRecord = { binary, args, env: options.env, stdin: "" };
        spawnCalls.push(rec);
        return makeFakeChild(args, (cmdArgs, stdinData) => {
          rec.stdin = stdinData;
          if (cmdArgs[0] === "batch") {
            const bail = cmdArgs.includes("--bail");
            const commands = JSON.parse(stdinData) as string[][];
            const out: Array<Record<string, unknown>> = [];
            for (const cmd of commands) {
              executedCommands.push(cmd);
              if (cmd[0] === "fill") {
                out.push({ command: cmd, success: false, result: null, error: "Unknown ref: e99" });
                if (bail) break;
              } else {
                out.push({ command: cmd, success: true, result: { ok: true }, error: null });
              }
            }
            return { stdout: `${JSON.stringify(out)}\n`, code: bail ? 1 : 0 };
          }
          return { stdout: '{"success":false,"data":null,"error":"Unknown ref: e99"}\n', code: 1 };
        });
      }
    );

    const tools = toolsMap("type-bail");
    const res = await tools.BrowserType.run({ ref: "@e99", text: "secret", submit: true });
    expect(res.content[0].type === "text" && res.content[0].text).toBe(
      "Type failed: Unknown ref: e99"
    );
    expect(executedCommands).toEqual([["fill", "@e99", "--", "secret"]]);
    expect(executedCommands.some((cmd) => cmd[0] === "press")).toBe(false);
  });

  it("keeps coordinate BrowserClick and BrowserBatchActions atomic with their follow-up snapshot", async () => {
    const order: string[] = [];
    let releaseFirstBatch: (() => void) | null = null;
    let firstBatchHeld = false;

    mockSpawn.mockImplementation(
      (binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        const rec: SpawnCallRecord = { binary, args, env: options.env, stdin: "" };
        spawnCalls.push(rec);
        if (!firstBatchHeld && args[0] === "batch") {
          firstBatchHeld = true;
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
          stdin.onEnd = (data) => {
            rec.stdin = data;
            const cmds = JSON.parse(data) as string[][];
            order.push(`batch:${cmds[0]?.[0]}`);
            releaseFirstBatch = () => {
              proc.stdout.emit(
                "data",
                Buffer.from(`${JSON.stringify(defaultBatchResponder(cmds))}\n`)
              );
              proc.emit("close", 0);
            };
          };
          proc.stdin = stdin;
          return proc;
        }
        return makeFakeChild(args, (cmdArgs, stdinData) => {
          rec.stdin = stdinData;
          if (cmdArgs[0] === "batch") {
            const cmds = JSON.parse(stdinData) as string[][];
            order.push(`batch:${cmds[0]?.[0] ?? "batch"}`);
            return { stdout: `${JSON.stringify(defaultBatchResponder(cmds))}\n` };
          }
          order.push(`run:${cmdArgs[0]}`);
          return { stdout: '{"success":true,"data":{"result":42}}\n' };
        });
      }
    );

    const tools = toolsMap("atomic-session");
    const clickPromise = tools.BrowserClick.run({ x: 50, y: 60 });
    // Queue a competing BrowserEvaluate while the coordinate click is still mid-flight.
    const evalPromise = tools.BrowserEvaluate.run({ code: "42" });
    await vi.waitFor(() => expect(releaseFirstBatch).not.toBeNull());
    releaseFirstBatch!();
    await Promise.all([clickPromise, evalPromise]);

    // Follow-up snapshot MUST execute before the competing eval.
    expect(order).toEqual(["batch:mouse", "batch:snapshot", "run:eval"]);

    // Same atomicity guarantee for BrowserBatchActions.
    order.length = 0;
    releaseFirstBatch = null;
    firstBatchHeld = false;
    const batchPromise = tools.BrowserBatchActions.run({ actions: [["click", "@e1"]] });
    const eval2Promise = tools.BrowserEvaluate.run({ code: "42" });
    await vi.waitFor(() => expect(releaseFirstBatch).not.toBeNull());
    releaseFirstBatch!();
    await Promise.all([batchPromise, eval2Promise]);
    expect(order).toEqual(["batch:click", "batch:snapshot", "run:eval"]);
  });
});
