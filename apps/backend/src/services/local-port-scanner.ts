// backend/src/services/local-port-scanner.ts
// OS-level listening TCP socket discovery (macOS `lsof` + Linux `ss`), inspired by
// Rex's `portscan` (`r0015_terminal_ports` / `r0016_terminal_ports_changed`) and
// Conductor's workspace-attributed port detection.
//
// Key design principles:
// 1. Zero HTTP polling to discover ports — reads actual listening TCP sockets.
// 2. Distinguishes `{ status: "ok" }` from `{ status: "error" }` / `{ status: "unsupported" }`,
//    so a transient OS command error NEVER wipes or flickers previously known dev servers.
// 3. Filters out system/database/desktop background daemons by process name & port,
//    while catching ANY dev runtime port (including dynamic worktree ports like 5199, 4200, 7265).
// 4. Attributes each listening process to its Deus workspace via longest-prefix `cwd` match.

import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const OS_SCAN_TIMEOUT_MS = 2_500;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;

export interface OsPortListener {
  port: number;
  pid: number;
  processName: string;
  address: string;
  cwd?: string;
  workspaceId?: string;
}

export type OsPortScanResult =
  | { status: "ok"; listeners: OsPortListener[] }
  | { status: "unsupported" }
  | { status: "error" };

export interface WorkspacePathEntry {
  id: string;
  path: string;
}

/** Non-HTTP infrastructure ports never shown as web dev previews. */
const IGNORED_INFRA_PORTS = new Set([
  22, // SSH
  25, // SMTP
  53, // DNS
  110, // POP3
  143, // IMAP
  445, // SMB
  465, // SMTPS
  587, // SMTP submission
  993, // IMAPS
  995, // POP3S
  1433, // MSSQL
  3306, // MySQL
  33060, // MySQL X
  5353, // mDNS
  5432, // Postgres
  5433, // Postgres alt
  5672, // RabbitMQ AMQP
  6379, // Redis
  6380, // Redis alt
  9042, // Cassandra
  11211, // Memcached
  27017, // MongoDB
]);

/** System and desktop background apps that listen on localhost but are never user dev servers. */
const IGNORED_PROCESS_NAMES = new Set([
  "controlcenter",
  "airplayxpchelper",
  "rapportd",
  "sharingd",
  "mdnsresponder",
  "cupsd",
  "spotify",
  "figma_agent",
  "adobe desktop service",
  "creative cloud",
  "dropbox",
  "onedrive",
  "1password",
  "raycast",
  "slack",
  "discord",
  "notion",
  "linear",
  "postgres",
  "postgresql",
  "mysqld",
  "mariadbd",
  "redis-server",
  "mongod",
  "memcached",
  "docker",
  "com.docker.backend",
  "vpnkit",
  "tailscaled",
  "sshd",
  "launchd",
  "identityservicesd",
  "cloudd",
  "apsd",
  "itunescloudd",
  "music",
  "tv",
  "ollama",
  "ollama_llama_server",
  "cursor",
  "code helper",
  "conductor",
  "rex",
]);

/** Known web/backend development runtimes whose arbitrary listening ports are always surfaced. */
const DEV_RUNTIME_PREFIXES = [
  "node",
  "bun",
  "deno",
  "vite",
  "next",
  "python",
  "uvicorn",
  "gunicorn",
  "flask",
  "ruby",
  "puma",
  "rails",
  "go",
  "air",
  "cargo",
  "rustc",
  "php",
  "java",
  "dotnet",
  "beam.smp",
  "elixir",
  "mix",
  "caddy",
  "nginx",
  "hugo",
  "esbuild",
  "workerd",
  "wrangler",
  "storybook",
  "tsx",
  "turbo",
  "webpack",
  "parcel",
  "astro",
  "remix",
  "svelte",
  "trunk",
  "jekyll",
  "eleventy",
];

function normalizeProcessName(raw: string): string {
  // lsof escapes spaces as `\x20`; normalize for clean display and matching.
  return raw.replace(/\\x20/g, " ").trim();
}

function isDevRuntime(processName: string): boolean {
  const lower = processName.toLowerCase();
  return DEV_RUNTIME_PREFIXES.some(
    (prefix) =>
      lower === prefix ||
      lower.startsWith(`${prefix}-`) ||
      lower.startsWith(`${prefix}.`) ||
      /^python3(?:\.\d+)?$/.test(lower)
  );
}

function isLoopbackOrWildcard(address: string): boolean {
  const clean = address.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    clean === "*" ||
    clean === "localhost" ||
    clean === "127.0.0.1" ||
    clean === "::1" ||
    clean === "0.0.0.0" ||
    clean === "::"
  );
}

/** Parse `lsof -nP -iTCP -sTCP:LISTEN -F pcn` output into raw TCP listeners. */
export function parseMacLsofListeners(stdout: string): OsPortListener[] {
  const results: OsPortListener[] = [];
  let pid = 0;
  let processName = "";

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      pid = Number.parseInt(value, 10) || 0;
      processName = "";
    } else if (tag === "c") {
      processName = normalizeProcessName(value);
    } else if (tag === "n" && pid > 0) {
      // Examples: `127.0.0.1:5173`, `[::1]:3000`, `*:8080`, `192.168.1.5:4000`
      const lastColon = value.lastIndexOf(":");
      if (lastColon === -1) continue;
      const address = value.slice(0, lastColon);
      const port = Number.parseInt(value.slice(lastColon + 1), 10);
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      if (!isLoopbackOrWildcard(address)) continue;
      results.push({ port, pid, processName: processName || "server", address });
    }
  }
  return results;
}

/** Parse `lsof -a -p <pids> -d cwd -F pn` output into a PID → cwd map. */
export function parseMacLsofCwds(stdout: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let pid = 0;
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      pid = Number.parseInt(value, 10) || 0;
    } else if (tag === "n" && pid > 0 && value.startsWith("/")) {
      cwds.set(pid, value);
    }
  }
  return cwds;
}

/** Parse Linux `ss -tlnpH` output into raw TCP listeners. */
export function parseLinuxSsListeners(stdout: string): OsPortListener[] {
  const results: OsPortListener[] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    // Format: LISTEN 0 511 127.0.0.1:5173 0.0.0.0:* users:(("node",pid=1234,fd=21))
    const localAddr = parts[3];
    if (!localAddr) continue;
    const lastColon = localAddr.lastIndexOf(":");
    if (lastColon === -1) continue;
    const address = localAddr.slice(0, lastColon);
    const port = Number.parseInt(localAddr.slice(lastColon + 1), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (!isLoopbackOrWildcard(address)) continue;

    const procMatch = /users:\(\("([^"]+)",pid=(\d+)/.exec(line);
    const processName = procMatch?.[1] ?? "server";
    const pid = procMatch ? Number.parseInt(procMatch[2], 10) : 0;
    results.push({ port, pid, processName, address });
  }
  return results;
}

function canonicalPath(input: string): string {
  try {
    return fsSync.realpathSync(input);
  } catch {
    return path.resolve(input);
  }
}

/** Match a process cwd to the most specific (longest-path) Deus workspace. */
export function matchWorkspaceForCwd(
  cwd: string | undefined,
  workspaces: ReadonlyArray<WorkspacePathEntry>
): string | undefined {
  if (!cwd || workspaces.length === 0) return undefined;
  const normalizedCwd = canonicalPath(cwd);
  let bestId: string | undefined;
  let bestLen = -1;
  for (const ws of workspaces) {
    if (!ws.path) continue;
    const wsPath = canonicalPath(ws.path);
    const matches = normalizedCwd === wsPath || normalizedCwd.startsWith(`${wsPath}${path.sep}`);
    if (matches && wsPath.length > bestLen) {
      bestLen = wsPath.length;
      bestId = ws.id;
    }
  }
  return bestId;
}

async function resolveCwds(
  pids: number[],
  platform: NodeJS.Platform
): Promise<Map<number, string>> {
  const unique = [...new Set(pids.filter((p) => p > 0))];
  if (unique.length === 0) return new Map();

  if (platform === "darwin") {
    try {
      const { stdout } = await execFileAsync(
        "lsof",
        ["-a", "-p", unique.join(","), "-d", "cwd", "-F", "pn"],
        { timeout: OS_SCAN_TIMEOUT_MS, maxBuffer: MAX_BUFFER_BYTES }
      );
      return parseMacLsofCwds(stdout);
    } catch {
      return new Map();
    }
  }

  if (platform === "linux") {
    const map = new Map<number, string>();
    await Promise.all(
      unique.map(async (pid) => {
        try {
          const target = await fs.readlink(`/proc/${pid}/cwd`);
          if (target) map.set(pid, target);
        } catch {
          /* permission denied or exited */
        }
      })
    );
    return map;
  }

  return new Map();
}

export async function scanOsListeningPorts(options: {
  knownPorts: ReadonlySet<number>;
  ignoredPorts?: ReadonlySet<number>;
  workspaces?: ReadonlyArray<WorkspacePathEntry>;
  platform?: NodeJS.Platform;
}): Promise<OsPortScanResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    return { status: "unsupported" };
  }

  let rawListeners: OsPortListener[];
  try {
    if (platform === "darwin") {
      const { stdout } = await execFileAsync(
        "lsof",
        ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"],
        { timeout: OS_SCAN_TIMEOUT_MS, maxBuffer: MAX_BUFFER_BYTES }
      );
      rawListeners = parseMacLsofListeners(stdout);
    } else {
      const { stdout } = await execFileAsync("ss", ["-tlnpH"], {
        timeout: OS_SCAN_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER_BYTES,
      });
      rawListeners = parseLinuxSsListeners(stdout);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { status: "unsupported" };
    // lsof exits with status 1 when zero sockets match (not an error if stdout is empty and no stderr).
    const exitCode = (err as { code?: number; stdout?: string; stderr?: string })?.code;
    const stderr = (err as { stderr?: string })?.stderr ?? "";
    if (platform === "darwin" && exitCode === 1 && stderr.trim() === "") {
      rawListeners = [];
    } else {
      return { status: "error" };
    }
  }

  // Filter out our own process, infrastructure ports, and known background desktop apps first.
  const candidates = rawListeners.filter((entry) => {
    if (entry.pid === process.pid) return false;
    if (IGNORED_INFRA_PORTS.has(entry.port)) return false;
    if (options.ignoredPorts?.has(entry.port)) return false;
    if (IGNORED_PROCESS_NAMES.has(entry.processName.toLowerCase())) return false;
    // Privileged ports (< 1024) other than 80/443 are rarely user dev servers.
    if (entry.port < 1024 && entry.port !== 80 && entry.port !== 443) return false;
    return true;
  });

  // Deduplicate dual-stack bindings (e.g. same server listening on both 127.0.0.1 and ::1).
  const byPort = new Map<number, OsPortListener>();
  for (const entry of candidates) {
    const existing = byPort.get(entry.port);
    if (!existing) {
      byPort.set(entry.port, entry);
    } else if (existing.address !== "127.0.0.1" && entry.address === "127.0.0.1") {
      byPort.set(entry.port, entry);
    }
  }

  const deduped = [...byPort.values()];
  const cwds = await resolveCwds(
    deduped.map((d) => d.pid),
    platform
  );
  const workspaces = options.workspaces ?? [];

  const matched: OsPortListener[] = [];
  for (const entry of deduped) {
    const cwd = cwds.get(entry.pid);
    const workspaceId = matchWorkspaceForCwd(cwd, workspaces);
    const include =
      workspaceId !== undefined ||
      isDevRuntime(entry.processName) ||
      options.knownPorts.has(entry.port);
    if (!include) continue;
    matched.push({
      ...entry,
      ...(cwd ? { cwd } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    });
  }

  matched.sort((a, b) => a.port - b.port);
  return { status: "ok", listeners: matched };
}
