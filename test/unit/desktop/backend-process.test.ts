import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  mockApp,
  mockBrowserWindow,
  mockSpawn,
  mockExecFile,
  mockPushCredentials,
  mockRequestSessionRefresh,
  mockSetToken,
} = vi.hoisted(() => ({
  mockApp: {
    isPackaged: true,
    getPath: vi.fn((name: string) =>
      name === "userData" ? "/Users/test/Library/Application Support/Deus" : "/tmp"
    ),
  },
  mockBrowserWindow: {
    getAllWindows: vi.fn(() => []),
  },
  mockSpawn: vi.fn(),
  // The login shell that shell sync asks for its PATH (shell-env.ts).
  mockExecFile: vi.fn(),
  mockPushCredentials: vi.fn(async () => true),
  mockRequestSessionRefresh: vi.fn(async () => {}),
  mockSetToken: vi.fn(),
}));

vi.mock("electron", () => ({
  app: mockApp,
  BrowserWindow: mockBrowserWindow,
}));

vi.mock("child_process", () => ({
  spawn: mockSpawn,
  execFile: mockExecFile,
}));

vi.mock("../../../apps/desktop/main/deus-cloud-provision", () => ({
  pushCloudCredentialsToBackend: mockPushCredentials,
  requestCloudSessionRefresh: mockRequestSessionRefresh,
  setBackendAuthToken: mockSetToken,
}));

import { spawnBackend, stopBackend } from "../../../apps/desktop/main/backend-process";

const originalEnv = { ...process.env };
const originalPlatform = process.platform;
const originalResourcesPath = (process as { resourcesPath?: string }).resourcesPath;
const tempRoots: string[] = [];

function createTempResourcesRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "deus-desktop-backend-"));
  tempRoots.push(root);
  const resourcesPath = path.join(root, "Resources");
  mkdirSync(path.join(resourcesPath, "bin"), { recursive: true });
  return resourcesPath;
}

function createRuntimeExecutable(resourcesPath: string): string {
  const runtimePath = path.join(resourcesPath, "bin", "deus-runtime");
  writeFileSync(runtimePath, "#!/bin/sh\n");
  chmodSync(runtimePath, 0o755);
  return runtimePath;
}

function createFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    written: () => string;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  let written = "";
  child.stdin.on("data", (chunk) => (written += chunk));
  child.written = () => written;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn((signal: NodeJS.Signals = "SIGTERM") => {
    child.signalCode = signal;
    child.emit("exit", null, signal);
    return true;
  });
  return child;
}

afterEach(async () => {
  await stopBackend();
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
  mockSpawn.mockReset();
  mockApp.isPackaged = true;
  mockApp.getPath.mockClear();
  mockBrowserWindow.getAllWindows.mockClear();
  process.env = { ...originalEnv };
  Object.defineProperty(process, "platform", {
    configurable: true,
    enumerable: true,
    value: originalPlatform,
  });
  if (originalResourcesPath === undefined) {
    delete (process as { resourcesPath?: string }).resourcesPath;
  } else {
    (process as { resourcesPath?: string }).resourcesPath = originalResourcesPath;
  }
});

describe("desktop backend process", () => {
  it("waits for a stuck turn to drain and its agent to exit before quitting", async () => {
    const resourcesPath = createTempResourcesRoot();
    createRuntimeExecutable(resourcesPath);
    (process as { resourcesPath?: string }).resourcesPath = resourcesPath;
    const child = createFakeChild();
    child.kill.mockImplementation(() => true);
    mockSpawn.mockReturnValue(child);
    vi.useFakeTimers();
    const starting = spawnBackend();
    child.stdout.write("[BACKEND_PORT]45678\n");
    await starting;

    let stopped = false;
    const stopping = stopBackend().then(() => {
      stopped = true;
    });
    try {
      await vi.advanceTimersByTimeAsync(13_000);
      expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
      expect(stopped).toBe(false);
    } finally {
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await stopping;
      vi.useRealTimers();
    }
    expect(stopped).toBe(true);
  });

  it("hands credentials to a restarted backend with that backend's token", async () => {
    // A fresh module: stopBackend() in afterEach leaves the shared one quitting.
    vi.resetModules();
    const backend = await import("../../../apps/desktop/main/backend-process");
    vi.useFakeTimers();
    try {
      const resourcesPath = createTempResourcesRoot();
      createRuntimeExecutable(resourcesPath);
      (process as { resourcesPath?: string }).resourcesPath = resourcesPath;
      const first = createFakeChild();
      const second = createFakeChild();
      mockSpawn.mockReturnValueOnce(first).mockReturnValueOnce(second);
      const starting = backend.spawnBackend({ agentBrowserPort: 43210 });
      first.stdout.write("[BACKEND_PORT]45678\n");
      await starting;

      let tokenAtPush: string | undefined;
      mockPushCredentials.mockImplementationOnce(async () => {
        tokenAtPush = mockSetToken.mock.lastCall?.[0];
        return true;
      });
      first.exitCode = 1;
      first.emit("exit", 1, null);
      expect(mockSetToken).toHaveBeenLastCalledWith(null);
      await vi.advanceTimersByTimeAsync(1_000);
      second.stdout.write("[BACKEND_PORT]45679\n");
      await vi.waitFor(() => expect(mockPushCredentials).toHaveBeenCalled());

      // The route refuses any other token, so the push must carry the new one.
      expect(tokenAtPush).toBeTruthy();
      expect(`${tokenAtPush}\n`).toBe(second.written());
      expect(second.written()).not.toBe(first.written());
      expect(
        mockSpawn.mock.calls.map(([, , options]) => options.env.DEUS_AGENT_BROWSER_PORT)
      ).toEqual(["43210", "43210"]);
      expect(process.env.DEUS_BACKEND_PORT).toBe("45679");
    } finally {
      vi.useRealTimers();
      await backend.stopBackend();
    }
  });

  it("gives the backend a stdin pipe and the flag that stops it when the desktop ends", async () => {
    const resourcesPath = createTempResourcesRoot();
    createRuntimeExecutable(resourcesPath);
    (process as { resourcesPath?: string }).resourcesPath = resourcesPath;
    process.env.DEUS_STOP_ON_STDIN_END = "0";
    const child = createFakeChild();
    mockSpawn.mockReturnValue(child);
    const starting = spawnBackend();
    child.stdout.write("[BACKEND_PORT]45678\n");
    await starting;

    const [, , options] = mockSpawn.mock.calls[0];
    expect(options.stdio).toEqual(["pipe", "pipe", "pipe"]);
    expect(options.env.DEUS_STOP_ON_STDIN_END).toBe("1");
  });

  describe("restarts", () => {
    async function freshBackend() {
      // A fresh module: stopBackend() in afterEach leaves the shared one quitting.
      vi.resetModules();
      const backend = await import("../../../apps/desktop/main/backend-process");
      const resourcesPath = createTempResourcesRoot();
      createRuntimeExecutable(resourcesPath);
      (process as { resourcesPath?: string }).resourcesPath = resourcesPath;
      const children: ReturnType<typeof createFakeChild>[] = [];
      mockSpawn.mockImplementation(() => {
        const child = createFakeChild();
        children.push(child);
        return child;
      });
      return { backend, children };
    }

    function crash(child: ReturnType<typeof createFakeChild>) {
      child.exitCode = 1;
      child.emit("exit", 1, null);
    }

    it("does not spawn after Quit while a retry waits for the timed-out backend to exit", async () => {
      const { backend, children } = await freshBackend();
      vi.useFakeTimers();
      try {
        const starting = backend.spawnBackend();
        children[0].stdout.write("[BACKEND_PORT]40000\n");
        await starting;
        crash(children[0]);
        await vi.advanceTimersByTimeAsync(1_000);

        const stalled = children[1];
        stalled.kill.mockImplementation(() => true);
        await vi.advanceTimersByTimeAsync(30_000);
        const beforeRetry = stalled.kill.mock.calls.length;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(stalled.kill.mock.calls.length).toBe(beforeRetry + 1);
        const quitting = backend.stopBackend();
        crash(stalled);
        await quitting;
        expect(mockSpawn).toHaveBeenCalledTimes(2);
      } finally {
        if (children[1]?.exitCode === null) crash(children[1]);
        await backend.stopBackend();
        vi.useRealTimers();
      }
    });

    it("stops after five restarts when each backend crashes soon after starting", async () => {
      const { backend, children } = await freshBackend();
      vi.useFakeTimers();
      try {
        const onReady = vi.fn();
        const starting = backend.spawnBackend({ onReady, onExit: () => {} });
        children[0].stdout.write("[BACKEND_PORT]40000\n");
        await starting;

        for (let attempt = 1; attempt <= 5; attempt++) {
          await vi.advanceTimersByTimeAsync(5_000); // up a few seconds, then down
          crash(children[attempt - 1]);
          await vi.advanceTimersByTimeAsync(1000 * 2 ** (attempt - 1));
          await vi.waitFor(() => expect(children).toHaveLength(attempt + 1));
          children[attempt].stdout.write(`[BACKEND_PORT]${40000 + attempt}\n`);
          await vi.waitFor(() => expect(onReady).toHaveBeenLastCalledWith(40000 + attempt));
        }

        crash(children[5]);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(children).toHaveLength(6);
        expect(onReady.mock.calls.map(([port]) => port)).toEqual([
          40000, 40001, 40002, 40003, 40004, 40005,
        ]);
      } finally {
        vi.useRealTimers();
        await backend.stopBackend();
      }
    });

    it("keeps restarting a backend that stays up for a minute between crashes", async () => {
      const { backend, children } = await freshBackend();
      vi.useFakeTimers();
      try {
        const starting = backend.spawnBackend({ onExit: () => {} });
        children[0].stdout.write("[BACKEND_PORT]40000\n");
        await starting;

        for (let restart = 1; restart <= 7; restart++) {
          await vi.advanceTimersByTimeAsync(60_000);
          crash(children[restart - 1]);
          await vi.advanceTimersByTimeAsync(1_000);
          await vi.waitFor(() => expect(children).toHaveLength(restart + 1));
          children[restart].stdout.write(`[BACKEND_PORT]${40000 + restart}\n`);
        }
        expect(children).toHaveLength(8);
      } finally {
        vi.useRealTimers();
        await backend.stopBackend();
      }
    });
  });

  it("starts packaged backend through bundled deus-runtime without Electron-as-Node", async () => {
    Object.defineProperty(process, "platform", {
      configurable: true,
      enumerable: true,
      value: "darwin",
    });
    const resourcesPath = createTempResourcesRoot();
    const runtimePath = createRuntimeExecutable(resourcesPath);
    (process as { resourcesPath?: string }).resourcesPath = resourcesPath;
    process.env.PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin";
    process.env.ELECTRON_RUN_AS_NODE = "1";
    process.env.DATABASE_PATH = "/tmp/stale.db";
    process.env.DEUS_BUNDLED_BIN_DIR = "/tmp/stale-bin";
    process.env.DEUS_BACKEND_PORT = "45678";
    process.env.DEUS_DATA_DIR = "/tmp/stale-data";
    process.env.DEUS_PACKAGED = "stale-packaged";
    process.env.DEUS_RESOURCES_PATH = "/tmp/stale-resources";
    process.env.DEUS_RUNTIME_EXECUTABLE = "/tmp/stale-runtime";
    process.env.NODE_PATH = "/tmp/stale-node-modules";
    process.env.NODE_ENV = "development";
    process.env.PORT = "45678";
    // A packaged app trusts only its own window, whatever the shell says.
    process.env.ELECTRON_RENDERER_URL = "http://localhost:1420";
    process.env.DEUS_WEB_ORIGINS = "https://evil.example";

    const child = createFakeChild();
    mockSpawn.mockReturnValue(child);

    const resultPromise = spawnBackend();
    child.stdout.write("[BACKEND_PORT]45678\n");
    const result = await resultPromise;

    expect(result.port).toBe(45678);
    expect(mockSpawn).toHaveBeenCalledOnce();
    const [command, args, options] = mockSpawn.mock.calls[0];
    expect(command).toBe(runtimePath);
    expect(args).toEqual(["backend"]);
    expect(options.cwd).toBe("/Users/test/Library/Application Support/Deus");
    expect(options.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(options.env.DEUS_BACKEND_PORT).toBeUndefined();
    expect(options.env.DEUS_DATA_DIR).toBeUndefined();
    expect(options.env.NODE_PATH).toBeUndefined();
    expect(options.env.DEUS_PACKAGED).toBe("1");
    expect(options.env.NODE_ENV).toBe("production");
    expect(options.env.DEUS_RESOURCES_PATH).toBe(resourcesPath);
    expect(options.env.DEUS_RUNTIME_EXECUTABLE).toBe(runtimePath);
    expect(options.env.DEUS_BUNDLED_BIN_DIR).toBe(path.join(resourcesPath, "bin"));
    expect(options.env.DATABASE_PATH).toBe("/Users/test/Library/Application Support/Deus/deus.db");
    // The spawn token is the first line on its stdin, and in no environment.
    const token = child.written().trim();
    expect(child.written()).toMatch(/^[0-9a-f]{48}\n$/);
    expect(Object.values(options.env)).not.toContain(token);
    expect(mockSetToken).toHaveBeenLastCalledWith(token);
    expect(options.env.PATH).toBe(
      `${path.join(resourcesPath, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`
    );
    expect(options.env.PORT).toBe("0");
    expect(options.env.DEUS_WEB_ORIGINS).toBe("app://deus");
  });

  it("starts the dev backend on the system Node, not Electron", async () => {
    mockApp.isPackaged = false;
    const root = mkdtempSync(path.join(os.tmpdir(), "deus-desktop-dev-node-"));
    tempRoots.push(root);
    const emptyDir = path.join(root, "empty");
    const nodeDir = path.join(root, "node-bin");
    mkdirSync(emptyDir);
    mkdirSync(nodeDir);
    const nodePath = path.join(nodeDir, "node");
    writeFileSync(nodePath, "#!/bin/sh\n");
    chmodSync(nodePath, 0o755);
    process.env.DEUS_BUNDLED_BIN_DIR = emptyDir;
    process.env.PATH = [emptyDir, nodeDir].join(path.delimiter);
    process.env.ELECTRON_RENDERER_URL = "http://localhost:1421/";
    delete process.env.ELECTRON_RUN_AS_NODE;
    const child = createFakeChild();
    mockSpawn.mockReturnValue(child);

    const starting = spawnBackend();
    child.stdout.write("[BACKEND_PORT]45678\n");
    await starting;

    const [command, args, options] = mockSpawn.mock.calls[0];
    expect(command).toBe(nodePath);
    expect(args).toHaveLength(1);
    expect(args[0]).toMatch(/apps[\\/]backend[\\/]server\.cjs$/);
    expect(options.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    // Vite's origin, the one the dev window loads from.
    expect(options.env.DEUS_WEB_ORIGINS).toBe("http://localhost:1421");
  });

  it("says what to install when the dev backend finds no node", async () => {
    mockApp.isPackaged = false;
    const root = mkdtempSync(path.join(os.tmpdir(), "deus-desktop-dev-node-"));
    tempRoots.push(root);
    process.env.DEUS_BUNDLED_BIN_DIR = root;
    process.env.PATH = root;

    await expect(spawnBackend()).rejects.toThrow(/no `node` is on the PATH\. Install Node 22/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("starts the dev backend on the launch PATH's node when shell sync put another first", async () => {
    mockApp.isPackaged = false;
    const root = mkdtempSync(path.join(os.tmpdir(), "deus-desktop-dev-node-"));
    tempRoots.push(root);
    const emptyDir = path.join(root, "empty");
    const terminalNodeDir = path.join(root, "terminal-node");
    const shellNodeDir = path.join(root, "login-shell-node");
    for (const dir of [emptyDir, terminalNodeDir, shellNodeDir]) mkdirSync(dir);
    for (const dir of [terminalNodeDir, shellNodeDir]) {
      writeFileSync(path.join(dir, "node"), "#!/bin/sh\n");
      chmodSync(path.join(dir, "node"), 0o755);
    }
    const shellPath = [shellNodeDir, terminalNodeDir].join(path.delimiter);
    Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
    delete process.env.DEUS_PACKAGED;
    process.env.DEUS_BUNDLED_BIN_DIR = emptyDir;
    process.env.PATH = terminalNodeDir;
    mockExecFile.mockImplementation((file: string, _args: string[], ...rest: unknown[]) => {
      const callback = rest.at(-1) as (err: Error | null, out: { stdout: string }) => void;
      callback(null, {
        stdout: file === "dscl" ? "UserShell: /bin/zsh\n" : `__PATH__=${shellPath}\n`,
      });
    });
    // Fresh modules: the launch PATH is kept once per process, at the first sync.
    vi.resetModules();
    const shellEnv = await import("../../../apps/desktop/main/shell-env");
    const backend = await import("../../../apps/desktop/main/backend-process");
    await shellEnv.syncShellEnvironment();
    expect(process.env.PATH).toBe(shellPath);
    const child = createFakeChild();
    mockSpawn.mockReturnValue(child);

    try {
      const starting = backend.spawnBackend();
      child.stdout.write("[BACKEND_PORT]45678\n");
      await starting;

      const [command, , options] = mockSpawn.mock.calls[0];
      expect(command).toBe(path.join(terminalNodeDir, "node"));
      // The backend's own PATH is still built from the synced one.
      expect(options.env.PATH.split(path.delimiter).indexOf(shellNodeDir)).toBeLessThan(
        options.env.PATH.split(path.delimiter).indexOf(terminalNodeDir)
      );
    } finally {
      await backend.stopBackend();
      mockExecFile.mockReset();
    }
  });

  it("starts packaged Linux backend through bundled deus-runtime", async () => {
    Object.defineProperty(process, "platform", {
      configurable: true,
      enumerable: true,
      value: "linux",
    });
    const resourcesPath = createTempResourcesRoot();
    const runtimePath = createRuntimeExecutable(resourcesPath);
    (process as { resourcesPath?: string }).resourcesPath = resourcesPath;
    const child = createFakeChild();
    mockSpawn.mockReturnValue(child);

    const resultPromise = spawnBackend();
    child.stdout.write("[BACKEND_PORT]45678\n");
    await resultPromise;

    const [command, args, options] = mockSpawn.mock.calls[0];
    expect(command).toBe(runtimePath);
    expect(args).toEqual(["backend"]);
    expect(options.env.DEUS_PACKAGED).toBe("1");
    expect(options.env.DEUS_BUNDLED_BIN_DIR).toBe(path.join(resourcesPath, "bin"));
    expect(options.env.PATH).toBe(
      `${path.join(resourcesPath, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`
    );
  });

  it("fails before spawning when packaged deus-runtime is missing", async () => {
    Object.defineProperty(process, "platform", {
      configurable: true,
      enumerable: true,
      value: "darwin",
    });
    const resourcesPath = createTempResourcesRoot();
    (process as { resourcesPath?: string }).resourcesPath = resourcesPath;

    await expect(spawnBackend()).rejects.toThrow(
      /deus-runtime executable is missing or not executable/
    );
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("fails before spawning when packaged deus-runtime is not executable", async () => {
    Object.defineProperty(process, "platform", {
      configurable: true,
      enumerable: true,
      value: "darwin",
    });
    const resourcesPath = createTempResourcesRoot();
    const runtimePath = path.join(resourcesPath, "bin", "deus-runtime");
    writeFileSync(runtimePath, "#!/bin/sh\n");
    chmodSync(runtimePath, 0o644);
    (process as { resourcesPath?: string }).resourcesPath = resourcesPath;

    await expect(spawnBackend()).rejects.toThrow(
      /deus-runtime executable is missing or not executable/
    );
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("fails before spawning when packaged deus-runtime points at a directory", async () => {
    Object.defineProperty(process, "platform", {
      configurable: true,
      enumerable: true,
      value: "darwin",
    });
    const resourcesPath = createTempResourcesRoot();
    mkdirSync(path.join(resourcesPath, "bin", "deus-runtime"));
    (process as { resourcesPath?: string }).resourcesPath = resourcesPath;

    await expect(spawnBackend()).rejects.toThrow(
      /deus-runtime executable is missing or not executable/
    );
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("intercepts backend session-refresh requests on stdout without logging them", async () => {
    vi.resetModules();
    const backend = await import("../../../apps/desktop/main/backend-process");
    const resourcesPath = createTempResourcesRoot();
    createRuntimeExecutable(resourcesPath);
    (process as { resourcesPath?: string }).resourcesPath = resourcesPath;
    const child = createFakeChild();
    mockSpawn.mockReturnValue(child);
    mockRequestSessionRefresh.mockClear();

    const logged: string[] = [];
    try {
      const starting = backend.spawnBackend({
        onStdoutLine: (_source, line) => logged.push(line),
      });
      child.stdout.write("[BACKEND_PORT]45678\n");
      await starting;

      child.stdout.write("DEUS_SESSION_REFRESH_NEEDED\n");
      await vi.waitFor(() => expect(mockRequestSessionRefresh).toHaveBeenCalledOnce());
      expect(logged).not.toContain("DEUS_SESSION_REFRESH_NEEDED");
    } finally {
      await backend.stopBackend();
    }
  });
});
