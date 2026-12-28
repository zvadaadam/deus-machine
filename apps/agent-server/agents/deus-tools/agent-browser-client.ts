// Per-chat client and lifecycle coordinator for the agent-browser CLI.
//
// Agents drive `agent-browser` directly via the bundled CLI on PATH (scoped
// via `buildAgentBrowserTurnEnv`), either against tabs in Deus's Browser (when
// `setBrowserLink` supplies a signed loopback CDP address for that chat) or
// against a private headless browser. Deus uses this client for:
//   - `BrowserShow` (reading the active page URL/title when omitted)
//   - `recording_*` (resolving CDP endpoint & element bounding boxes)
//   - session cleanup (`closeBrowserSession`, `closeAllBrowserSessions`,
//     `sweepStaleBrowserSessions`)
//
// Each chat's daemon is scoped to this Deus instance
// (`deus-<instance hash>-<chat hash>`) with its own 0600 config JSON file and
// 15-minute idle timeout.

import { spawn } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "fs";
import { createRequire } from "node:module";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { createBackendChildEnv } from "@shared/lib/child-env";
import { resolveBundledCliPath, resolveCliExecutable } from "@shared/lib/cli-path";

export interface AgentBrowserResult {
  success: boolean;
  data: Record<string, unknown> | null;
  error: string | null;
}

export interface BatchItemResult {
  command?: string[];
  success: boolean;
  result?: Record<string, unknown> | null;
  error?: string | null;
}

export type BatchExecResult =
  | { success: true; items: BatchItemResult[]; error: null }
  | { success: false; items: null; error: string };

export interface ElementBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ExecOptions {
  stdinData?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface ChildOutcome {
  result: AgentBrowserResult;
  needsDaemonReset: boolean;
}

const DEFAULT_TIMEOUT_MS = 35_000;
const CLOSE_TIMEOUT_MS = 5_000;
/** A chat's browser daemon ends after this long with no command and no stream input. */
const BROWSER_IDLE_TIMEOUT_MS = 15 * 60_000;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const KILL_GRACE_MS = 2_000;

/**
 * Only reset the daemon when the daemon itself appears wedged/dead (not on
 * user Stop aborts or normal page-level timeouts such as `Wait timed out`).
 */
const DAEMON_DEAD_PATTERN =
  /daemon may be busy|os error 35|resource temporarily unavailable|failed to connect to daemon|connection reset|broken pipe/i;

const BINARY = (() => {
  // Prefer the unwrapped native binary so backend lifecycle calls (`session list`,
  // `close`, `get cdp-url`) bypass the agent shell launcher while remaining
  // isolated via buildAgentBrowserEnv().
  const bundledNative = resolveBundledCliPath("agent-browser-bin");
  if (bundledNative) return bundledNative;
  const bundled = resolveBundledCliPath("agent-browser");
  if (bundled) return bundled;
  if (process.env.DEUS_PACKAGED === "1") return resolveCliExecutable("agent-browser-bin");

  try {
    const require = createRequire(import.meta.url);
    const manifest = require.resolve("agent-browser/package.json");
    const { findNativeBinary, nativeTarget } = createRequire(manifest)("./scripts/native.js");
    const target = nativeTarget();
    if (target) return findNativeBinary(dirname(manifest), target) ?? "agent-browser";
  } catch {
    // A standalone CLI may still be installed on PATH.
  }
  return "agent-browser";
})();

const CONFIG_DIR_PREFIX = "deus-agent-browser-cfg-";

let instancePrefix = "deus-";
let hasInstanceScope = false;
let emptyConfigPath: string | null = null;
let activeSweep: Promise<void> | null = null;
/** Session names this process created configs for or launched, used when no instance scope is set. */
const ownedSessionNames = new Set<string>();

/**
 * Lazily materialize a Deus-owned empty `{}` config JSON file in a private
 * temp directory. Passing it via `AGENT_BROWSER_CONFIG` replaces default config
 * discovery in `agent-browser` so `~/.agent-browser/config.json` (which could
 * set `cdp`, `autoConnect`, `profile`, `allowFileAccess`) can never hijack a
 * private session.
 */
function ensureEmptyConfigPath(): string {
  if (emptyConfigPath && existsSync(emptyConfigPath)) return emptyConfigPath;
  const dirPrefix = hasInstanceScope ? `${CONFIG_DIR_PREFIX}${instancePrefix}` : CONFIG_DIR_PREFIX;
  const dir = mkdtempSync(join(tmpdir(), dirPrefix));
  const filePath = join(dir, "config.json");
  writeFileSync(filePath, "{}\n", { mode: 0o600 });
  emptyConfigPath = filePath;
  return filePath;
}

let linkOf: (sessionId: string) => string | null = () => null;

/** Where a chat's tabs in the desktop window answer `agent-browser`; null keeps its own headless browser. */
export function setBrowserLink(link: ((sessionId: string) => string | null) | null): void {
  linkOf = link ?? (() => null);
}

/**
 * Ensure this chat's 0600 config file exists (written once per process, since
 * the browser link is fixed at startup). The address never goes in an
 * environment, where `ps eww` shows it.
 */
function ensureChatConfigPath(sessionId: string): string {
  const name = browserSessionName(sessionId);
  const filePath = join(dirname(ensureEmptyConfigPath()), `${name}.json`);
  ownedSessionNames.add(name);
  if (existsSync(filePath)) return filePath;
  const cdp = linkOf(sessionId);
  const content = cdp ? `${JSON.stringify({ cdp })}\n` : "{}\n";
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, filePath);
  return filePath;
}

/** The chat's existing config file if one was already written, without creating it or its dir. */
function existingConfigPathFor(sessionId: string): string | undefined {
  if (!emptyConfigPath) return undefined;
  const filePath = join(dirname(emptyConfigPath), `${browserSessionName(sessionId)}.json`);
  return existsSync(filePath) ? filePath : undefined;
}

/** Whether this chat's browser opens tabs in Deus's Browser. */
export function usesWindowBrowserLink(sessionId: string): boolean {
  return linkOf(sessionId) !== null;
}

/**
 * Scope browser session names and startup sweeps to this Deus backend instance
 * (e.g. hashed `DATABASE_PATH`), so dev worktrees and the installed app never
 * close each other's browsers.
 */
export function setBrowserInstanceScope(scope: string | null): void {
  if (!scope) {
    instancePrefix = "deus-";
    hasInstanceScope = false;
    return;
  }
  const hash = createHash("sha256").update(scope).digest("hex").slice(0, 8);
  instancePrefix = `deus-${hash}-`;
  hasInstanceScope = true;
}

export function browserInstancePrefix(): string {
  return instancePrefix;
}

/** Bound the socket filename independently of the chat ID length and encoding. */
export function browserSessionName(sessionId: string): string {
  return instancePrefix + createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
}

/**
 * Build isolated subprocess env: strip ALL inherited `AGENT_BROWSER_*` vars
 * (preventing AUTO_CONNECT/CDP/PROFILE/ALLOW_FILE_ACCESS leaks) and point
 * `AGENT_BROWSER_CONFIG` at the chat's Deus-owned config file (or the shared
 * empty `{}` file when no chat config is given) so user config in
 * `~/.agent-browser/config.json` cannot hijack the session.
 */
export function buildAgentBrowserEnv(sessionName?: string, configPath?: string): NodeJS.ProcessEnv {
  const env = createBackendChildEnv();
  for (const key of Object.keys(env)) {
    if (key.startsWith("AGENT_BROWSER_") || key.startsWith("DEUS_AGENT_BROWSER_")) {
      delete env[key];
    }
  }
  env.AGENT_BROWSER_CONFIG = configPath ?? ensureEmptyConfigPath();
  env.AGENT_BROWSER_IDLE_TIMEOUT_MS = String(BROWSER_IDLE_TIMEOUT_MS);
  env.AGENT_BROWSER_NO_VERSION_CHECK = "1";
  if (sessionName) env.AGENT_BROWSER_SESSION = sessionName;
  if (process.env.DEUS_AGENT_BROWSER_HEADED === "1") {
    env.AGENT_BROWSER_HEADED = "1";
  }
  return env;
}

/**
 * Locked environment variables injected into every agent turn (`run-config.ts`)
 * so shell invocations of `agent-browser` automatically share this chat's
 * isolated session and are enforced by the bundled `agent-browser` launcher.
 */
export function buildAgentBrowserTurnEnv(sessionId: string): Record<string, string> {
  const sessionName = browserSessionName(sessionId);
  const configPath = ensureChatConfigPath(sessionId);
  const idleMs = String(BROWSER_IDLE_TIMEOUT_MS);
  return {
    AGENT_BROWSER_SESSION: sessionName,
    AGENT_BROWSER_CONFIG: configPath,
    AGENT_BROWSER_IDLE_TIMEOUT_MS: idleMs,
    AGENT_BROWSER_NO_VERSION_CHECK: "1",
    DEUS_AGENT_BROWSER_SESSION: sessionName,
    DEUS_AGENT_BROWSER_CONFIG: configPath,
    DEUS_AGENT_BROWSER_IDLE_TIMEOUT_MS: idleMs,
    ...(process.env.DEUS_AGENT_BROWSER_HEADED === "1"
      ? { AGENT_BROWSER_HEADED: "1", DEUS_AGENT_BROWSER_HEADED: "1" }
      : {}),
  };
}

/** Parse the last JSON value from stdout (agent-browser may print status lines before JSON). */
function parseJsonFromOutput(output: string): AgentBrowserResult | null {
  if (!output) return null;
  const lines = output.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith("{") || line.startsWith("[")) {
      try {
        const parsed = JSON.parse(line);
        if (Array.isArray(parsed)) {
          return { success: true, data: { results: parsed }, error: null };
        }
        const error =
          typeof parsed.error === "string" && parsed.error.length > 0 ? parsed.error : null;
        return {
          success: parsed.success === false ? false : error == null,
          data: parsed.data ?? parsed,
          error,
        };
      } catch {
        continue;
      }
    }
  }
  return null;
}

function parseBox(data: Record<string, unknown> | null | undefined): ElementBox | null {
  if (!data || typeof data.x !== "number" || typeof data.y !== "number") return null;
  return {
    x: data.x,
    y: data.y,
    width: typeof data.width === "number" ? data.width : 0,
    height: typeof data.height === "number" ? data.height : 0,
  };
}

function parsePageMeta(
  urlItem: BatchItemResult | undefined,
  titleItem: BatchItemResult | undefined
): { url?: string; title?: string } {
  const url =
    urlItem?.success && typeof urlItem.result?.url === "string"
      ? urlItem.result.url
      : urlItem?.success && typeof urlItem.result?.text === "string"
        ? urlItem.result.text
        : undefined;
  const title =
    titleItem?.success && typeof titleItem.result?.title === "string"
      ? titleItem.result.title
      : titleItem?.success && typeof titleItem.result?.text === "string"
        ? titleItem.result.text
        : undefined;
  return { ...(url ? { url } : {}), ...(title ? { title } : {}) };
}

function runChild(
  sessionName: string | undefined,
  args: string[],
  options: { stdinData?: string; timeoutMs: number; signal?: AbortSignal; configPath?: string }
): Promise<ChildOutcome> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      result: { success: false, data: null, error: "Command cancelled" },
      needsDaemonReset: false,
    });
  }

  const env = buildAgentBrowserEnv(sessionName, options.configPath);

  return new Promise<ChildOutcome>((resolve, reject) => {
    const child = spawn(BINARY, args, {
      env,
      stdio: [options.stdinData !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      killTimer = null;
      options.signal?.removeEventListener("abort", onAbort);
    };

    function terminate(error: string, needsDaemonReset: boolean): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref?.();
      resolve({ result: { success: false, data: null, error }, needsDaemonReset });
    }

    // Abort (Stop) kills only the CLI child; preserve browser logins/cookies for the next turn.
    const onAbort = () => terminate("Command cancelled", false);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    // Outer process timeout means the CLI/daemon hung beyond our deadline -> reset daemon.
    const timer = setTimeout(
      () => terminate(`Command timed out after ${options.timeoutMs}ms`, true),
      options.timeoutMs
    );

    child.stdout?.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) return terminate("Output exceeded 10MB", false);
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) return terminate("Output exceeded 10MB", false);
      stderr += chunk.toString();
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();

      const output = stdout.trim();
      const parsed = parseJsonFromOutput(output);
      if (parsed) {
        const items = parsed.data?.results;
        const daemonDead =
          (!parsed.success && !!parsed.error && DAEMON_DEAD_PATTERN.test(parsed.error)) ||
          (args[0] === "batch" &&
            Array.isArray(items) &&
            items.some(
              (item) =>
                item?.success === false &&
                typeof item.error === "string" &&
                DAEMON_DEAD_PATTERN.test(item.error)
            ));
        resolve({ result: parsed, needsDaemonReset: daemonDead });
        return;
      }

      if (code !== 0) {
        const errMsg = stderr.trim() || `Process exited with code ${code}`;
        resolve({
          result: { success: false, data: output ? { text: output } : null, error: errMsg },
          needsDaemonReset: DAEMON_DEAD_PATTERN.test(errMsg),
        });
        return;
      }

      resolve({
        result: { success: true, data: output ? { text: output } : null, error: null },
        needsDaemonReset: false,
      });
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    if (options.stdinData !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.write(options.stdinData);
      child.stdin.end();
    }
  });
}

/** Wait for the startup sweep while honoring AbortSignal. */
async function waitForBarrier(barrier: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("Command cancelled");
  if (!signal) {
    await barrier;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new Error("Command cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    barrier.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }
    );
  });
}

/** Check whether a named `agent-browser` daemon is currently live without starting one. */
async function isDaemonActive(
  sessionName: string,
  signal?: AbortSignal,
  configPath?: string
): Promise<boolean> {
  try {
    const { result } = await runChild(sessionName, ["session", "info", "--json"], {
      timeoutMs: CLOSE_TIMEOUT_MS,
      signal,
      configPath,
    });
    return result.success && result.data?.active === true;
  } catch {
    return false;
  }
}

/**
 * Serialized browser controller for one chat session.
 * All host calls for a chat queue behind each other so BrowserShow, recording
 * resolution, and teardown never race on the daemon.
 */
export class AgentBrowser {
  readonly sessionName: string;
  private tail: Promise<void> = Promise.resolve();
  private started = false;
  private inFlight = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly onEvict?: () => void;

  constructor(
    readonly sessionId: string,
    onEvict?: () => void
  ) {
    this.sessionName = browserSessionName(sessionId);
    this.onEvict = onEvict;
  }

  get hasPendingCommands(): boolean {
    return this.inFlight > 0;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleEviction(): void {
    this.clearIdleTimer();
    if (!this.started || this.inFlight > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.inFlight > 0) return;
      this.started = false;
      this.onEvict?.();
    }, BROWSER_IDLE_TIMEOUT_MS);
    this.idleTimer.unref?.();
  }

  private enqueue<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Command cancelled"));
    }

    this.clearIdleTimer();
    this.inFlight++;
    const execute = async (): Promise<T> => {
      try {
        if (signal?.aborted) throw new Error("Command cancelled");
        return await fn();
      } finally {
        this.inFlight--;
        if (this.inFlight === 0 && !this.started) this.onEvict?.();
        else this.scheduleIdleEviction();
      }
    };

    const next = this.tail.then(execute, execute);
    this.tail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async runQueued(args: string[], options?: ExecOptions): Promise<AgentBrowserResult> {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (activeSweep) {
      await waitForBarrier(activeSweep, options?.signal);
    }
    if (options?.signal?.aborted) {
      return { success: false, data: null, error: "Command cancelled" };
    }
    this.started = true;
    const configPath = ensureChatConfigPath(this.sessionId);
    const { result, needsDaemonReset } = await runChild(this.sessionName, args, {
      stdinData: options?.stdinData,
      timeoutMs,
      signal: options?.signal,
      configPath,
    });
    if (needsDaemonReset) {
      await runChild(this.sessionName, ["close", "--json"], {
        timeoutMs: CLOSE_TIMEOUT_MS,
        configPath,
      }).catch(() => null);
    }
    return result;
  }

  private async batchQueued(
    commands: string[][],
    options?: { bail?: boolean; timeoutMs?: number; signal?: AbortSignal }
  ): Promise<BatchExecResult> {
    const args = ["batch", "--json"];
    if (options?.bail) args.push("--bail");
    const result = await this.runQueued(args, {
      stdinData: JSON.stringify(commands),
      timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: options?.signal,
    });
    if (!result.success) {
      return { success: false, items: null, error: result.error || "Unknown error" };
    }
    const raw = result.data?.results;
    if (!Array.isArray(raw)) {
      return { success: false, items: null, error: result.error || "Unexpected batch response" };
    }
    return { success: true, items: raw as BatchItemResult[], error: null };
  }

  async run(args: string[], options?: ExecOptions): Promise<AgentBrowserResult> {
    try {
      return await this.enqueue(() => this.runQueued(args, options), options?.signal);
    } catch (err) {
      if (err instanceof Error && err.message === "Command cancelled") {
        return { success: false, data: null, error: "Command cancelled" };
      }
      throw err;
    }
  }

  async batch(
    commands: string[][],
    options?: { bail?: boolean; timeoutMs?: number; signal?: AbortSignal }
  ): Promise<BatchExecResult> {
    try {
      return await this.enqueue(() => this.batchQueued(commands, options), options?.signal);
    } catch (err) {
      if (err instanceof Error && err.message === "Command cancelled") {
        return { success: false, items: null, error: "Command cancelled" };
      }
      throw err;
    }
  }

  /**
   * Return the active page URL and title (or null if no browser daemon is active).
   * Probes `session info` first when not started via this controller so pages
   * opened directly by the agent's shell CLI are discovered without spawning an
   * empty browser.
   */
  async getCurrentPage(signal?: AbortSignal): Promise<{ url: string; title?: string } | null> {
    try {
      return await this.enqueue(async () => {
        if (
          !this.started &&
          !(await isDaemonActive(this.sessionName, signal, ensureChatConfigPath(this.sessionId)))
        ) {
          return null;
        }
        const batch = await this.batchQueued(
          [
            ["get", "url"],
            ["get", "title"],
          ],
          { timeoutMs: 10_000, signal }
        );
        if (!batch.success) return null;
        const { url, title } = parsePageMeta(batch.items[0], batch.items[1]);
        return url ? { url, ...(title && { title }) } : null;
      }, signal);
    } catch {
      return null;
    }
  }

  async getElementBox(ref: string, signal?: AbortSignal): Promise<ElementBox | null> {
    if (!ref || ref.startsWith("-")) return null;
    try {
      return await this.enqueue(async () => {
        const result = await this.runQueued(["get", "box", ref, "--json"], {
          timeoutMs: 5_000,
          signal,
        });
        return result.success ? parseBox(result.data) : null;
      }, signal);
    } catch {
      return null;
    }
  }

  async getRecordingTarget(
    signal?: AbortSignal
  ): Promise<{ endpoint: string; targetId: string } | null> {
    try {
      return await this.enqueue(async () => {
        if (
          !this.started &&
          !(await isDaemonActive(this.sessionName, signal, ensureChatConfigPath(this.sessionId)))
        ) {
          return null;
        }
        const batch = await this.batchQueued([["get", "cdp-url"], ["tab"]], {
          timeoutMs: 15_000,
          signal,
        });
        if (!batch.success) return null;
        const [cdpItem, pageItem] = batch.items;
        const endpoint =
          cdpItem?.success && typeof cdpItem.result?.cdpUrl === "string"
            ? cdpItem.result.cdpUrl
            : null;
        // Two tabs may have identical URLs. Never guess which tab to record.
        const tabs = pageItem?.success && pageItem.result?.tabs;
        if (!endpoint || !Array.isArray(tabs)) return null;
        const active = tabs.filter((tab) => tab?.active === true);
        const targetId = active.length === 1 && active[0].targetId;
        return typeof targetId === "string" && targetId ? { endpoint, targetId } : null;
      }, signal);
    } catch {
      return null;
    }
  }

  /** Close this chat's browser daemon, serialized through its queue. Never creates a new config file. */
  async close(checkExternal = false): Promise<void> {
    await this.enqueue(async () => {
      const configPath = existingConfigPathFor(this.sessionId);
      if (
        !this.started &&
        (!checkExternal || !(await isDaemonActive(this.sessionName, undefined, configPath)))
      ) {
        return;
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const closed = await runChild(this.sessionName, ["close", "--json"], {
          timeoutMs: CLOSE_TIMEOUT_MS,
          configPath,
        }).catch(() => null);
        if (closed?.result.success) {
          this.started = false;
          return;
        }
      }
      console.warn("Browser close was not confirmed for session", this.sessionName);
    });
  }
}

const browsers = new Map<string, AgentBrowser>();

/** Return the single per-chat AgentBrowser instance, creating it on first use. */
export function browserFor(sessionId: string): AgentBrowser {
  let browser = browsers.get(sessionId);
  if (!browser) {
    const created = new AgentBrowser(sessionId, () => {
      if (browsers.get(sessionId) === created) browsers.delete(sessionId);
    });
    browser = created;
    browsers.set(sessionId, browser);
  }
  return browser;
}

/** Cleanup shares the command queue and also closes daemons launched from the agent's shell. */
export async function closeBrowserSession(sessionId: string): Promise<void> {
  const existing = browsers.get(sessionId);
  if (existing) {
    await existing.close(true);
    return;
  }
  const name = browserSessionName(sessionId);
  const configPath = existingConfigPathFor(sessionId);
  if (await isDaemonActive(name, undefined, configPath)) {
    await runChild(name, ["close", "--json"], {
      timeoutMs: CLOSE_TIMEOUT_MS,
      configPath,
    }).catch(() => null);
  }
}

export async function closeAllBrowserSessions(): Promise<void> {
  await Promise.allSettled([
    activeSweep,
    ...[...browsers.values()].map((browser) => browser.close(true)),
  ]);
  // Also close any CLI-started daemons belonging to this Deus instance (or started by this process).
  await sweepStaleBrowserSessions();
  // A session started during shutdown can still be using the config directory.
  if (
    emptyConfigPath &&
    !activeSweep &&
    ![...browsers.values()].some((browser) => browser.hasPendingCommands)
  ) {
    rmSync(dirname(emptyConfigPath), { recursive: true, force: true });
    emptyConfigPath = null;
    ownedSessionNames.clear();
  }
}

/** Remove temp config directories left behind by an earlier crashed backend for this same instance. */
function pruneStaleConfigDirs(prefix: string): void {
  try {
    const currentDir = emptyConfigPath ? dirname(emptyConfigPath) : null;
    const marker = `${CONFIG_DIR_PREFIX}${prefix}`;
    for (const entry of readdirSync(tmpdir())) {
      if (!entry.startsWith(marker)) continue;
      const full = join(tmpdir(), entry);
      if (full !== currentDir) rmSync(full, { recursive: true, force: true });
    }
  } catch {
    // Best-effort temp cleanup.
  }
}

/**
 * Sweep leftover daemons belonging strictly to THIS Deus instance's prefix
 * (`browserInstancePrefix()`), or only sessions this process started when no
 * instance scope is set — leaving other Deus instances, user sessions, and any
 * sessions already registered in `browsers` untouched.
 *
 * Calls serialize one after another so two sweeps never race over the same list.
 * The active sweep promise is awaited by `AgentBrowser` before launching its
 * first command so startup cleanup can never race and close a newly started
 * browser.
 */
export async function sweepStaleBrowserSessions(
  activeSessionIds?: ReadonlySet<string>
): Promise<void> {
  const run = async () => {
    try {
      const scoped = hasInstanceScope;
      const prefix = browserInstancePrefix();
      if (scoped) pruneStaleConfigDirs(prefix);
      if (!scoped && ownedSessionNames.size === 0) return;

      const activeNames = new Set(
        activeSessionIds ? [...activeSessionIds].map((id) => browserSessionName(id)) : []
      );
      const { result: listed } = await runChild(undefined, ["session", "list", "--json"], {
        timeoutMs: CLOSE_TIMEOUT_MS,
      });
      if (!listed.success) return;
      const rawSessions = listed.data?.sessions;
      if (!Array.isArray(rawSessions)) return;

      for (const browser of browsers.values()) {
        activeNames.add(browser.sessionName);
      }

      const stale = rawSessions.filter(
        (name): name is string =>
          typeof name === "string" &&
          (scoped ? name.startsWith(prefix) : ownedSessionNames.has(name)) &&
          !activeNames.has(name)
      );
      const configDir = emptyConfigPath ? dirname(emptyConfigPath) : null;
      await Promise.allSettled(
        stale.map((name) => {
          const candidate = configDir ? join(configDir, `${name}.json`) : null;
          const configPath = candidate && existsSync(candidate) ? candidate : undefined;
          return runChild(name, ["close", "--json"], {
            timeoutMs: CLOSE_TIMEOUT_MS,
            configPath,
          }).catch(() => null);
        })
      );
    } catch {
      // Best-effort startup hygiene; never fail engine startup.
    }
  };

  const next = (activeSweep ?? Promise.resolve()).then(run, run);
  activeSweep = next;
  try {
    await next;
  } finally {
    if (activeSweep === next) activeSweep = null;
  }
}
