// backend/src/services/preview-tunnel.service.ts
// On-demand outbound preview tunnel from this Mac to apps/preview-relay (PreviewDO).
//
// Idle Macs hold ZERO preview sockets: the tunnel opens only when a user opens
// a localhost preview (via openLocalPreview), syncs active per-port grants live,
// auto-expires idle grants after 30 minutes, and tears down cleanly when closed,
// when remote access turns off, or when the account changes.

import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import {
  buildPreviewOrigin,
  DEFAULT_PREVIEW_HOST_SUFFIX,
  PREVIEW_PROTOCOL,
  type PreviewHostFrame,
  type PreviewPortGrant,
  type PreviewRelayFrame,
} from "@shared/types/preview-tunnel";
import { DEFAULT_PREVIEW_RELAY_URL } from "../lib/network";
import { AppError } from "../lib/errors";
import { PreviewProxyEngine } from "./preview-proxy";
import { getServerName } from "./server-name";
import { getSetting } from "./settings.service";
import { currentAccountSession, obtainHostTicket } from "./remote-machine.service";

const GRANT_IDLE_TTL_MS = 30 * 60 * 1000;
const IDLE_SWEEP_MS = 60_000;
const CONNECT_TIMEOUT_MS = 15_000;
const PING_INTERVAL_MS = 25_000;
const PONG_TIMEOUT_MS = 10_000;
const BASE_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;

/** Ports that are never allowed to be forwarded for localhost preview. */
const ALWAYS_BLOCKED_PORTS = new Set([22]);

export interface PreviewGrantInfo {
  port: number;
  url: string;
}

interface ActiveGrant {
  port: number;
  key: string;
  createdAt: number;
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
  const scheme = parsed.protocol === "wss:" ? "https" : "http";
  const relayPort = parsed.port ? Number(parsed.port) : null;
  return { relayWsUrl, hostSuffix, scheme, relayPort };
}

interface PreviewTransport {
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
let proxyEngine: PreviewProxyEngine | null = null;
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

function ensureIdleSweep(): void {
  if (idleSweepTimer) return;
  idleSweepTimer = setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const [port, grant] of grants) {
      if (now - grant.lastUsedAt >= GRANT_IDLE_TTL_MS) {
        grants.delete(port);
        proxyEngine?.revokePort(port);
        changed = true;
      }
    }
    if (changed) {
      if (grants.size === 0) {
        teardownTunnel(false);
      } else if (registered) {
        sendJson({ type: "preview_grants", grants: currentGrantsList() });
      }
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

function teardownTunnel(clearGrants: boolean): void {
  dialController?.abort();
  dialController = null;
  clearTimers();
  registered = false;
  proxyEngine?.dispose();
  proxyEngine = null;
  const ws = tunnelWs;
  tunnelWs = null;
  if (ws) {
    ws.removeAllListeners();
    try {
      ws.close(1000, "Preview stopped");
    } catch {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
  }
  if (clearGrants) {
    grants.clear();
    activeMachineId = null;
    activeAccountId = null;
  }
  if (grants.size === 0) {
    stopIdleSweep();
  }
  settleReadyError(new Error("Preview tunnel closed"));
}

function scheduleReconnect(): void {
  if (reconnectTimer || grants.size === 0) return;
  if (!transport.getRemoteAccessEnabled()) return;
  const base = Math.min(BASE_RECONNECT_MS * 2 ** reconnectAttempt, MAX_RECONNECT_MS);
  const delay = Math.min(MAX_RECONNECT_MS, Math.round(base * (0.8 + Math.random() * 0.4)));
  reconnectAttempt += 1;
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

  const controller = new AbortController();
  dialController = controller;
  const serverName = transport.getServerName();
  const cfg = transport.getConfig();

  let machineId: string;
  let ticket: string;
  try {
    ({ machineId, ticket } = await transport.obtainHostTicket(
      session,
      serverName,
      controller.signal
    ));
  } catch (err) {
    if (dialController === controller) dialController = null;
    if (controller.signal.aborted) return;
    const message = err instanceof Error ? err.message : "Failed to authorize preview tunnel";
    settleReadyError(new AppError(503, message));
    scheduleReconnect();
    return;
  }

  if (dialController !== controller || controller.signal.aborted) return;
  dialController = null;
  activeMachineId = machineId;
  activeAccountId = session.accountId;

  const url = `${cfg.relayWsUrl}/api/preview/${encodeURIComponent(machineId)}/tunnel`;
  const ws = new WebSocket(url, [PREVIEW_PROTOCOL, ticket]);
  tunnelWs = ws;
  registered = false;

  const engine = new PreviewProxyEngine({
    sendJson: (frame) => sendJson(frame, ws),
    sendBinary: (chunk) => sendBinary(chunk, ws),
    isPortAllowed: (port) =>
      grants.has(port) && port !== backendOwnPort && !ALWAYS_BLOCKED_PORTS.has(port),
    dialBackBaseUrl: () => `${cfg.relayWsUrl}/api/preview/${encodeURIComponent(machineId)}`,
    onActivity: (port) => {
      const g = grants.get(port);
      if (g) g.lastUsedAt = Date.now();
    },
  });
  proxyEngine = engine;

  connectTimer = setTimeout(() => {
    if (tunnelWs === ws && !registered) {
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
        serverName,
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
      engine.receiveBinary(buf);
      return;
    }
    let parsed: PreviewRelayFrame;
    try {
      parsed = JSON.parse(data.toString()) as PreviewRelayFrame;
    } catch {
      return;
    }
    if (parsed.type === "preview_registered") {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      registered = true;
      reconnectAttempt = 0;
      startKeepalive(ws);
      settleReadyOk(machineId);
      return;
    }
    if (parsed.type === "preview_pong") {
      if (pongTimer) {
        clearTimeout(pongTimer);
        pongTimer = null;
      }
      return;
    }
    engine.receiveJson(parsed);
  });

  const handleClose = () => {
    if (tunnelWs !== ws) return;
    clearTimers();
    registered = false;
    tunnelWs = null;
    if (proxyEngine === engine) {
      engine.dispose();
      proxyEngine = null;
    }
    settleReadyError(new AppError(503, "Preview relay connection closed."));
    if (grants.size > 0) {
      scheduleReconnect();
    }
  };

  ws.on("close", handleClose);
  ws.on("error", () => {
    // Followed by close; ensure stuck handshake settles promptly.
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
      if (tunnelWs === ws) ws.terminate();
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
    void openTunnel();
  }
  return readyPromise;
}

// ---- Public API ----

/**
 * Enable remote preview for `localhost:<port>` on this computer, opening the on-demand
 * preview tunnel if needed, and return its capability preview origin URL.
 */
export async function openLocalPreview(port: number): Promise<PreviewGrantInfo> {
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

  let grant = grants.get(port);
  const now = Date.now();
  if (!grant) {
    grant = {
      port,
      key: randomBytes(16).toString("hex"),
      createdAt: now,
      lastUsedAt: now,
    };
    grants.set(port, grant);
  } else {
    grant.lastUsedAt = now;
  }
  ensureIdleSweep();

  if (registered && tunnelWs?.readyState === WebSocket.OPEN && activeMachineId) {
    sendJson({ type: "preview_grants", grants: currentGrantsList() });
    return { port, url: buildUrl(port, grant.key, activeMachineId) };
  }

  try {
    const machineId = await ensureTunnelReady();
    // Push latest grant list in case another port was added while connecting.
    sendJson({ type: "preview_grants", grants: currentGrantsList() });
    return { port, url: buildUrl(port, grant.key, machineId) };
  } catch (err) {
    if (!registered) {
      grants.delete(port);
      if (grants.size === 0) teardownTunnel(false);
    }
    throw err;
  }
}

/** Revoke a single port's preview link and close its live HTTP/WS streams immediately. */
export function closeLocalPreview(port: number): { closed: boolean } {
  const existed = grants.delete(port);
  if (!existed) return { closed: false };
  proxyEngine?.revokePort(port);
  if (grants.size === 0) {
    teardownTunnel(false);
    stopIdleSweep();
  } else if (registered) {
    sendJson({ type: "preview_grants", grants: currentGrantsList() });
  }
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

/** Test-only transport injection hook. */
export function _setPreviewTunnelTransportForTest(
  override: Partial<PreviewTransport> | null
): void {
  teardownTunnel(true);
  transport = override ? { ...defaultTransport, ...override } : defaultTransport;
}
