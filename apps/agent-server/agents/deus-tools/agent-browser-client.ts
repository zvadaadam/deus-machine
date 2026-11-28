// Per-chat client for the agent-browser CLI.
//
// Each chat gets one AgentBrowser with a serial queue, an isolated headless
// browser session scoped to this Deus instance (`deus-<8hex>-<chatId>`), an
// idle timeout, abort cancellation, and single-process batch metadata fetching.
// It never attaches to the Deus app or the person's Chrome: the agent's browser
// is its private workbench, and BrowserShow hands a page to the Browser tab.

import { spawn } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
  AGENT_BROWSER_PLATFORM_PACKAGES,
  type AgentBrowserPlatformKey,
} from "@shared/lib/agent-browser-platform";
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

export interface SnapshotResponse {
  snapshot?: string;
  url?: string;
  title?: string;
  error?: string;
  elementBox?: ElementBox | null;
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
const IDLE_TIMEOUT_MS = 15 * 60_000;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const KILL_GRACE_MS = 2_000;

/**
 * Only reset the daemon when the daemon itself appears wedged/dead (not on
 * user Stop aborts or normal page-level timeouts such as `Wait timed out`).
 */
const DAEMON_DEAD_PATTERN =
  /daemon may be busy|os error 35|resource temporarily unavailable|failed to connect to daemon|connection reset|broken pipe/i;

function resolveNativePlatformBinary(): string | null {
  const key = `${process.platform}-${process.arch}` as AgentBrowserPlatformKey;
  const entry = AGENT_BROWSER_PLATFORM_PACKAGES[key];
  if (!entry) return null;
  try {
    const pkgDir = dirname(require.resolve(`${entry.pkg}/package.json`));
    const candidate = join(pkgDir, entry.entry);
    if (existsSync(candidate)) return candidate;
  } catch {
    // Fall through to wrapper resolution.
  }
  return null;
}

// Resolve once at module load: bundled binary -> direct native platform binary
// (skips Node wrapper startup) -> npm JS wrapper -> PATH.
const BINARY = (() => {
  const bundled = resolveBundledCliPath("agent-browser");
  if (bundled) return bundled;
  if (process.env.DEUS_PACKAGED === "1") return resolveCliExecutable("agent-browser");

  const nativeBin = resolveNativePlatformBinary();
  if (nativeBin) return nativeBin;

  try {
    const pkgDir = dirname(require.resolve("agent-browser/package.json"));
    return join(pkgDir, "bin", "agent-browser.js");
  } catch {
    return "agent-browser";
  }
})();

let instancePrefix = "deus-";
let emptyConfigPath: string | null = null;
let activeSweep: Promise<void> | null = null;

/**
 * Lazily materialize a Deus-owned empty `{}` config JSON file in a private
 * temp directory. Passing it via `AGENT_BROWSER_CONFIG` replaces default config
 * discovery in `agent-browser` so `~/.agent-browser/config.json` (which could
 * set `cdp`, `autoConnect`, `profile`, `allowFileAccess`) can never hijack a
 * private session.
 */
function ensureEmptyConfigPath(): string {
  if (emptyConfigPath && existsSync(emptyConfigPath)) return emptyConfigPath;
  const dir = mkdtempSync(join(tmpdir(), "deus-agent-browser-cfg-"));
  const filePath = join(dir, "config.json");
  writeFileSync(filePath, "{}\n", { mode: 0o600 });
  emptyConfigPath = filePath;
  return filePath;
}

/**
 * Scope browser session names and startup sweeps to this Deus backend instance
 * (e.g. hashed `DATABASE_PATH`), so dev worktrees and the installed app never
 * close each other's browsers.
 */
export function setBrowserInstanceScope(scope: string | null): void {
  if (!scope) {
    instancePrefix = "deus-";
    return;
  }
  const hash = createHash("sha256").update(scope).digest("hex").slice(0, 8);
  instancePrefix = `deus-${hash}-`;
}

export function browserInstancePrefix(): string {
  return instancePrefix;
}

/** Instance-scoped session name; stays well under macOS's 104-byte Unix socket path limit. */
export function browserSessionName(sessionId: string): string {
  const cleaned = sessionId.replace(/[^\p{L}\p{N}_-]/gu, "-").replace(/^-+|-+$/g, "");
  const base = cleaned || "session";
  return base.startsWith(instancePrefix) ? base : `${instancePrefix}${base}`;
}

/**
 * Build isolated subprocess env: strip ALL inherited `AGENT_BROWSER_*` vars
 * (preventing AUTO_CONNECT/CDP/PROFILE/ALLOW_FILE_ACCESS leaks) and point
 * `AGENT_BROWSER_CONFIG` at a Deus-owned empty `{}` config file so user config
 * in `~/.agent-browser/config.json` cannot hijack the session. Headless by default.
 */
export function buildAgentBrowserEnv(sessionName?: string): NodeJS.ProcessEnv {
  const env = createBackendChildEnv();
  for (const key of Object.keys(env)) {
    if (key.startsWith("AGENT_BROWSER_")) delete env[key];
  }
  env.AGENT_BROWSER_CONFIG = ensureEmptyConfigPath();
  env.AGENT_BROWSER_IDLE_TIMEOUT_MS = String(IDLE_TIMEOUT_MS);
  env.AGENT_BROWSER_NO_VERSION_CHECK = "1";
  if (sessionName) env.AGENT_BROWSER_SESSION = sessionName;
  if (process.env.DEUS_AGENT_BROWSER_HEADED === "1") {
    env.AGENT_BROWSER_HEADED = "1";
  }
  return env;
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
  options: { stdinData?: string; timeoutMs: number; signal?: AbortSignal }
): Promise<ChildOutcome> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      result: { success: false, data: null, error: "Command cancelled" },
      needsDaemonReset: false,
    });
  }

  const env = buildAgentBrowserEnv(sessionName);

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
        const daemonDead =
          !parsed.success && !!parsed.error && DAEMON_DEAD_PATTERN.test(parsed.error);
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
      // Guard against EPIPE when the child exits before reading stdin.
      child.stdin.on("error", () => {});
      child.stdin.write(options.stdinData);
      child.stdin.end();
    }
  });
}

export interface AtomicBrowserOps {
  run: (args: string[], options?: ExecOptions) => Promise<AgentBrowserResult>;
  batch: (
    commands: string[][],
    options?: { bail?: boolean; timeoutMs?: number; signal?: AbortSignal }
  ) => Promise<BatchExecResult>;
  getSnapshot: (
    options?: { interactive?: boolean; compact?: boolean; depth?: number; selector?: string },
    execOptions?: ExecOptions
  ) => Promise<SnapshotResponse>;
  getElementBox: (ref: string, signal?: AbortSignal) => Promise<ElementBox | null>;
}

/** Wait for a barrier promise (active sweep or in-flight close) while honoring AbortSignal. */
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

/**
 * Serialized browser controller for one chat session.
 * All calls for a chat queue behind each other so parallel tool invocations,
 * sub-agents, and screen recording never race on the daemon.
 */
export class AgentBrowser {
  readonly sessionName: string;
  private tail: Promise<void> = Promise.resolve();
  private started = false;
  private inFlight = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly onEvict?: () => void;
  private predecessorClose: Promise<void> | null;

  constructor(
    readonly sessionId: string,
    onEvict?: () => void,
    predecessorClose: Promise<void> | null = null
  ) {
    this.sessionName = browserSessionName(sessionId);
    this.onEvict = onEvict;
    this.predecessorClose = predecessorClose;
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
    // Matches the daemon's own idle timeout so long-lived sessions don't leak
    // controller entries in the process-wide map after the daemon exits.
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.inFlight > 0) return;
      this.started = false;
      this.onEvict?.();
    }, IDLE_TIMEOUT_MS);
    this.idleTimer.unref?.();
  }

  private enqueue<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Command cancelled"));
    }

    const execute = async (): Promise<T> => {
      if (signal?.aborted) throw new Error("Command cancelled");
      this.clearIdleTimer();
      this.inFlight++;
      try {
        return await fn();
      } finally {
        this.inFlight--;
        this.scheduleIdleEviction();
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
    // Wait for any startup sweep or strictly older controller's in-flight close
    // (captured at construction as a strict DAG edge, so overlapping closes can
    // never create a cycle with an older controller mid-runAtomic).
    if (activeSweep) {
      await waitForBarrier(activeSweep, options?.signal);
    }
    if (this.predecessorClose) {
      await waitForBarrier(this.predecessorClose, options?.signal);
      this.predecessorClose = null;
    }
    if (options?.signal?.aborted) {
      return { success: false, data: null, error: "Command cancelled" };
    }
    this.started = true;
    const { result, needsDaemonReset } = await runChild(this.sessionName, args, {
      stdinData: options?.stdinData,
      timeoutMs,
      signal: options?.signal,
    });
    if (needsDaemonReset) {
      await runChild(this.sessionName, ["close", "--json"], {
        timeoutMs: CLOSE_TIMEOUT_MS,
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

  private async getSnapshotQueued(
    options?: { interactive?: boolean; compact?: boolean; depth?: number; selector?: string },
    execOptions?: ExecOptions
  ): Promise<SnapshotResponse> {
    try {
      const snapArgs = ["snapshot"];
      if (options?.interactive) snapArgs.push("-i");
      if (options?.compact) snapArgs.push("-c");
      if (options?.depth !== undefined) snapArgs.push("-d", String(options.depth));
      if (options?.selector) snapArgs.push("-s", options.selector);

      const batch = await this.batchQueued([snapArgs, ["get", "url"], ["get", "title"]], {
        timeoutMs: execOptions?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        signal: execOptions?.signal,
      });
      if (!batch.success) return { error: batch.error };

      const [snapItem, urlItem, titleItem] = batch.items;
      if (!snapItem?.success) return { error: snapItem?.error || "Snapshot failed" };

      return {
        snapshot:
          (snapItem.result?.snapshot as string | undefined) ||
          (snapItem.result?.text as string | undefined),
        ...parsePageMeta(urlItem, titleItem),
      };
    } catch (err: unknown) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async getElementBoxQueued(ref: string, signal?: AbortSignal): Promise<ElementBox | null> {
    if (!ref || ref.startsWith("-")) return null;
    try {
      const result = await this.runQueued(["get", "box", ref, "--json"], {
        timeoutMs: 5_000,
        signal,
      });
      return result.success ? parseBox(result.data) : null;
    } catch {
      return null;
    }
  }

  /**
   * Run a multi-step sequence inside one queue turn so concurrent tool calls
   * cannot interleave between an action and its follow-up snapshot/metadata.
   */
  async runAtomic<T>(fn: (ops: AtomicBrowserOps) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.enqueue(
      () =>
        fn({
          run: (args, opts) => this.runQueued(args, opts),
          batch: (cmds, opts) => this.batchQueued(cmds, opts),
          getSnapshot: (opts, execOpts) => this.getSnapshotQueued(opts, execOpts),
          getElementBox: (ref, sig) => this.getElementBoxQueued(ref, sig),
        }),
      signal
    );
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

  /** Run one action + snapshot + url + title (+ optional pre-action box) in one process. */
  async execWithSnapshot(
    actionArgs: string[],
    options?: { timeoutMs?: number; interactedRef?: string; signal?: AbortSignal }
  ): Promise<SnapshotResponse> {
    try {
      const commands: string[][] = [];
      const boxIndex = options?.interactedRef ? 0 : -1;
      if (options?.interactedRef) commands.push(["get", "box", options.interactedRef]);
      const actionIndex = commands.length;
      commands.push(actionArgs, ["snapshot"], ["get", "url"], ["get", "title"]);

      const batch = await this.batch(commands, {
        timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        signal: options?.signal,
      });
      if (!batch.success) return { error: batch.error };

      const actionItem = batch.items[actionIndex];
      if (!actionItem?.success) return { error: actionItem?.error || "Unknown error" };

      const snapItem = batch.items[actionIndex + 1];
      if (!snapItem?.success) {
        return { error: `Action succeeded but snapshot failed: ${snapItem?.error || "unknown"}` };
      }

      return {
        snapshot:
          (snapItem.result?.snapshot as string | undefined) ||
          (snapItem.result?.text as string | undefined),
        ...parsePageMeta(batch.items[actionIndex + 2], batch.items[actionIndex + 3]),
        elementBox:
          boxIndex >= 0 && batch.items[boxIndex]?.success
            ? parseBox(batch.items[boxIndex].result)
            : null,
      };
    } catch (err: unknown) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Capture a snapshot with URL and title in one process. */
  async getSnapshot(
    options?: {
      interactive?: boolean;
      compact?: boolean;
      depth?: number;
      selector?: string;
    },
    execOptions?: ExecOptions
  ): Promise<SnapshotResponse> {
    try {
      return await this.enqueue(
        () => this.getSnapshotQueued(options, execOptions),
        execOptions?.signal
      );
    } catch (err: unknown) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Return the active page URL and title (or null if no browser session is active). */
  async getCurrentPage(signal?: AbortSignal): Promise<{ url: string; title?: string } | null> {
    if (!this.started) return null;
    try {
      const batch = await this.batch(
        [
          ["get", "url"],
          ["get", "title"],
        ],
        {
          timeoutMs: 10_000,
          signal,
        }
      );
      if (!batch.success) return null;
      const meta = parsePageMeta(batch.items[0], batch.items[1]);
      return meta.url ? { url: meta.url, ...(meta.title ? { title: meta.title } : {}) } : null;
    } catch {
      return null;
    }
  }

  async getElementBox(ref: string, signal?: AbortSignal): Promise<ElementBox | null> {
    try {
      return await this.enqueue(() => this.getElementBoxQueued(ref, signal), signal);
    } catch {
      return null;
    }
  }

  async getRecordingTarget(
    signal?: AbortSignal
  ): Promise<{ endpoint: string; url?: string } | null> {
    try {
      const batch = await this.batch(
        [
          ["get", "cdp-url"],
          ["get", "url"],
        ],
        {
          timeoutMs: 15_000,
          signal,
        }
      );
      if (!batch.success) return null;
      const [cdpItem, pageItem] = batch.items;
      const endpoint =
        cdpItem?.success && typeof cdpItem.result?.cdpUrl === "string"
          ? cdpItem.result.cdpUrl
          : null;
      if (!endpoint) return null;
      const { url } = parsePageMeta(pageItem, undefined);
      return { endpoint, ...(url ? { url } : {}) };
    } catch {
      return null;
    }
  }

  /** Close this chat's browser daemon, serialized through its queue. */
  async close(): Promise<void> {
    await this.enqueue(async () => {
      this.clearIdleTimer();
      if (!this.started) {
        this.onEvict?.();
        return;
      }
      this.started = false;
      try {
        await runChild(this.sessionName, ["close", "--json"], {
          timeoutMs: CLOSE_TIMEOUT_MS,
        }).catch(() => null);
      } finally {
        this.onEvict?.();
      }
    });
  }
}

const browsers = new Map<string, AgentBrowser>();
const closingBrowsers = new Map<string, Promise<void>>();

/** Return an existing per-chat AgentBrowser without allocating one. */
export function existingBrowserFor(sessionId: string): AgentBrowser | undefined {
  return browsers.get(sessionId);
}

/** Return the single per-chat AgentBrowser instance, creating it on first use. */
export function browserFor(sessionId: string): AgentBrowser {
  let browser = browsers.get(sessionId);
  if (!browser) {
    const predecessorClose = closingBrowsers.get(sessionId) ?? null;
    const created = new AgentBrowser(
      sessionId,
      () => {
        if (browsers.get(sessionId) === created) browsers.delete(sessionId);
      },
      predecessorClose
    );
    browser = created;
    browsers.set(sessionId, browser);
  }
  return browser;
}

/**
 * Close one chat's browser session (serialized through its queue).
 * Evicts the controller synchronously BEFORE yielding to `close` and records
 * the in-flight close promise in `closingBrowsers`, so any newer controller
 * captures it as a strict DAG `predecessorClose` — never deadlocking an older
 * controller mid-`runAtomic` and never leaving an untracked daemon.
 */
export async function closeBrowserSession(sessionId: string): Promise<void> {
  const browser = browsers.get(sessionId);
  if (!browser) {
    await closingBrowsers.get(sessionId);
    return;
  }
  browsers.delete(sessionId);
  const previousClose = closingBrowsers.get(sessionId);
  const closing = (async () => {
    if (previousClose) await previousClose.catch(() => {});
    await browser.close();
  })().finally(() => {
    if (closingBrowsers.get(sessionId) === closing) closingBrowsers.delete(sessionId);
  });
  closingBrowsers.set(sessionId, closing);
  await closing;
}

/** Close every browser session opened in this engine lifetime (called on shutdown). */
export async function closeAllBrowserSessions(): Promise<void> {
  const ids = [...browsers.keys()];
  const pending = [...closingBrowsers.values()];
  await Promise.allSettled([...pending, ...ids.map((id) => closeBrowserSession(id))]);
}

/**
 * Sweep leftover daemons belonging strictly to THIS Deus instance's prefix
 * (`browserInstancePrefix()`), leaving other Deus instances, user sessions,
 * and any sessions already registered in `browsers` untouched.
 *
 * The active sweep promise is awaited by `AgentBrowser` before launching its
 * first command so startup cleanup can never race and close a newly started
 * browser.
 */
export async function sweepStaleBrowserSessions(
  activeSessionIds?: ReadonlySet<string>
): Promise<void> {
  const sweep = (async () => {
    try {
      const prefix = browserInstancePrefix();
      const activeNames = new Set(
        activeSessionIds ? [...activeSessionIds].map((id) => browserSessionName(id)) : []
      );
      const { result: listed } = await runChild(undefined, ["session", "list", "--json"], {
        timeoutMs: CLOSE_TIMEOUT_MS,
      });
      if (!listed.success) return;
      const rawSessions = listed.data?.sessions;
      if (!Array.isArray(rawSessions)) return;

      // Exclude sessions registered in `browsers` right before closing as well.
      for (const browser of browsers.values()) {
        activeNames.add(browser.sessionName);
      }

      const stale = rawSessions.filter(
        (name): name is string =>
          typeof name === "string" && name.startsWith(prefix) && !activeNames.has(name)
      );
      await Promise.allSettled(
        stale.map((name) =>
          runChild(name, ["close", "--json"], { timeoutMs: CLOSE_TIMEOUT_MS }).catch(() => null)
        )
      );
    } catch {
      // Best-effort startup hygiene; never fail engine startup.
    }
  })();

  activeSweep = sweep;
  try {
    await sweep;
  } finally {
    if (activeSweep === sweep) activeSweep = null;
  }
}
