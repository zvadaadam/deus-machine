/**
 * Local server discovery — finds running localhost dev servers on this computer.
 *
 * Strategy (upgraded with Rex's `portscan` + Conductor's workspace attribution):
 *  1. Inspect actual listening TCP sockets via OS tooling (`lsof` on macOS, `ss` on Linux),
 *     catching ANY dev runtime port (including dynamic worktree ports outside KNOWN_PORTS)
 *     with zero repeated HTTP spam. Falls back to curated KNOWN_PORTS HTTP probing on
 *     platforms where OS socket inspection is unavailable.
 *  2. Reliability invariant (from Rex's `r0016_terminal_ports_changed`): if an OS scan fails
 *     transiently, preserve the previous known server list instead of flickering or dropping
 *     active servers.
 *  3. Lazily fetch HTML `<title>` and CSS theme ONCE per `(port, pid)` when a new listening
 *     server appears (never hammering `GET /` on every tick), and synthesize a tiny SVG card.
 *  4. Match each process's `cwd` against active Deus workspaces so remote/mobile previews
 *     know which workspace owns each port.
 *  5. Adaptive background cadence (5s → 10s → 20s → 30s while quiet; resets to 5s on change
 *     or client read) and notify subscribers ONLY when the server list actually changes.
 */

import http from "node:http";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import { URL } from "node:url";

import type { LocalServer, LocalServerTheme, LocalServersSnapshot } from "@shared/types";
import { getDatabase } from "../lib/database";
import { computeWorkspacePath } from "../middleware/workspace-loader";
import { recordRelayEvent } from "./relay-log";
import {
  scanOsListeningPorts,
  type OsPortListener,
  type WorkspacePathEntry,
} from "./local-port-scanner";

// ---- Tuning constants ----

/** Per-request timeout for lazy HTML title/theme probing. */
const PROBE_TIMEOUT_MS = 800;
/** Re-probe when a caller reads a snapshot older than this. */
const READ_FRESHNESS_MS = 4_000;
/** Adaptive background sweep intervals (ms): fast when active, quiet when idle. */
const ADAPTIVE_CADENCE_MS = [5_000, 10_000, 20_000, 30_000] as const;
/** Retry metadata probe once after a few seconds if a server was still booting when first seen. */
const METADATA_RETRY_MS = 3_000;
/** Cap HTML body read so a misbehaving page can't blow up memory. */
const MAX_HTML_BYTES = 128 * 1024;
/** Cap CSS body read; we only need theme colors. */
const MAX_CSS_BYTES = 64 * 1024;
/** Most stylesheets to fetch per page when extracting theme. */
const MAX_STYLESHEETS = 2;

/**
 * Curated dev-port set used both as a fallback probe list when OS scanning is
 * unavailable and as a signal for recognizing non-standard dev binaries.
 */
const KNOWN_PORTS: readonly number[] = [
  ...range(3000, 3020), // Next.js, Express, Rails
  ...range(4000, 4010), // Phoenix, Vinxi
  ...range(5000, 5010), // Flask, .NET, AdonisJS
  ...range(5173, 5180), // Vite
  ...range(6006, 6010), // Storybook
  ...range(7000, 7010),
  ...range(8000, 8010), // Django, Python http.server
  ...range(8080, 8090), // Tomcat, generic, Metro (8081)
  ...range(9000, 9010),
  1111,
  1234,
  1313, // Hugo
  1420, // Tauri / Deus web dev
  4200, // Angular
  4321, // Astro
  5555, // Prisma Studio
  8787, // Cloudflare Wrangler / workerd
  19000,
  19001,
  19002, // Expo classic
  24678, // Vite HMR
];
const KNOWN_PORTS_SET: ReadonlySet<number> = new Set(KNOWN_PORTS);

/** Hostnames we consider "local". */
const LOCAL_HOSTS: readonly string[] = ["localhost", "127.0.0.1"];

/**
 * macOS AirPlay Receiver listens on 5000 and 7000 by default and responds
 * to HTTP enough to pass a fallback HTTP probe.
 */
const AIRPLAY_PORTS: ReadonlySet<number> = new Set([5000, 7000]);
const AIRPLAY_SERVER_PREFIX = "airtunes/";

// ---- Module state ----

interface CacheEntry {
  snapshot: LocalServersSnapshot;
  inflight: Promise<LocalServersSnapshot> | null;
}

interface MetadataCacheItem {
  title: string | null;
  theme: LocalServerTheme | null;
  serverHeader: string | null;
  /** True once we got an HTML title/theme or already retried once after boot. */
  settled: boolean;
  probedAt: number;
}

const cache: CacheEntry = {
  snapshot: { servers: [], isLoading: false, refreshedAt: null },
  inflight: null,
};

const metadataCache = new Map<string, MetadataCacheItem>();
const ignoredPorts = new Set<number>();

/** Delay before re-scanning after a PTY prints a dev-server startup phrase (ms). */
const HINT_SCAN_DELAY_MS = 500;
/**
 * High-precision terminal output hints that a dev server just bound a port
 * (inspired by Paradev's PortManager — avoids matching noisy SSH banners or timestamps).
 */
const PORT_HINT_PATTERNS: readonly RegExp[] = [
  /listening\s+on\s+(?:port\s+)?(\d{2,5})/i,
  /server\s+(?:started|running)\s+(?:on|at)\s+(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0)?:?(\d{2,5})/i,
  /ready\s+on\s+(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0)?:?(\d{2,5})/i,
  /\bLocal:\s+https?:\/\//i,
  /development\s+server\s+at\s+https?:\/\//i,
  /Serving\s+HTTP\s+on\s+/i,
];

let backgroundTimer: NodeJS.Timeout | null = null;
let hintTimer: NodeJS.Timeout | null = null;
let backgroundRunning = false;
let cadenceIndex = 0;
let lastFingerprint = "";
let lastOsScanStatus: "idle" | "ok" | "error" | "unsupported" = "idle";
let onRefreshComplete: (() => void) | null = null;

/** Secret-free snapshot of local dev-server discovery health for `/api/relay/diagnostics`. */
export function getLocalServerScanDiagnostics(): {
  osScanStatus: "idle" | "ok" | "error" | "unsupported";
  serverCount: number;
  refreshedAt: number | null;
} {
  return {
    osScanStatus: lastOsScanStatus,
    serverCount: cache.snapshot.servers.length,
    refreshedAt: cache.snapshot.refreshedAt,
  };
}

// ---- Public API ----

/** Exclude Deus's own backend HTTP port from discovered dev servers. */
export function setIgnoredLocalPort(port: number | null): void {
  ignoredPorts.clear();
  if (port !== null && Number.isInteger(port) && port > 0) {
    ignoredPorts.add(port);
  }
}

/**
 * Read the current snapshot. Triggers a background refresh if cache is
 * stale, but always returns immediately with whatever's cached.
 */
export function getDiscoveredServers(): LocalServersSnapshot {
  if (isCacheStale() && cache.inflight === null) {
    cadenceIndex = 0;
    void refreshDiscovery();
  }
  return cache.snapshot;
}

/**
 * Force a refresh. Returns the new snapshot.
 * Concurrent calls dedupe on the same in-flight promise.
 */
export function refreshDiscovery(): Promise<LocalServersSnapshot> {
  if (cache.inflight) return cache.inflight;

  const hadPrevious = cache.snapshot.refreshedAt !== null;
  if (!hadPrevious) {
    cache.snapshot = { ...cache.snapshot, isLoading: true };
  }

  cache.inflight = discoverServers()
    .then((outcome) => {
      if (outcome.status === "error") {
        // Rex reliability invariant: keep the previous known list on transient OS scan errors.
        const preserved: LocalServersSnapshot = {
          ...cache.snapshot,
          isLoading: false,
        };
        cache.snapshot = preserved;
        return preserved;
      }
      const next: LocalServersSnapshot = {
        servers: outcome.servers,
        isLoading: false,
        refreshedAt: Date.now(),
      };
      const nextFingerprint = fingerprintServers(outcome.servers);
      const changed = nextFingerprint !== lastFingerprint || !hadPrevious;
      lastFingerprint = nextFingerprint;
      cache.snapshot = next;
      cadenceIndex = changed ? 0 : Math.min(cadenceIndex + 1, ADAPTIVE_CADENCE_MS.length - 1);
      if (changed) {
        onRefreshComplete?.();
      }
      return next;
    })
    .catch((err) => {
      console.error("[local-servers] refresh failed:", err);
      const next: LocalServersSnapshot = {
        ...cache.snapshot,
        isLoading: false,
      };
      cache.snapshot = next;
      return next;
    })
    .finally(() => {
      cache.inflight = null;
      if (backgroundRunning) {
        scheduleNextBackgroundTick();
      }
    });

  return cache.inflight;
}

/**
 * Register a callback fired after a refresh changes the discovered server list.
 * Used by query-engine to invalidate("localServers") subscribers.
 */
export function setRefreshListener(listener: (() => void) | null): void {
  onRefreshComplete = listener;
}

/** Start the adaptive background sweep. Idempotent. */
export function startBackgroundRefresh(): void {
  if (backgroundRunning) return;
  backgroundRunning = true;
  cadenceIndex = 0;
  scheduleNextBackgroundTick();
}

/**
 * Inspect a PTY output chunk for dev-server startup phrases (Vite `Local:`, Next.js `ready on`,
 * Python `Serving HTTP on`, etc.) and trigger a prompt 500ms scan so newly started servers
 * appear on remote/mobile previews immediately rather than waiting for the next cadence tick.
 */
// Strip ANSI CSI sequences (e.g. Vite's bold/cyan "Local: http://localhost:5173/") before matching.
// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function notifyLocalServerHint(chunkText: string): void {
  if (hintTimer) return;
  const plain = chunkText.includes("\x1b") ? chunkText.replace(ANSI_CSI_RE, "") : chunkText;
  if (!PORT_HINT_PATTERNS.some((p) => p.test(plain))) return;
  cadenceIndex = 0;
  hintTimer = setTimeout(() => {
    hintTimer = null;
    void refreshDiscovery();
  }, HINT_SCAN_DELAY_MS);
  hintTimer.unref();
}

/** Stop the adaptive background sweep. Used on shutdown and by tests. */
export function stopBackgroundRefresh(): void {
  backgroundRunning = false;
  if (backgroundTimer) {
    clearTimeout(backgroundTimer);
    backgroundTimer = null;
  }
  if (hintTimer) {
    clearTimeout(hintTimer);
    hintTimer = null;
  }
}

function scheduleNextBackgroundTick(): void {
  if (backgroundTimer) clearTimeout(backgroundTimer);
  const delay = ADAPTIVE_CADENCE_MS[cadenceIndex] ?? ADAPTIVE_CADENCE_MS.at(-1)!;
  backgroundTimer = setTimeout(() => {
    backgroundTimer = null;
    if (backgroundRunning) void refreshDiscovery();
  }, delay);
  backgroundTimer.unref();
}

// ---- Discovery ----

export function readActiveWorkspaces(db?: ReturnType<typeof getDatabase>): WorkspacePathEntry[] {
  try {
    const targetDb = db ?? getDatabase();
    const rows = targetDb
      .prepare(
        `SELECT w.id, w.slug, w.kind, r.root_path
         FROM workspaces w
         JOIN repositories r ON r.id = w.repository_id
         WHERE w.state != 'archived' AND w.kind != 'cloud'`
      )
      .all() as Array<{
      id: string;
      slug: string | null;
      kind: string | null;
      root_path: string | null;
    }>;
    const entries: WorkspacePathEntry[] = [];
    for (const row of rows) {
      const wsPath = computeWorkspacePath(row);
      if (wsPath) entries.push({ id: row.id, path: wsPath });
    }
    return entries;
  } catch {
    return [];
  }
}

async function discoverServers(): Promise<
  { status: "ok"; servers: LocalServer[] } | { status: "error" }
> {
  const osScan = await scanOsListeningPorts({
    knownPorts: KNOWN_PORTS_SET,
    ignoredPorts,
    workspaces: readActiveWorkspaces(),
  });

  if (osScan.status === "error") {
    if (lastOsScanStatus !== "error") {
      recordRelayEvent({
        event: "preview.port_scan_error",
        state: "off",
        reason: "OS listening-port scan failed; preserving previous server list",
      });
    }
    lastOsScanStatus = "error";
    return { status: "error" };
  }

  if (lastOsScanStatus === "error") {
    recordRelayEvent({
      event: "preview.port_scan_recovered",
      state: "off",
      reason: `OS port scan recovered (${osScan.status})`,
    });
  }
  lastOsScanStatus = osScan.status;

  if (osScan.status === "ok") {
    const servers = await hydrateOsListeners(osScan.listeners);
    return { status: "ok", servers };
  }

  // Fallback for platforms without lsof/ss (e.g. Windows): curated port HTTP scan.
  const servers = await probeAllKnownPorts();
  return { status: "ok", servers };
}

async function hydrateOsListeners(listeners: OsPortListener[]): Promise<LocalServer[]> {
  const now = Date.now();
  const activeKeys = new Set<string>();

  const entries: Array<LocalServer | null> = await Promise.all(
    listeners.map(async (listener): Promise<LocalServer | null> => {
      const key = `${listener.port}:${listener.pid}`;
      activeKeys.add(key);

      let meta = metadataCache.get(key);
      const shouldProbe = !meta || (!meta.settled && now - meta.probedAt >= METADATA_RETRY_MS);

      if (shouldProbe) {
        const url = `http://localhost:${listener.port}/`;
        const probe = await probeUrl(url);
        if (probe.status === "running") {
          const gotRichMetadata = probe.title !== null || probe.theme !== null;
          meta = {
            title: probe.title,
            theme: probe.theme,
            serverHeader: probe.serverHeader,
            settled: gotRichMetadata || meta !== undefined,
            probedAt: now,
          };
        } else {
          // Port is listening on TCP (may still be booting or non-HTTP); avoid hammering it.
          meta = {
            title: null,
            theme: null,
            serverHeader: null,
            settled: meta !== undefined,
            probedAt: now,
          };
        }
        metadataCache.set(key, meta);
      }

      const resolvedMeta = meta!;
      if (isAirPlay(listener.port, resolvedMeta.serverHeader)) return null;

      const url = `http://localhost:${listener.port}/`;
      const fallbackTitle = listener.processName
        ? `${listener.processName} :${listener.port}`
        : `localhost:${listener.port}`;
      const title = resolvedMeta.title ?? fallbackTitle;

      return {
        url,
        host: "localhost",
        port: listener.port,
        title,
        theme: resolvedMeta.theme,
        previewImageDataUrl: synthesizePreviewSvg({ title, url, theme: resolvedMeta.theme }),
        status: "running",
        source: "os-listener",
        pid: listener.pid,
        processName: listener.processName,
        ...(listener.cwd ? { cwd: listener.cwd } : {}),
        ...(listener.workspaceId ? { workspaceId: listener.workspaceId } : {}),
      };
    })
  );

  // Prune metadata cache entries for processes that stopped listening.
  for (const key of metadataCache.keys()) {
    if (!activeKeys.has(key)) metadataCache.delete(key);
  }

  return entries.filter((s): s is LocalServer => s !== null).sort((a, b) => a.port - b.port);
}

// ---- Fallback HTTP Probing ----

interface ProbeSuccess {
  status: "running";
  title: string | null;
  theme: LocalServerTheme | null;
  serverHeader: string | null;
}

interface ProbeFailure {
  status: "offline";
}

type ProbeResult = ProbeSuccess | ProbeFailure;

async function probeAllKnownPorts(): Promise<LocalServer[]> {
  const targets = KNOWN_PORTS.filter((port) => !ignoredPorts.has(port)).map((port) => ({
    host: "localhost",
    port,
    url: `http://localhost:${port}/`,
  }));

  const results = await Promise.all(
    targets.map(async (t) => {
      const result = await probeUrl(t.url);
      if (result.status !== "running") return null;
      if (isAirPlay(t.port, result.serverHeader)) return null;
      return buildServerEntry({ ...t, probe: result });
    })
  );

  return results.filter((s): s is LocalServer => s !== null).sort((a, b) => a.port - b.port);
}

function buildServerEntry(args: {
  host: string;
  port: number;
  url: string;
  probe: ProbeSuccess;
}): LocalServer {
  const { host, port, url, probe } = args;
  const title = probe.title ?? `${host}:${port}`;
  return {
    url,
    host,
    port,
    title,
    theme: probe.theme,
    previewImageDataUrl: synthesizePreviewSvg({ title, url, theme: probe.theme }),
    status: "running",
    source: "port-scan",
  };
}

async function probeUrl(url: string): Promise<ProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    return await probeWithSignal(url, 2, controller.signal);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function probeWithSignal(
  url: string,
  redirectsLeft: number,
  signal: AbortSignal
): Promise<ProbeResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { status: "offline" };
  }
  if (signal.aborted) return { status: "offline" };

  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    const finish = (r: ProbeResult) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };

    const requester = parsed.protocol === "https:" ? https.request : http.request;
    const req = requester(
      parsed,
      {
        method: "GET",
        signal,
        headers: {
          Accept: "text/html,application/xhtml+xml,*/*;q=0.1",
          "User-Agent": "Deus local server discovery",
        },
      },
      async (res) => {
        const redirect = redirectTarget(res, parsed);
        if (redirect && redirectsLeft > 0) {
          res.resume();
          const next = await probeWithSignal(redirect, redirectsLeft - 1, signal);
          finish(next);
          return;
        }

        const status = res.statusCode ?? 0;
        const contentType = String(res.headers["content-type"] ?? "").toLowerCase();
        const serverHeader = headerString(res.headers["server"]);
        const canParseHtml = status >= 200 && status < 300 && contentType.includes("html");

        if (!canParseHtml) {
          res.resume();
          finish({ status: "running", title: null, theme: null, serverHeader });
          return;
        }

        const html = await readBody(res, MAX_HTML_BYTES, signal);
        const title = extractTitle(html);
        const theme = await extractTheme(html, parsed, signal);
        finish({ status: "running", title, theme, serverHeader });
      }
    );

    req.on("error", () => finish({ status: "offline" }));
    req.end();
  });
}

function redirectTarget(res: IncomingMessage, base: URL): string | null {
  const status = res.statusCode ?? 0;
  if (status < 300 || status >= 400) return null;
  const location = res.headers.location;
  if (!location) return null;
  try {
    const next = new URL(location, base);
    if (!isLocalHost(next.hostname)) return null;
    return next.toString();
  } catch {
    return null;
  }
}

function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return LOCAL_HOSTS.includes(h) || h === "[::1]" || h === "::1" || h.endsWith(".localhost");
}

function isAirPlay(port: number, serverHeader: string | null): boolean {
  if (!AIRPLAY_PORTS.has(port)) return false;
  if (serverHeader == null) return false;
  return serverHeader.trim().toLowerCase().startsWith(AIRPLAY_SERVER_PREFIX);
}

function headerString(value: string | string[] | undefined): string | null {
  if (value == null) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

async function readBody(
  res: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal
): Promise<string> {
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;

    const finish = () => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", finish);
      try {
        res.destroy();
      } catch {
        // Stream may already be torn down when the parent req aborted.
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    if (signal.aborted) {
      finish();
      return;
    }
    signal.addEventListener("abort", finish, { once: true });

    res.on("data", (chunk: Buffer) => {
      const room = maxBytes - total;
      if (chunk.length >= room) {
        if (room > 0) chunks.push(chunk.subarray(0, room));
        total = maxBytes;
        finish();
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
    });
    res.on("end", finish);
    res.on("close", finish);
    res.on("error", finish);
  });
}

// ---- HTML parsing ----

function extractTitle(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return null;
  const text = decodeEntities(match[1]).replace(/\s+/g, " ").trim();
  if (text.length === 0) return null;
  return text.slice(0, 120);
}

async function extractTheme(
  html: string,
  base: URL,
  signal: AbortSignal
): Promise<LocalServerTheme | null> {
  const styleSources: string[] = [];

  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    styleSources.push(m[1] ?? "");
  }

  const stylesheetUrls = collectStylesheetUrls(html, base);
  const fetched = await Promise.all(stylesheetUrls.map((u) => fetchCss(u, signal)));
  for (const css of fetched) {
    if (css) styleSources.push(css);
  }

  for (const tag of ["html", "body"] as const) {
    const inline = extractInlineStyleAttr(html, tag);
    if (inline) styleSources.push(inline);
  }

  let backgroundColor: string | null = null;
  let textColor: string | null = null;
  for (const src of styleSources) {
    backgroundColor ??= readDeclaration(src, ["background-color", "background"], ["html", "body"]);
    textColor ??= readDeclaration(src, ["color"], ["html", "body"]);
    if (backgroundColor && textColor) break;
  }

  if (!backgroundColor && !textColor) return null;
  return {
    backgroundColor: backgroundColor ?? "#ffffff",
    textColor: textColor ?? "#1f2937",
  };
}

function collectStylesheetUrls(html: string, base: URL): string[] {
  const urls: string[] = [];
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const rel = readAttr(tag, "rel")?.toLowerCase().split(/\s+/) ?? [];
    if (!rel.includes("stylesheet")) continue;
    const href = readAttr(tag, "href");
    if (!href) continue;
    try {
      const abs = new URL(href, base);
      if (abs.protocol !== base.protocol || abs.host !== base.host) continue;
      if (!isLocalHost(abs.hostname)) continue;
      urls.push(abs.toString());
    } catch {
      // skip unparseable hrefs
    }
    if (urls.length >= MAX_STYLESHEETS) break;
  }
  return urls;
}

async function fetchCss(url: string, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  return new Promise<string | null>((resolve) => {
    const requester = parsed.protocol === "https:" ? https.request : http.request;
    const req = requester(
      parsed,
      {
        method: "GET",
        signal,
        headers: {
          Accept: "text/css,*/*;q=0.1",
          "User-Agent": "Deus local server discovery",
        },
      },
      async (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          resolve(null);
          return;
        }
        const css = await readBody(res, MAX_CSS_BYTES, signal);
        resolve(css);
      }
    );
    req.on("error", () => resolve(null));
    req.end();
  });
}

function readAttr(tag: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(tag);
  if (!m) return null;
  return m[2] ?? m[3] ?? m[4] ?? null;
}

function extractInlineStyleAttr(html: string, tag: "html" | "body"): string | null {
  const re = new RegExp(`<${tag}\\b[^>]*\\sstyle\\s*=\\s*("([^"]*)"|'([^']*)')`, "i");
  const m = re.exec(html);
  if (!m) return null;
  return m[2] ?? m[3] ?? null;
}

function readDeclaration(
  css: string,
  properties: readonly string[],
  selectors: readonly string[]
): string | null {
  let match: string | null = null;
  const ruleRe = /([^{}]+)\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = ruleRe.exec(css)) !== null) {
    const selector = (m[1] ?? "").toLowerCase();
    const body = m[2] ?? "";
    if (!selectors.some((s) => new RegExp(`(^|[\\s,])${s}($|[\\s,{:.])`).test(selector))) continue;

    for (const prop of properties) {
      const re = new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+?)(?:!important)?\\s*(?:;|$)`, "i");
      const dm = re.exec(body);
      if (dm) match = dm[1].trim();
    }
  }

  if (!match) {
    for (const prop of properties) {
      const re = new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+?)(?:!important)?\\s*(?:;|$)`, "i");
      const dm = re.exec(css);
      if (dm) match = dm[1].trim();
    }
  }

  return match;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

// ---- SVG preview ----

function synthesizePreviewSvg(args: {
  title: string;
  url: string;
  theme: LocalServerTheme | null;
}): string {
  const bg = args.theme?.backgroundColor ?? "#ffffff";
  const fg = args.theme?.textColor ?? "#1f2937";
  const safeTitle = escapeXml(truncate(args.title, 64));
  const safeUrl = escapeXml(truncate(args.url.replace(/^https?:\/\//, ""), 72));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="150" viewBox="0 0 240 150"><rect width="240" height="150" rx="10" fill="#f6f7f7"/><rect x="18" y="18" width="204" height="114" rx="8" fill="${escapeXml(bg)}" stroke="#d7dadc"/><circle cx="36" cy="36" r="4" fill="#ff6b6b"/><circle cx="50" cy="36" r="4" fill="#f6c85f"/><circle cx="64" cy="36" r="4" fill="#4ade80"/><rect x="32" y="58" width="176" height="12" rx="6" fill="${escapeXml(fg)}" opacity="0.16"/><rect x="32" y="82" width="124" height="8" rx="4" fill="${escapeXml(fg)}" opacity="0.24"/><text x="32" y="108" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif" font-size="15" font-weight="600" fill="${escapeXml(fg)}">${safeTitle}</text><text x="32" y="126" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif" font-size="10" fill="${escapeXml(fg)}" opacity="0.68">${safeUrl}</text></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// ---- Helpers ----

function fingerprintServers(servers: LocalServer[]): string {
  return servers
    .map((s) => `${s.port}:${s.pid ?? 0}:${s.title ?? ""}:${s.workspaceId ?? ""}`)
    .join("|");
}

function isCacheStale(): boolean {
  const t = cache.snapshot.refreshedAt;
  return t === null || Date.now() - t >= READ_FRESHNESS_MS;
}

function range(start: number, endInclusive: number): number[] {
  const out: number[] = [];
  for (let i = start; i <= endInclusive; i++) out.push(i);
  return out;
}
