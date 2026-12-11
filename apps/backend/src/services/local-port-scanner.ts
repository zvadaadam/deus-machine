// backend/src/services/local-port-scanner.ts
// OS-level listening TCP socket discovery (macOS `lsof` + Linux `ss`):
// - Real OS socket inspection with complete-only removal so transient scan errors
//   never flicker active servers.
// - Canonical `cwd` workspace attribution that survives detached background dev servers.
// - Noise filtering for headless Chromium `--remote-debugging-port`, Node `--inspect`
//   debuggers, internal workerd/Miniflare ephemeral ports, and IDE RPC daemons.

import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const OS_SCAN_TIMEOUT_MS = 2_500;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
/** macOS/IANA dynamic ephemeral port range: internal helper sockets live here, not manual dev ports. */
const EPHEMERAL_PORT_MIN = 49_152;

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

/** Non-HTTP infrastructure and debugger ports never shown as web dev previews. */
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
  9229, // Node V8 inspector
  9230,
  9231,
  9232,
  11211, // Memcached
  27017, // MongoDB
]);

/** System, IDE, browser, and database background apps that are never user dev servers. */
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
  "code helper",
  "chromium",
  "chrome",
  "google chrome",
  "google chrome helper",
  "chrome-headless-shell",
  "firefox",
  "webkit",
]);

/** Command-line patterns identifying internal tooling/debuggers rather than previewable dev servers. */
const IGNORED_CMDLINE_PATTERNS: readonly RegExp[] = [
  /--remote-debugging-port(?:=|\s|$)/i,
  /--inspect(?:-brk|-wait)?(?:=|\s|$)/i,
  /\b(?:tsserver|typescript-language-server|eslint_d|prettierd|pyright-langserver|rust-analyzer)\b/i,
  /\bagent-browser\b/i,
  /\bchrome-headless-shell\b/i,
];

function normalizeProcessName(raw: string): string {
  // lsof escapes spaces as `\x20`; normalize for clean display and matching.
  return raw.replace(/\\x20/g, " ").trim();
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

/** True when a command line belongs to a browser DevTools port, debugger, or IDE language server. */
export function isIgnoredCommandLine(cmdLine: string | undefined): boolean {
  if (!cmdLine) return false;
  return IGNORED_CMDLINE_PATTERNS.some((pattern) => pattern.test(cmdLine));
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

/** Parse `ps -o pid=,args= -p <pids>` output into a PID → full command line map. */
export function parsePsCommandLines(stdout: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const rawLine of stdout.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+([\s\S]+)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    if (pid > 0) out.set(pid, match[2]!.trim());
  }
  return out;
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

function matchWorkspaceForCanonicalCwd(
  normalizedCwd: string,
  canonicalWorkspaces: ReadonlyArray<WorkspacePathEntry>
): string | undefined {
  let bestId: string | undefined;
  let bestLen = -1;
  for (const ws of canonicalWorkspaces) {
    if (!ws.path) continue;
    const matches = normalizedCwd === ws.path || normalizedCwd.startsWith(`${ws.path}${path.sep}`);
    if (matches && ws.path.length > bestLen) {
      bestLen = ws.path.length;
      bestId = ws.id;
    }
  }
  return bestId;
}

/** Match a process cwd to the most specific (longest-path) Deus workspace. */
export function matchWorkspaceForCwd(
  cwd: string | undefined,
  workspaces: ReadonlyArray<WorkspacePathEntry>
): string | undefined {
  if (!cwd || workspaces.length === 0) return undefined;
  const canonicalWorkspaces = workspaces
    .filter((ws) => Boolean(ws.path))
    .map((ws) => ({ id: ws.id, path: canonicalPath(ws.path) }));
  return matchWorkspaceForCanonicalCwd(canonicalPath(cwd), canonicalWorkspaces);
}

export type MacLsofRunner = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number }
) => Promise<{ stdout: string }>;

/**
 * Resolve process `cwd` paths on macOS via batched `lsof -w -a -p <pids> -d cwd -F pn`.
 * If a single PID exits mid-scan, `lsof` exits 1 while still printing valid records for
 * remaining PIDs on `stdout`; recover any partial `stdout` instead of wiping attribution.
 */
export async function resolveMacLsofCwds(
  pids: number[],
  runExec: MacLsofRunner = execFileAsync
): Promise<Map<number, string>> {
  const unique = [...new Set(pids.filter((p) => p > 0))];
  if (unique.length === 0) return new Map();
  try {
    const { stdout } = await runExec(
      "lsof",
      ["-w", "-a", "-p", unique.join(","), "-d", "cwd", "-F", "pn"],
      { timeout: OS_SCAN_TIMEOUT_MS, maxBuffer: MAX_BUFFER_BYTES }
    );
    return parseMacLsofCwds(stdout);
  } catch (err) {
    const execErr = err as {
      stdout?: unknown;
      stderr?: unknown;
      code?: unknown;
      killed?: unknown;
      signal?: unknown;
    };
    const partialStdout = typeof execErr?.stdout === "string" ? execErr.stdout : "";
    if (partialStdout) return parseMacLsofCwds(partialStdout);
    const stderr = typeof execErr?.stderr === "string" ? execErr.stderr : "";
    // All candidate PIDs exited cleanly before lsof inspected them: exit 1 with empty stdout/stderr.
    if (execErr?.code === 1 && !execErr.killed && !execErr.signal && stderr.trim() === "") {
      return new Map();
    }
    throw err;
  }
}

async function resolveCwds(
  pids: number[],
  platform: NodeJS.Platform
): Promise<Map<number, string>> {
  const unique = [...new Set(pids.filter((p) => p > 0))];
  if (unique.length === 0) return new Map();

  if (platform === "darwin") {
    return resolveMacLsofCwds(unique);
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

async function resolveCommandLines(pids: number[]): Promise<Map<number, string>> {
  const unique = [...new Set(pids.filter((p) => p > 0))];
  if (unique.length === 0) return new Map();
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "pid=,args=", "-p", unique.join(",")], {
      timeout: OS_SCAN_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER_BYTES,
    });
    return parsePsCommandLines(stdout);
  } catch {
    return new Map();
  }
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
      // -w suppresses non-fatal APFS stat warnings on stderr so 0-listener exit(1) stays clean.
      const { stdout } = await execFileAsync(
        "lsof",
        ["-w", "-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"],
        {
          timeout: OS_SCAN_TIMEOUT_MS,
          maxBuffer: MAX_BUFFER_BYTES,
        }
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
    // lsof exits with status 1 when zero sockets match (not an error if stderr is empty).
    const exitCode = (err as { code?: number; stderr?: string })?.code;
    const stderr = (err as { stderr?: string })?.stderr ?? "";
    if (platform === "darwin" && exitCode === 1 && stderr.trim() === "") {
      rawListeners = [];
    } else {
      return { status: "error" };
    }
  }

  // Filter out our own process, infrastructure/inspector ports, and known background desktop apps.
  const candidates = rawListeners.filter((entry) => {
    if (entry.pid === process.pid) return false;
    if (IGNORED_INFRA_PORTS.has(entry.port)) return false;
    if (options.ignoredPorts?.has(entry.port)) return false;
    const lowerProc = entry.processName.toLowerCase();
    if (IGNORED_PROCESS_NAMES.has(lowerProc)) return false;
    // Miniflare / Wrangler spawns internal workerd sub-workers on ephemeral ports (>= 49152).
    if (lowerProc === "workerd" && entry.port >= EPHEMERAL_PORT_MIN) return false;
    // Privileged ports (< 1024) other than 80/443 are rarely user dev servers.
    if (entry.port < 1024 && entry.port !== 80 && entry.port !== 443) return false;
    return true;
  });

  // Deduplicate dual-stack bindings (same server listening on both 127.0.0.1 and ::1).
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
  const candidatePids = deduped.map((d) => d.pid);
  let cwds: Map<number, string>;
  let cmdLines: Map<number, string>;
  try {
    [cwds, cmdLines] = await Promise.all([
      resolveCwds(candidatePids, platform),
      resolveCommandLines(candidatePids),
    ]);
  } catch {
    return { status: "error" };
  }
  const canonicalWorkspaces = (options.workspaces ?? [])
    .filter((ws) => Boolean(ws.path))
    .map((ws) => ({ id: ws.id, path: canonicalPath(ws.path) }));

  const matched: OsPortListener[] = [];
  for (const entry of deduped) {
    if (isIgnoredCommandLine(cmdLines.get(entry.pid))) continue;
    const cwd = cwds.get(entry.pid);
    const workspaceId =
      cwd && canonicalWorkspaces.length > 0
        ? matchWorkspaceForCanonicalCwd(canonicalPath(cwd), canonicalWorkspaces)
        : undefined;
    // Strict anti-noise rule:
    // - Processes inside an active Deus workspace surface ANY port (including dynamic worktree ports).
    // - Processes outside Deus workspaces only surface curated dev ports (KNOWN_PORTS), so unrelated
    //   IDE/MCP/helper daemons on random ephemeral ports never clutter the user's preview list.
    const include = workspaceId !== undefined || options.knownPorts.has(entry.port);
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
