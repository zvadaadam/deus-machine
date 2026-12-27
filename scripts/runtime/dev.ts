import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDevStagedCliDirectory } from "../../shared/lib/cli-path";
import { clearInheritedPackagedEnv } from "../../shared/lib/child-env";
import { BACKEND_SHUTDOWN_TIMEOUT_MS } from "../../shared/runtime";
import { LOOPBACK_WEB_ORIGINS, WEB_ORIGINS_ENV } from "../../shared/web-origins";

const runtimeDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(runtimeDir, "../..");
const backendCwd = path.join(projectRoot, "apps", "backend");
let stopping = false;
const nodeExecutable = process.env.NODE_EXECUTABLE || "node";
clearInheritedPackagedEnv(process.env, backendCwd);

function log(message: string): void {
  console.log(`[dev] ${message}`);
}

function spawnCommand(
  command: string,
  args: string[],
  env: Record<string, string>
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: projectRoot,
      stdio: "inherit",
      env: { ...process.env, ...env },
    });
    child.on("exit", (code) => resolve(code ?? 0));
  });
}

async function main(): Promise<void> {
  log("Starting Deus web development runtime");

  const backend = await startBackend();
  if (!backend) {
    throw new Error("Backend failed to start");
  }

  const stop = (): void => {
    stopping = true;
    void stopBackend(backend.process).finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const frontendCode = await spawnCommand("bun", ["run", "dev:frontend"], {
    VITE_BACKEND_PORT: String(backend.port),
  });
  stopping = true;
  await stopBackend(backend.process);
  process.exit(frontendCode);
}

function startBackend(): Promise<{ process: ChildProcess; port: number } | null> {
  return new Promise((resolve) => {
    const child = spawn(nodeExecutable, [path.join(backendCwd, "server.cjs")], {
      cwd: backendCwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        // Never a real install, whatever the shell says: its backend reports no errors.
        NODE_ENV: "development",
        PORT: "0",
        // The web app Vite serves (port 1420, or the next free one).
        [WEB_ORIGINS_ENV]: LOOPBACK_WEB_ORIGINS,
        DEUS_BUNDLED_BIN_DIR: getDevStagedCliDirectory(projectRoot) ?? "",
      },
    });

    let settled = false;
    let buffer = "";
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      resolve(null);
    }, 30_000);

    child.stdout?.on("data", (data: Buffer) => {
      process.stdout.write(data);
      buffer += data.toString();
      const match = buffer.match(/^\[BACKEND_PORT\](\d+)$/m);
      if (match && !settled) {
        settled = true;
        clearTimeout(timeout);
        const port = parseInt(match[1], 10);
        log(`Backend ready on port ${port}`);
        resolve({ process: child, port });
      }
    });

    child.stderr?.on("data", (data: Buffer) => process.stderr.write(data));
    child.on("exit", (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        resolve(null);
        return;
      }
      if (!stopping) {
        console.error(
          `[dev] backend exited unexpectedly${signal ? ` (${signal})` : code ? ` (code ${code})` : ""}`
        );
        process.exit(1);
      }
    });
  });
}

function stopBackend(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, BACKEND_SHUTDOWN_TIMEOUT_MS);
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
