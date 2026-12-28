const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { assertFirstUseClis } = require("../engine-ready.cjs");

const PROJECT_ROOT = path.resolve(__dirname, "../../../..");
const DEFAULT_RUNTIME_TIMEOUT_MS = 45_000;
const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const PACKAGED_SYSTEM_PATHS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const RUNTIME_ENV_DENYLIST = [
  "BUN_OPTIONS",
  "DATABASE_PATH",
  "DEUS_BACKEND_PORT",
  "DEUS_BUNDLED_BIN_DIR",
  "DEUS_DATA_DIR",
  "DEUS_PACKAGED",
  "DEUS_RESOURCES_PATH",
  "DEUS_RUNTIME",
  "DEUS_RUNTIME_EXECUTABLE",
  "ELECTRON_RUN_AS_NODE",
  "NODE_PATH",
  "PORT",
];
const OBSOLETE_RUNTIME_PATTERNS = [
  /spawn (codex|claude).*ENOENT/,
  /ELECTRON_RUN_AS_NODE/,
  /resources\/backend/,
  /global CLI/,
];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertExecutable(filePath, label) {
  assert(fs.existsSync(filePath), `Missing ${label}: ${filePath}`);
  const stat = fs.statSync(filePath);
  assert(stat.isFile(), `${label} is not a regular file: ${filePath}`);
  assert((stat.mode & 0o111) !== 0, `${label} is not executable: ${filePath}`);
}

function resolveDefaultAppPath() {
  const candidates =
    process.arch === "arm64"
      ? ["mac-arm64", "mac"]
      : process.arch === "x64"
        ? ["mac-x64", "mac"]
        : ["mac"];

  for (const directory of candidates) {
    const appPath = path.join(PROJECT_ROOT, "dist-electron", directory, "Deus.app");
    if (fs.existsSync(appPath)) return appPath;
  }
  return path.join(PROJECT_ROOT, "dist-electron", candidates[0], "Deus.app");
}

function deterministicRuntimePath(binDir) {
  return [binDir, ...PACKAGED_SYSTEM_PATHS].join(path.delimiter);
}

function scrubRuntimeEnv(env) {
  for (const key of RUNTIME_ENV_DENYLIST) {
    delete env[key];
  }
  return env;
}

function runtimeEnv(binDir, extraEnv = {}) {
  const env = scrubRuntimeEnv({ ...process.env });
  if (binDir) {
    env.DEUS_BUNDLED_BIN_DIR = binDir;
    env.PATH = deterministicRuntimePath(binDir);
  }
  return { ...env, ...extraEnv, DEUS_VAULT_NO_KEYCHAIN: "1" };
}

function firstUseEnv(root) {
  return {
    AGENT_SERVER_CACHE_DIR: path.join(root, "agent-cache"),
    AGENT_SERVER_BUNDLE_DIR: "",
    CLAUDE_CLI_PATH: "",
    CODEX_CLI_PATH: "",
    ANTIGRAVITY_CLI_PATH: "",
  };
}

function packagedDesktopEnv(tempHome) {
  return runtimeEnv(null, {
    ...firstUseEnv(tempHome),
    HOME: tempHome,
    PATH: PACKAGED_SYSTEM_PATHS.join(path.delimiter),
  });
}

function formatRuntimeFailure(runtimeBin, args, reason, stdout, stderr) {
  return `${path.basename(runtimeBin)} ${args.join(" ")} ${reason} stdout=${stdout
    .trim()
    .slice(-4000)} stderr=${stderr.trim().slice(-4000)}`;
}

async function runRuntimeCommand(runtimeBin, args, binDir, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RUNTIME_TIMEOUT_MS;
  const child = spawn(runtimeBin, args, {
    cwd: path.dirname(runtimeBin),
    detached: process.platform !== "win32",
    env: runtimeEnv(binDir, options.env),
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";

  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      };
      const timeout = setTimeout(() => {
        fail(
          new Error(
            formatRuntimeFailure(runtimeBin, args, `timed out after ${timeoutMs}ms`, stdout, stderr)
          )
        );
      }, timeoutMs);

      child.stdout.on("data", (data) => {
        stdout += data.toString();
      });
      child.stderr.on("data", (data) => {
        stderr += data.toString();
      });
      child.on("error", (error) => {
        fail(
          new Error(
            formatRuntimeFailure(
              runtimeBin,
              args,
              `failed to spawn: error=${error.code || error.message}`,
              stdout,
              stderr
            )
          )
        );
      });
      child.on("exit", (code, signal) => {
        if (settled) return;
        if (code === 0) {
          settled = true;
          clearTimeout(timeout);
          resolve(stdout.trim());
          return;
        }
        fail(
          new Error(
            formatRuntimeFailure(
              runtimeBin,
              args,
              `failed: status=${code} signal=${signal ?? "none"}`,
              stdout,
              stderr
            )
          )
        );
      });
    });
  } finally {
    await stopChild(child, options.stopTimeoutMs);
  }
}

async function waitForRuntimePatterns(runtimeBin, args, binDir, patterns, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RUNTIME_TIMEOUT_MS;
  const obsoletePatterns = options.obsoletePatterns ?? OBSOLETE_RUNTIME_PATTERNS;
  const obsoleteLabel = options.obsoleteLabel ?? "Runtime smoke";
  const child = spawn(runtimeBin, args, {
    cwd: path.dirname(runtimeBin),
    detached: process.platform !== "win32",
    env: runtimeEnv(binDir, firstUseEnv(options.dataDir)),
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  const matched = new Set();

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      let completing = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      };
      const timeout = setTimeout(() => {
        settled = true;
        const missing = patterns
          .filter((_, index) => !matched.has(index))
          .map((pattern) => pattern.toString());
        reject(
          new Error(
            formatRuntimeFailure(
              runtimeBin,
              args,
              `did not reach readiness. missing=${missing.join(", ") || "none"}`,
              stdout,
              stderr
            )
          )
        );
      }, timeoutMs);
      const inspectOutput = () => {
        if (settled || completing) return;
        const output = `${stdout}\n${stderr}`;
        for (const pattern of obsoletePatterns) {
          if (pattern.test(output)) {
            fail(new Error(`${obsoleteLabel} used obsolete runtime path: ${pattern}`));
            return;
          }
        }
        patterns.forEach((pattern, index) => {
          if (pattern.test(output)) matched.add(index);
        });
        if (matched.size !== patterns.length) return;

        completing = true;
        clearTimeout(timeout);
        Promise.resolve(options.onReady?.(output))
          .then(() => {
            if (settled) return;
            settled = true;
            resolve();
          })
          .catch(fail);
      };

      child.stdout.on("data", (data) => {
        stdout += data.toString();
        inspectOutput();
      });
      child.stderr.on("data", (data) => {
        stderr += data.toString();
        inspectOutput();
      });
      child.on("error", fail);
      child.on("exit", (code, signal) => {
        if (settled || matched.size === patterns.length) return;
        fail(
          new Error(
            formatRuntimeFailure(
              runtimeBin,
              args,
              `exited before readiness: code=${code} signal=${signal}`,
              stdout,
              stderr
            )
          )
        );
      });
    });
  } finally {
    await stopChild(child, options.stopTimeoutMs);
  }

  return `${stdout}\n${stderr}`;
}

function killChildTree(child, signal) {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to the direct child if process-group termination is unavailable.
    }
  }
  child.kill(signal);
}

function stopChild(child, stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      resolve();
    };
    const forceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) killChildTree(child, "SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref?.();
      finish();
    }, stopTimeoutMs);
    child.once("exit", finish);
    killChildTree(child, "SIGTERM");
  });
}

/** Verify both the native database and the engine in a fresh installation. */
async function assertBackendReady(port, verify) {
  const { connectBackend } = await import("../../../../test/e2e/lib/operations.mjs");
  const backend = await connectBackend(`http://127.0.0.1:${port}`);
  try {
    const workspaces = await backend.read("workspaces");
    assert(Array.isArray(workspaces), "Packaged backend did not return a workspace list");
    const { clis } = await backend.read("agentAuth");
    await assertFirstUseClis(clis);
    await verify?.(backend);
  } finally {
    backend.close();
  }
}

/** Only the packaged backend installs. The checkout's engine can locate the result without downloading. */
async function assertCodexInstall(backend, dataDir, binDir) {
  const { CliProvisioner, DEFAULT_PINS } = await import("@zvada/agent-server/core");
  const harness = "codex-app-server";
  await backend.write("agentPrepareClis", { harness });
  const deadline = Date.now() + 300_000;
  for (;;) {
    const { clis } = await backend.read("agentAuth");
    const cli = clis.find((row) => row.harness === harness);
    if (cli?.state === "ready" && cli.source === "cache" && cli.version === DEFAULT_PINS.codex)
      break;
    if (cli?.state !== "installing" || Date.now() >= deadline)
      throw new Error(
        `Expected Codex ${DEFAULT_PINS.codex} in the cache, got ${JSON.stringify(cli)}`
      );
    await delay(1_000);
  }

  const cache = new CliProvisioner({ mode: "pinned" }, { env: firstUseEnv(dataDir) });
  const installed = await cache.status("codex");
  assert(installed.state === "ready", "Codex is missing from the smoke's isolated cache");
  const version = await runRuntimeCommand(installed.path, ["--version"], binDir);
  assert(
    version === `codex-cli ${DEFAULT_PINS.codex}`,
    `Unexpected installed Codex version: ${version}`
  );
  console.log(`[runtime-smoke] packaged backend installed ${version}`);
}

function assertRuntimeSelfTest(selfTest, options) {
  const label = options.label;
  if (selfTest.ok !== true) {
    throw new Error(`${label} self-test failed: ${JSON.stringify(selfTest)}`);
  }
  if (selfTest.nodeEnv !== "production") {
    throw new Error(
      `${label} self-test expected NODE_ENV=production: ${selfTest.nodeEnv}; selfTest=${JSON.stringify(
        selfTest
      )}`
    );
  }
  if (path.resolve(String(selfTest.binDir || "")) !== path.resolve(options.binDir)) {
    throw new Error(
      `${label} self-test resolved unexpected binDir: ${selfTest.binDir}; expected ${options.binDir}`
    );
  }
  const expectedPath = options.pathEnv ?? deterministicRuntimePath(options.binDir);
  if (selfTest.pathEnv !== expectedPath) {
    throw new Error(
      `${label} self-test expected deterministic PATH ${expectedPath}: ${selfTest.pathEnv}`
    );
  }
  if (path.resolve(String(selfTest.resourcesPath || "")) !== path.resolve(options.resourcesPath)) {
    throw new Error(
      `${label} self-test resolved unexpected resourcesPath: ${selfTest.resourcesPath}; expected ${options.resourcesPath}`
    );
  }
}

function assertHostRunnableArch(filePath, label) {
  if (process.platform !== "darwin") return;
  const expectedArch =
    process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x86_64" : null;
  if (!expectedArch) return;

  const output = execFileSync("file", ["-b", filePath], {
    encoding: "utf8",
    timeout: 20_000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!output.includes(expectedArch)) {
    throw new Error(
      `${label} architecture does not match this host; expected ${expectedArch}: ${output}`
    );
  }
}

function verifyGatekeeperAssessment(appPath) {
  execFileSync("spctl", ["--assess", "--type", "execute", "--verbose=4", appPath], {
    encoding: "utf8",
    timeout: 60_000,
    stdio: ["ignore", "ignore", "pipe"],
  });
}

module.exports = {
  PROJECT_ROOT,
  assert,
  assertBackendReady,
  assertCodexInstall,
  assertExecutable,
  assertHostRunnableArch,
  assertRuntimeSelfTest,
  packagedDesktopEnv,
  resolveDefaultAppPath,
  runRuntimeCommand,
  stopChild,
  verifyGatekeeperAssessment,
  waitForRuntimePatterns,
};
