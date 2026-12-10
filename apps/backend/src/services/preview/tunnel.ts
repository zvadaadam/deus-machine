// backend/src/services/preview/tunnel.ts
// On-demand outbound preview tunnel from this Mac to apps/preview-relay (PreviewDO).
//
// Idle Macs hold ZERO preview sockets: the tunnel opens only when a user opens
// a localhost preview (via openLocalPreview), syncs stable per-port capability grants live,
// skips idle eviction while HTTP/SSE or HMR WebSocket streams are active, and tears down
// cleanly when closed, when remote access turns off, or when the account changes.

import { WebSocket } from "ws";
import {
  buildPreviewOrigin,
  DEFAULT_PREVIEW_HOST_SUFFIX,
  MAX_PREVIEW_GRANTS,
  MAX_PREVIEW_SERVER_NAME_CHARS,
  PREVIEW_PROTOCOL,
  type PreviewHostFrame,
  type PreviewPortGrant,
  type PreviewRelayFrame,
} from "@shared/types/preview-tunnel";
import { DEFAULT_PREVIEW_RELAY_URL } from "../../lib/network";
import { AppError } from "../../lib/errors";
import { recordRelayEvent } from "../relay-log";
import { getServerName } from "../server-name";
import { getSetting } from "../settings.service";
import { currentAccountSession, obtainHostTicket } from "../remote-machine.service";
import { PreviewHttpProxy } from "./http-proxy";
import { derivePreviewKey, rotatePreviewKey } from "./keys";
import { PreviewWsSplicer } from "./ws-splice";

const GRANT_IDLE_TTL_MS = 30 * 60 * 1000;
const IDLE_SWEEP_MS = 60_000;
const CONNECT_TIMEOUT_MS = 15_000;
const PING_INTERVAL_MS = 25_000;
const PONG_TIMEOUT_MS = 10_000;
const GRANT_ACK_TIMEOUT_MS = 5_000;
const BASE_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;

/** Ports that are never allowed to be forwarded for localhost preview. */
const ALWAYS_BLOCKED_PORTS = new Set([22]);

export interface PreviewGrantInfo {
  port: number;
  url: string;
}

export interface OpenLocalPreviewOptions {
  /** Rotate the capability key for this port, immediately revoking any previously shared URL. */
  rotate?: boolean;
}

interface ActiveGrant {
  port: number;
  key: string;
  lastUsedAt: number;
}

export interface PreviewTunnelConfig {
  relayWsUrl: string;
  hostSuffix: string;
  scheme: "https" | "http";
  relayPort: number | null;
}

function defaultConfig(): PreviewTunnelConfig {
  const relayWsUrl = DEFAULT_PREVIEW_RELAY_URL.replace(/\/+$/, "");
  const hostSuffix = process.env.DEUS_PREVIEW_HOST_SUFFIX || DEFAULT_PREVIEW_HOST_SUFFIX;
  const parsed = new URL(relayWsUrl);
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`Invalid preview relay protocol: ${parsed.protocol}`);
  }
  const scheme = parsed.protocol === "wss:" ? "https" : "http";
  const relayPort = parsed.port ? Number(parsed.port) : null;
  return { relayWsUrl, hostSuffix, scheme, relayPort };
}

export interface PreviewTransport {
  obtainHostTicket: typeof obtainHostTicket;
  currentAccountSession: typeof currentAccountSession;
  getRemoteAccessEnabled: () => boolean;
  getServerName: () => string;
  getConfig: () => PreviewTunnelConfig;
}

const defaultTransport: PreviewTransport = {
  obtainHostTicket,
  currentAccountSession,
  getRemoteAccessEnabled: () => getSetting("remote_access_enabled") === true,
  getServerName,
  getConfig: defaultConfig,
};

let transport: PreviewTransport = defaultTransport;
let backendOwnPort: number | null = null;

// ---- Runtime state ----

const grants = new Map<number, ActiveGrant>();
let tunnelWs: WebSocket | null = null;
let httpProxy: PreviewHttpProxy | null = null;
let wsSplicer: PreviewWsSplicer | null = null;
let registered = false;
let activeMachineId: string | null = null;
let activeAccountId: string | null = null;
let dialController: AbortController | null = null;
let readyPromise: Promise<string> | null = null;
let resolveReady: ((machineId: string) => void) | null = null;
let rejectReady: ((err: Error) => void) | null = null;
let connectTimer: ReturnType<typeof setTimeout> | null = null;
let pingInterval: ReturnType<typeof setInterval> | null = null;
let pongTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let idleSweepTimer: ReturnType<typeof setInterval> | null = null;
let reconnectAttempt = 0;
let nextGrantSeq = 1;
const pendingGrantAcks = new Map<
  number,
  { resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
>();
let onPreviewsChanged: (() => void) | null = null;

function notifyPreviewsChanged(): void {
  try {
    onPreviewsChanged?.();
  } catch {
    /* listener error must not break tunnel state */
  }
}

/** Register a callback invoked whenever active local preview grants change (used to invalidate live WS queries). */
export function setLocalPreviewChangeListener(listener: (() => void) | null): void {
  onPreviewsChanged = listener;
}

function rejectPendingGrantAcks(err: Error): void {
  for (const [seq, waiter] of pendingGrantAcks) {
    clearTimeout(waiter.timer);
    pendingGrantAcks.delete(seq);
    waiter.reject(err);
  }
}

function syncGrantsAndWait(): Promise<void> {
  if (!registered || !tunnelWs || tunnelWs.readyState !== WebSocket.OPEN) {
    return Promise.reject(new AppError(503, "Preview relay connection closed."));
  }
  const seq = nextGrantSeq++;
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingGrantAcks.delete(seq);
      reject(new AppError(504, "Preview relay timed out confirming grant update."));
    }, GRANT_ACK_TIMEOUT_MS);
    pendingGrantAcks.set(seq, { resolve, reject, timer });
    sendJson({ type: "preview_grants", grants: currentGrantsList(), seq });
  });
}

function logPreview(
  event: string,
  extra?: { port?: number; reason?: string; code?: number; attempt?: number; delayMs?: number }
): void {
  recordRelayEvent({
    event,
    state: registered ? "connected" : tunnelWs || dialController ? "connecting" : "off",
    machineId: activeMachineId,
    ...extra,
  });
}

/** Record this backend's own HTTP port so previews can never SSRF into Deus's loopback API. */
export function setPreviewBlockedBackendPort(port: number | null): void {
  backendOwnPort = port;
}

function assertPreviewPortAllowed(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AppError(400, "Port must be an integer between 1 and 65535.");
  }
  if (ALWAYS_BLOCKED_PORTS.has(port)) {
    throw new AppError(403, `Port ${port} cannot be forwarded for preview.`);
  }
  if (backendOwnPort !== null && port === backendOwnPort) {
    throw new AppError(403, "Cannot forward Deus's own backend port.");
  }
}

function currentGrantsList(): PreviewPortGrant[] {
  return [...grants.values()].map(({ port, key }) => ({ port, key }));
}

function buildUrl(port: number, key: string, machineId: string): string {
  const cfg = transport.getConfig();
  return buildPreviewOrigin({
    port,
    machineId,
    key,
    hostSuffix: cfg.hostSuffix,
    scheme: cfg.scheme,
    relayPort: cfg.relayPort,
  });
}

function sendJson(frame: PreviewHostFrame, ws = tunnelWs): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(frame));
  } catch {
    /* handled by close/error */
  }
}

function sendBinary(chunk: Uint8Array, ws: WebSocket): Promise<void> {
  if (ws.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error("Preview tunnel closed"));
  }
  return new Promise<void>((resolve, reject) => {
    ws.send(chunk, { binary: true }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function clearTimers(): void {
  if (connectTimer) {
    clearTimeout(connectTimer);
    connectTimer = null;
  }
  if (pingInterval) {
    clearInterval(pingInterval);
    pingInterval = null;
  }
  if (pongTimer) {
    clearTimeout(pongTimer);
    pongTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function hasActiveTraffic(port: number): boolean {
  return Boolean(httpProxy?.hasActivePort(port) || wsSplicer?.hasActivePort(port));
}

function ensureIdleSweep(): void {
  if (idleSweepTimer) return;
  idleSweepTimer = setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const [port, grant] of grants) {
      if (hasActiveTraffic(port)) {
        grant.lastUsedAt = now;
        continue;
      }
      if (now - grant.lastUsedAt >= GRANT_IDLE_TTL_MS) {
        grants.delete(port);
        httpProxy?.revokePort(port);
        wsSplicer?.revokePort(port);
        logPreview("preview.idle_expired", { port });
        changed = true;
      }
    }
    if (changed) {
      if (grants.size === 0) {
        teardownTunnel(false);
      } else if (registered) {
        sendJson({ type: "preview_grants", grants: currentGrantsList() });
      }
      notifyPreviewsChanged();
    }
  }, IDLE_SWEEP_MS);
  idleSweepTimer.unref();
}

function stopIdleSweep(): void {
  if (idleSweepTimer) {
    clearInterval(idleSweepTimer);
    idleSweepTimer = null;
  }
}

function settleReadyError(err: Error): void {
  const reject = rejectReady;
  resolveReady = null;
  rejectReady = null;
  readyPromise = null;
  reject?.(err);
}

function settleReadyOk(machineId: string): void {
  const resolve = resolveReady;
  resolveReady = null;
  rejectReady = null;
  readyPromise = null;
  resolve?.(machineId);
}

/**
 * Safely close a retired WebSocket, ALWAYS keeping a no-op error listener attached so
 * closing a still-CONNECTING socket in `ws` never emits an uncaught error on the next tick.
 */
function closeSocketSafely(ws: WebSocket, reason: string): void {
  ws.removeAllListeners();
  ws.on("error", () => {});
  try {
    ws.close(1000, reason.slice(0, 120));
  } catch {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
  }
}

function teardownTunnel(clearGrants: boolean): void {
  dialController?.abort();
  dialController = null;
  clearTimers();
  registered = false;
  httpProxy?.dispose();
  httpProxy = null;
  wsSplicer?.dispose();
  wsSplicer = null;
  rejectPendingGrantAcks(new Error("Preview tunnel closed"));
  const ws = tunnelWs;
  tunnelWs = null;
  if (ws) {
    closeSocketSafely(ws, "Preview stopped");
    logPreview("preview.tunnel.closed", { reason: clearGrants ? "cleared" : "idle" });
  }
  const hadGrants = grants.size > 0;
  if (clearGrants) {
    grants.clear();
    activeMachineId = null;
    activeAccountId = null;
  }
  if (grants.size === 0) {
    stopIdleSweep();
  }
  settleReadyError(new Error("Preview tunnel closed"));
  if (clearGrants && hadGrants) {
    notifyPreviewsChanged();
  }
}

function scheduleReconnect(): void {
  if (reconnectTimer || grants.size === 0) return;
  if (!transport.getRemoteAccessEnabled()) return;
  const base = Math.min(BASE_RECONNECT_MS * 2 ** reconnectAttempt, MAX_RECONNECT_MS);
  const delay = Math.min(MAX_RECONNECT_MS, Math.round(base * (0.8 + Math.random() * 0.4)));
  reconnectAttempt += 1;
  logPreview("preview.tunnel.reconnect_scheduled", { attempt: reconnectAttempt, delayMs: delay });
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (grants.size > 0) void openTunnel();
  }, delay);
}

async function openTunnel(): Promise<void> {
  if (
    tunnelWs &&
    (tunnelWs.readyState === WebSocket.OPEN || tunnelWs.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }
  if (dialController) return;

  const session = transport.currentAccountSession();
  if (!session) {
    settleReadyError(
      new AppError(401, "Sign in to Deus Cloud on this computer to share previews.")
    );
    return;
  }
  if (!transport.getRemoteAccessEnabled()) {
    settleReadyError(
      new AppError(403, "Turn on Remote access on this computer to share previews.")
    );
    return;
  }

  let cfg: PreviewTunnelConfig;
  try {
    cfg = transport.getConfig();
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid preview relay configuration";
    logPreview("preview.tunnel.config_error", { reason: message });
    settleReadyError(new AppError(500, message));
    return;
  }

  const controller = new AbortController();
  dialController = controller;
  const rawServerName = transport.getServerName();
  const boundedServerName =
    rawServerName.trim().slice(0, MAX_PREVIEW_SERVER_NAME_CHARS) || undefined;

  let machineId: string;
  let ticket: string;
  try {
    ({ machineId, ticket } = await transport.obtainHostTicket(
      session,
      rawServerName,
      controller.signal
    ));
  } catch (err) {
    if (dialController === controller) dialController = null;
    if (controller.signal.aborted) return;
    const message = err instanceof Error ? err.message : "Failed to authorize preview tunnel";
    logPreview("preview.tunnel.ticket_error", { reason: message });
    settleReadyError(new AppError(503, message));
    scheduleReconnect();
    return;
  }

  if (dialController !== controller || controller.signal.aborted) return;
  dialController = null;
  activeMachineId = machineId;
  activeAccountId = session.accountId;

  const url = `${cfg.relayWsUrl}/api/preview/${encodeURIComponent(machineId)}/tunnel`;
  let ws: WebSocket;
  try {
    ws = new WebSocket(url, [PREVIEW_PROTOCOL, ticket]);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to create preview WebSocket";
    logPreview("preview.tunnel.config_error", { reason: message });
    settleReadyError(new AppError(500, message));
    return;
  }

  // Clean up any lingering CLOSING socket/proxy/timers before installing the replacement.
  clearTimers();
  if (httpProxy) {
    httpProxy.dispose();
    httpProxy = null;
  }
  if (tunnelWs) {
    const stale = tunnelWs;
    tunnelWs = null;
    try {
      stale.terminate();
    } catch {
      /* ignore */
    }
  }

  tunnelWs = ws;
  registered = false;

  const isPortAllowed = (port: number) =>
    grants.has(port) && port !== backendOwnPort && !ALWAYS_BLOCKED_PORTS.has(port);
  const onActivity = (port: number) => {
    const g = grants.get(port);
    if (g) g.lastUsedAt = Date.now();
  };

  const nextHttp = new PreviewHttpProxy({
    sendJson: (frame) => sendJson(frame, ws),
    sendBinary: (chunk) => sendBinary(chunk, ws),
    isPortAllowed,
    onActivity,
  });
  httpProxy = nextHttp;

  // Keep spliced WebSockets alive across transient control-tunnel reconnects so live
  // Vite/Next HMR sockets aren't interrupted by a brief control-socket blip.
  let activeWsSplicer = wsSplicer;
  if (!activeWsSplicer) {
    activeWsSplicer = new PreviewWsSplicer({
      sendJson: (frame) => sendJson(frame),
      isPortAllowed,
      dialBackBaseUrl: () => {
        const currentCfg = transport.getConfig();
        const mid = activeMachineId ?? machineId;
        return `${currentCfg.relayWsUrl}/api/preview/${encodeURIComponent(mid)}`;
      },
      onActivity,
      onDialFailed: (port, reason) => logPreview("preview.ws.dial_failed", { port, reason }),
    });
    wsSplicer = activeWsSplicer;
  }

  connectTimer = setTimeout(() => {
    if (tunnelWs === ws && !registered) {
      logPreview("preview.tunnel.timeout");
      ws.terminate();
      settleReadyError(new AppError(504, "Preview relay connection timed out."));
    }
  }, CONNECT_TIMEOUT_MS);

  ws.on("open", () => {
    if (tunnelWs !== ws) return;
    sendJson(
      {
        type: "preview_register",
        grants: currentGrantsList(),
        ...(boundedServerName ? { serverName: boundedServerName } : {}),
      },
      ws
    );
  });

  ws.on("message", (data, isBinary) => {
    if (tunnelWs !== ws) return;
    if (isBinary) {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      nextHttp.receiveBinary(buf);
      return;
    }
    let parsed: PreviewRelayFrame;
    try {
      parsed = JSON.parse(data.toString()) as PreviewRelayFrame;
    } catch {
      return;
    }
    switch (parsed.type) {
      case "preview_registered":
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        registered = true;
        reconnectAttempt = 0;
        startKeepalive(ws);
        logPreview("preview.tunnel.registered");
        settleReadyOk(machineId);
        return;
      case "preview_grants_ack": {
        const waiter = pendingGrantAcks.get(parsed.seq);
        if (waiter) {
          clearTimeout(waiter.timer);
          pendingGrantAcks.delete(parsed.seq);
          waiter.resolve();
        }
        return;
      }
      case "preview_pong":
        if (pongTimer) {
          clearTimeout(pongTimer);
          pongTimer = null;
        }
        return;
      case "http_open":
        nextHttp.open(parsed);
        return;
      case "http_req_end":
        nextHttp.endRequest(parsed.streamId);
        return;
      case "http_credit":
        nextHttp.grantResponseCredit(parsed.streamId, parsed.bytes);
        return;
      case "http_cancel":
        nextHttp.cancel(parsed.streamId);
        return;
      case "ws_dial":
        void activeWsSplicer.handleDial(parsed);
        return;
      default:
        return;
    }
  });

  const handleClose = (code?: number, reasonBuf?: Buffer) => {
    if (tunnelWs !== ws) return;
    clearTimers();
    registered = false;
    tunnelWs = null;
    if (httpProxy === nextHttp) {
      nextHttp.dispose();
      httpProxy = null;
    }
    if (grants.size === 0 && wsSplicer === activeWsSplicer) {
      activeWsSplicer.dispose();
      wsSplicer = null;
    }
    rejectPendingGrantAcks(new AppError(503, "Preview relay connection closed."));
    logPreview("preview.tunnel.disconnected", {
      code,
      reason: reasonBuf?.toString(),
    });
    settleReadyError(new AppError(503, "Preview relay connection closed."));
    if (grants.size > 0) {
      scheduleReconnect();
    }
  };

  ws.on("close", handleClose);
  ws.on("error", () => {
    if (tunnelWs === ws && !registered) {
      ws.terminate();
    }
  });
}

function startKeepalive(ws: WebSocket): void {
  if (pingInterval) clearInterval(pingInterval);
  pingInterval = setInterval(() => {
    if (tunnelWs !== ws || ws.readyState !== WebSocket.OPEN) return;
    if (pongTimer) return;
    sendJson({ type: "preview_ping" }, ws);
    pongTimer = setTimeout(() => {
      pongTimer = null;
      if (tunnelWs === ws) {
        logPreview("preview.tunnel.ping_timeout");
        ws.terminate();
      }
    }, PONG_TIMEOUT_MS);
  }, PING_INTERVAL_MS);
  pingInterval.unref();
}

function ensureTunnelReady(): Promise<string> {
  if (registered && tunnelWs?.readyState === WebSocket.OPEN && activeMachineId) {
    return Promise.resolve(activeMachineId);
  }
  if (!readyPromise) {
    readyPromise = new Promise<string>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Defer start by one microtask so synchronous config errors never reject before caller awaits.
    queueMicrotask(() => void openTunnel());
  }
  return readyPromise;
}

// ---- Public API ----

/**
 * Enable remote preview for `localhost:<port>` on this computer, opening the on-demand
 * preview tunnel if needed, and return its stable capability preview origin URL.
 * Pass `{ rotate: true }` to rotate the port's key and immediately revoke the previous URL.
 */
export async function openLocalPreview(
  port: number,
  options?: OpenLocalPreviewOptions
): Promise<PreviewGrantInfo> {
  assertPreviewPortAllowed(port);

  const session = transport.currentAccountSession();
  if (!session) {
    throw new AppError(401, "Sign in to Deus Cloud on this computer to share previews.");
  }
  if (!transport.getRemoteAccessEnabled()) {
    throw new AppError(403, "Turn on Remote access on this computer to share previews.");
  }
  if (activeAccountId && activeAccountId !== session.accountId) {
    teardownTunnel(true);
  }

  const existing = grants.get(port);
  if (!existing && grants.size >= MAX_PREVIEW_GRANTS) {
    throw new AppError(
      429,
      `Too many active local previews (maximum ${MAX_PREVIEW_GRANTS}). Close one first.`
    );
  }

  const now = Date.now();
  const isNewGrant = !existing;
  let grant: ActiveGrant;
  if (options?.rotate) {
    const rotatedKey = rotatePreviewKey(session.accountId, port);
    grant = {
      port,
      key: rotatedKey,
      lastUsedAt: now,
    };
    grants.set(port, grant);
    // Tear down any streams running on the old key immediately on this Mac too.
    httpProxy?.revokePort(port);
    wsSplicer?.revokePort(port);
    logPreview("preview.rotated", { port });
  } else if (!existing) {
    grant = {
      port,
      key: derivePreviewKey(session.accountId, port),
      lastUsedAt: now,
    };
    grants.set(port, grant);
    logPreview("preview.opened", { port });
  } else {
    existing.lastUsedAt = now;
    grant = existing;
  }
  ensureIdleSweep();

  try {
    const machineId =
      registered && tunnelWs?.readyState === WebSocket.OPEN && activeMachineId
        ? activeMachineId
        : await ensureTunnelReady();
    const expectedWs = tunnelWs;
    // Confirm the latest grant snapshot on PreviewDO before returning the URL so the
    // caller's very first HTTP/WS request can never race `preview_grants` on the wire.
    await syncGrantsAndWait();
    if (grants.get(port) !== grant || tunnelWs !== expectedWs || !registered) {
      throw new AppError(409, "Preview changed before it finished opening.");
    }
    notifyPreviewsChanged();
    return { port, url: buildUrl(port, grant.key, machineId) };
  } catch (err) {
    if (isNewGrant && grants.get(port) === grant) {
      // Roll back unconfirmed brand-new grants cleanly on BOTH already-open and fresh tunnels.
      grants.delete(port);
      if (grants.size === 0) {
        teardownTunnel(false);
        stopIdleSweep();
      } else if (registered && tunnelWs?.readyState === WebSocket.OPEN) {
        sendJson({ type: "preview_grants", grants: currentGrantsList() });
      }
      notifyPreviewsChanged();
    } else if (options?.rotate && grants.get(port) === grant) {
      // Rotation already persisted the new key locally; if confirmation failed (e.g. ACK timeout),
      // force-reconnect the tunnel so PreviewDO cannot keep serving the old key and notifies clients.
      if (tunnelWs && tunnelWs.readyState === WebSocket.OPEN) {
        tunnelWs.terminate();
      }
      notifyPreviewsChanged();
    }
    throw err;
  }
}

/** Revoke a single port's preview grant and terminate its live HTTP/WS streams immediately. */
export function closeLocalPreview(port: number): { closed: boolean } {
  const existed = grants.delete(port);
  if (!existed) return { closed: false };
  httpProxy?.revokePort(port);
  wsSplicer?.revokePort(port);
  logPreview("preview.closed", { port });
  if (grants.size === 0) {
    teardownTunnel(false);
    stopIdleSweep();
  } else if (registered) {
    sendJson({ type: "preview_grants", grants: currentGrantsList() });
  }
  notifyPreviewsChanged();
  return { closed: true };
}

/** Currently active localhost preview grants on this computer. */
export function listLocalPreviews(): PreviewGrantInfo[] {
  if (!activeMachineId) return [];
  const machineId = activeMachineId;
  return [...grants.values()].map(({ port, key }) => ({
    port,
    url: buildUrl(port, key, machineId),
  }));
}

/** Tear down all active preview grants and close the preview tunnel (on shutdown or remote-access off). */
export function closeAllLocalPreviews(): void {
  teardownTunnel(true);
}

/** Test-only helper: simulate a transient tunnel socket drop without clearing grants (for reconnect testing). */
export function _dropPreviewTunnelForTest(): boolean {
  if (!tunnelWs) return false;
  tunnelWs.terminate();
  return true;
}

/** Test-only transport injection hook. */
export function _setPreviewTunnelTransportForTest(
  override: Partial<PreviewTransport> | null
): void {
  teardownTunnel(true);
  transport = override ? { ...defaultTransport, ...override } : defaultTransport;
}
