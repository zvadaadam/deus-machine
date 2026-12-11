// backend/src/services/preview/tunnel.ts
// On-demand outbound preview tunnel from this Mac to apps/preview-relay (PreviewDO).
//
// Modeled as an explicit discriminated-union state machine (`TunnelPhase`) so
// mutually exclusive socket/timer/proxy resources can never drift or leak across
// reconnects, cancellations, or account switches.
//
// Idle Macs hold ZERO preview sockets: the tunnel opens only when a user opens
// a localhost preview (via openLocalPreview), syncs stable per-port capability grants live,
// skips idle eviction while HTTP/SSE or HMR WebSocket streams are active, and tears down
// cleanly when closed, when remote access turns off, or when the account changes.

import { match } from "ts-pattern";
import { WebSocket } from "ws";
import { z } from "zod";
import {
  buildPreviewOrigin,
  DEFAULT_PREVIEW_HOST_SUFFIX,
  MAX_PREVIEW_GRANTS,
  MAX_PREVIEW_HEADER_NAME,
  MAX_PREVIEW_HEADER_VALUE,
  MAX_PREVIEW_HEADERS,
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
const ERROR_LOG_THROTTLE_MS = 5_000;
const MAX_THROTTLED_ERROR_KEYS = 64;

/** Ports that are never allowed to be forwarded for localhost preview. */
const ALWAYS_BLOCKED_PORTS = new Set([22]);

const streamIdSchema = z.number().int().min(0).max(0xffff_ffff);
const portSchema = z.number().int().min(1).max(65535);
const creditBytesSchema = z.number().int().min(1).max(0x4000_0000);
const headerTupleSchema = z.tuple([
  z.string().min(1).max(MAX_PREVIEW_HEADER_NAME),
  z.string().max(MAX_PREVIEW_HEADER_VALUE),
]);

const previewRelayFrameSchema: z.ZodType<PreviewRelayFrame> = z.discriminatedUnion("type", [
  z.object({ type: z.literal("preview_registered") }),
  z.object({ type: z.literal("preview_grants_ack"), seq: streamIdSchema }),
  z.object({ type: z.literal("preview_pong") }),
  z.object({
    type: z.literal("http_open"),
    streamId: streamIdSchema,
    port: portSchema,
    method: z.string().min(1).max(32),
    path: z.string().max(65_536),
    previewOrigin: z.string().min(1).max(2048),
    headers: z.array(headerTupleSchema).max(MAX_PREVIEW_HEADERS),
    hasBody: z.boolean(),
    credit: creditBytesSchema,
  }),
  z.object({ type: z.literal("http_req_end"), streamId: streamIdSchema }),
  z.object({ type: z.literal("http_credit"), streamId: streamIdSchema, bytes: creditBytesSchema }),
  z.object({ type: z.literal("http_cancel"), streamId: streamIdSchema }),
  z.object({
    type: z.literal("ws_dial"),
    dialId: z.string().min(1).max(128),
    dialSecret: z.string().min(1).max(256),
    port: portSchema,
    path: z.string().max(65_536),
    previewOrigin: z.string().min(1).max(2048),
    headers: z.array(headerTupleSchema).max(MAX_PREVIEW_HEADERS),
    protocols: z.array(z.string().max(256)).max(32),
  }),
  z.object({ type: z.literal("error"), message: z.string().max(4096) }),
]);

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
  confirmed?: boolean;
}

export interface PreviewTunnelConfig {
  relayWsUrl: string;
  hostSuffix: string;
  scheme: "https" | "http";
  relayPort: number | null;
}

/**
 * Mutually exclusive tunnel connection phases. Every socket, proxy, abort controller,
 * and timer lives strictly on the phase that owns it and is cleaned up exhaustively
 * by `exitPhase` whenever leaving that phase.
 */
type TunnelPhase =
  | { kind: "off"; reconnectTimer: ReturnType<typeof setTimeout> | null }
  | { kind: "acquiring_ticket"; accountId: string; controller: AbortController }
  | {
      kind: "registering";
      machineId: string;
      accountId: string;
      ws: WebSocket;
      httpProxy: PreviewHttpProxy;
      connectTimer: ReturnType<typeof setTimeout>;
    }
  | {
      kind: "ready";
      machineId: string;
      accountId: string;
      ws: WebSocket;
      httpProxy: PreviewHttpProxy;
      pingInterval: ReturnType<typeof setInterval>;
      pongTimer: ReturnType<typeof setTimeout> | null;
    };

export type PreviewTunnelPhaseKind = TunnelPhase["kind"];

interface ReadyWaiter {
  promise: Promise<string>;
  resolve: (machineId: string) => void;
  reject: (err: Error) => void;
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
  getRemotePreviewEnabled: () => boolean;
  getServerName: () => string;
  getConfig: () => PreviewTunnelConfig;
}

const defaultTransport: PreviewTransport = {
  obtainHostTicket,
  currentAccountSession,
  getRemoteAccessEnabled: () => getSetting("remote_access_enabled") === true,
  getRemotePreviewEnabled: () => getSetting("remote_preview") === true,
  getServerName,
  getConfig: defaultConfig,
};

let transport: PreviewTransport = defaultTransport;
let backendOwnPort: number | null = null;

// ---- State machine & owned runtime state ----

const grants = new Map<number, ActiveGrant>();
let phase: TunnelPhase = { kind: "off", reconnectTimer: null };
/** Preserved across transient control-tunnel reconnects while grants stay open. */
let sessionIdentity: { machineId: string; accountId: string } | null = null;
/** Survives transient control-tunnel blips so live Vite/Next HMR sockets stay up. */
let wsSplicer: PreviewWsSplicer | null = null;
let readyWaiter: ReadyWaiter | null = null;
let idleSweepTimer: ReturnType<typeof setInterval> | null = null;
let reconnectAttempt = 0;
let nextGrantSeq = 1;
const pendingGrantAcks = new Map<
  number,
  { resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
>();
let onPreviewsChanged: (() => void) | null = null;
const lastErrorLogAt = new Map<string, number>();

function logPreviewThrottled(event: string, port: number, reason: string): void {
  const now = Date.now();
  const key = `${event}:${port}:${reason.slice(0, 80)}`;
  const prev = lastErrorLogAt.get(key);
  if (prev !== undefined && now - prev < ERROR_LOG_THROTTLE_MS) return;
  if (lastErrorLogAt.size >= MAX_THROTTLED_ERROR_KEYS) lastErrorLogAt.clear();
  lastErrorLogAt.set(key, now);
  logPreview(event, { port, reason });
}

function activeHttpProxy(): PreviewHttpProxy | null {
  return phase.kind === "registering" || phase.kind === "ready" ? phase.httpProxy : null;
}

function activeSocket(): WebSocket | null {
  return phase.kind === "registering" || phase.kind === "ready" ? phase.ws : null;
}

function isPhaseSocket(ws: WebSocket): boolean {
  return (phase.kind === "registering" || phase.kind === "ready") && phase.ws === ws;
}

function currentAccountId(): string | null {
  if (phase.kind !== "off") return phase.accountId;
  return sessionIdentity?.accountId ?? null;
}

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
  if (phase.kind !== "ready" || phase.ws.readyState !== WebSocket.OPEN) {
    return Promise.reject(new AppError(503, "Preview relay connection closed."));
  }
  const ws = phase.ws;
  const seq = nextGrantSeq++;
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingGrantAcks.delete(seq);
      reject(new AppError(504, "Preview relay timed out confirming grant update."));
    }, GRANT_ACK_TIMEOUT_MS);
    pendingGrantAcks.set(seq, { resolve, reject, timer });
    sendJson({ type: "preview_grants", grants: currentGrantsList(), seq }, ws);
  });
}

function logPreview(
  event: string,
  extra?: { port?: number; reason?: string; code?: number; attempt?: number; delayMs?: number }
): void {
  const state = match(phase)
    .with({ kind: "ready" }, () => "connected" as const)
    .with({ kind: "off" }, () => "off" as const)
    .with({ kind: "acquiring_ticket" }, { kind: "registering" }, () => "connecting" as const)
    .exhaustive();
  recordRelayEvent({
    event,
    state,
    machineId: sessionIdentity?.machineId ?? null,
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

function sendJson(frame: PreviewHostFrame, ws = activeSocket()): void {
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

/**
 * Exhaustively release every resource owned by `current` before moving to a new phase.
 * Pass `closeReason = null` only when the socket has already emitted `"close"`.
 */
function exitPhase(current: TunnelPhase, closeReason: string | null): boolean {
  return match(current)
    .with({ kind: "off" }, (s) => {
      if (s.reconnectTimer) clearTimeout(s.reconnectTimer);
      return false;
    })
    .with({ kind: "acquiring_ticket" }, (s) => {
      s.controller.abort();
      return false;
    })
    .with({ kind: "registering" }, (s) => {
      clearTimeout(s.connectTimer);
      s.httpProxy.dispose();
      if (closeReason !== null) closeSocketSafely(s.ws, closeReason);
      return true;
    })
    .with({ kind: "ready" }, (s) => {
      clearInterval(s.pingInterval);
      if (s.pongTimer) clearTimeout(s.pongTimer);
      s.httpProxy.dispose();
      if (closeReason !== null) closeSocketSafely(s.ws, closeReason);
      return true;
    })
    .exhaustive();
}

function hasActiveTraffic(port: number): boolean {
  return Boolean(activeHttpProxy()?.hasActivePort(port) || wsSplicer?.hasActivePort(port));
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
        activeHttpProxy()?.revokePort(port);
        wsSplicer?.revokePort(port);
        logPreview("preview.idle_expired", { port });
        changed = true;
      }
    }
    if (changed) {
      if (grants.size === 0) {
        teardownTunnel(false);
      } else if (phase.kind === "ready") {
        sendJson({ type: "preview_grants", grants: currentGrantsList() }, phase.ws);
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
  const waiter = readyWaiter;
  readyWaiter = null;
  waiter?.reject(err);
}

function settleReadyOk(machineId: string): void {
  const waiter = readyWaiter;
  readyWaiter = null;
  waiter?.resolve(machineId);
}

function teardownTunnel(clearGrants: boolean): void {
  const hadSocket = exitPhase(phase, "Preview stopped");
  phase = { kind: "off", reconnectTimer: null };
  wsSplicer?.dispose();
  wsSplicer = null;
  rejectPendingGrantAcks(new Error("Preview tunnel closed"));
  if (hadSocket) {
    logPreview("preview.tunnel.closed", { reason: clearGrants ? "cleared" : "idle" });
  }
  const hadGrants = grants.size > 0;
  if (clearGrants) {
    grants.clear();
    sessionIdentity = null;
    reconnectAttempt = 0;
    lastErrorLogAt.clear();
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
  if (phase.kind !== "off" || phase.reconnectTimer || grants.size === 0) return;
  if (!transport.getRemoteAccessEnabled() || !transport.getRemotePreviewEnabled()) return;
  const base = Math.min(BASE_RECONNECT_MS * 2 ** reconnectAttempt, MAX_RECONNECT_MS);
  const delay = Math.min(MAX_RECONNECT_MS, Math.round(base * (0.8 + Math.random() * 0.4)));
  reconnectAttempt += 1;
  logPreview("preview.tunnel.reconnect_scheduled", { attempt: reconnectAttempt, delayMs: delay });
  phase = {
    kind: "off",
    reconnectTimer: setTimeout(() => {
      if (phase.kind === "off") phase = { kind: "off", reconnectTimer: null };
      if (grants.size > 0) void openTunnel();
    }, delay),
  };
}

function promoteToReady(ws: WebSocket): void {
  if (phase.kind !== "registering" || phase.ws !== ws) return;
  clearTimeout(phase.connectTimer);
  const { machineId, accountId, httpProxy } = phase;
  const pingInterval = setInterval(() => {
    if (phase.kind !== "ready" || phase.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
    if (phase.pongTimer) return;
    sendJson({ type: "preview_ping" }, ws);
    const pongTimer = setTimeout(() => {
      if (phase.kind === "ready" && phase.ws === ws) {
        phase.pongTimer = null;
        logPreview("preview.tunnel.ping_timeout");
        ws.terminate();
      }
    }, PONG_TIMEOUT_MS);
    phase.pongTimer = pongTimer;
  }, PING_INTERVAL_MS);
  pingInterval.unref();

  phase = {
    kind: "ready",
    machineId,
    accountId,
    ws,
    httpProxy,
    pingInterval,
    pongTimer: null,
  };
  reconnectAttempt = 0;
  logPreview("preview.tunnel.registered");
  settleReadyOk(machineId);
}

async function openTunnel(): Promise<void> {
  const alreadyOpeningOrOpen = match(phase)
    .with({ kind: "acquiring_ticket" }, () => true)
    .with(
      { kind: "registering" },
      (s) => s.ws.readyState === WebSocket.OPEN || s.ws.readyState === WebSocket.CONNECTING
    )
    .with({ kind: "ready" }, (s) => s.ws.readyState === WebSocket.OPEN)
    .with({ kind: "off" }, () => false)
    .exhaustive();
  if (alreadyOpeningOrOpen) return;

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
  if (!transport.getRemotePreviewEnabled()) {
    settleReadyError(
      new AppError(
        403,
        "Turn on Experimental → Remote localhost preview on this computer to share previews."
      )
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

  // Clean up any stale reconnect timer or CLOSING socket before dialing.
  exitPhase(phase, "Reconnecting preview tunnel");
  const controller = new AbortController();
  phase = { kind: "acquiring_ticket", accountId: session.accountId, controller };

  let rawServerName = "";
  let boundedServerName: string | undefined;
  let machineId: string;
  let ticket: string;
  try {
    const candidateName: unknown = transport.getServerName();
    rawServerName = typeof candidateName === "string" ? candidateName : "";
    boundedServerName = rawServerName.trim().slice(0, MAX_PREVIEW_SERVER_NAME_CHARS) || undefined;
    ({ machineId, ticket } = await transport.obtainHostTicket(
      session,
      rawServerName,
      controller.signal
    ));
  } catch (err) {
    if (phase.kind === "acquiring_ticket" && phase.controller === controller) {
      phase = { kind: "off", reconnectTimer: null };
    }
    if (controller.signal.aborted) return;
    const message = err instanceof Error ? err.message : "Failed to authorize preview tunnel";
    logPreview("preview.tunnel.ticket_error", { reason: message });
    settleReadyError(new AppError(503, message));
    scheduleReconnect();
    return;
  }

  if (
    phase.kind !== "acquiring_ticket" ||
    phase.controller !== controller ||
    controller.signal.aborted
  ) {
    return;
  }

  const url = `${cfg.relayWsUrl}/api/preview/${encodeURIComponent(machineId)}/tunnel`;
  let ws: WebSocket;
  try {
    ws = new WebSocket(url, [PREVIEW_PROTOCOL, ticket]);
  } catch (err) {
    phase = { kind: "off", reconnectTimer: null };
    const message = err instanceof Error ? err.message : "Failed to create preview WebSocket";
    logPreview("preview.tunnel.config_error", { reason: message });
    settleReadyError(new AppError(500, message));
    return;
  }

  sessionIdentity = { machineId, accountId: session.accountId };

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
    onError: (port, reason) => logPreviewThrottled("preview.http.error", port, reason),
  });

  // Keep spliced WebSockets alive across transient control-tunnel reconnects so live
  // Vite/Next HMR sockets aren't interrupted by a brief control-socket blip.
  let activeWsSplicer = wsSplicer;
  if (!activeWsSplicer) {
    activeWsSplicer = new PreviewWsSplicer({
      sendJson: (frame) => sendJson(frame),
      isPortAllowed,
      dialBackBaseUrl: () => {
        const currentCfg = transport.getConfig();
        const mid = sessionIdentity?.machineId ?? machineId;
        return `${currentCfg.relayWsUrl}/api/preview/${encodeURIComponent(mid)}`;
      },
      onActivity,
      onDialFailed: (port, reason) => logPreviewThrottled("preview.ws.dial_failed", port, reason),
      onError: (port, reason) => logPreviewThrottled("preview.ws.error", port, reason),
    });
    wsSplicer = activeWsSplicer;
  }

  const connectTimer = setTimeout(() => {
    if (phase.kind === "registering" && phase.ws === ws) {
      logPreview("preview.tunnel.timeout");
      ws.terminate();
      settleReadyError(new AppError(504, "Preview relay connection timed out."));
    }
  }, CONNECT_TIMEOUT_MS);

  phase = {
    kind: "registering",
    machineId,
    accountId: session.accountId,
    ws,
    httpProxy: nextHttp,
    connectTimer,
  };

  ws.on("open", () => {
    if (!isPhaseSocket(ws)) return;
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
    if (!isPhaseSocket(ws)) return;
    if (isBinary) {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      nextHttp.receiveBinary(buf);
      return;
    }
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(data.toString());
    } catch {
      return;
    }
    const checked = previewRelayFrameSchema.safeParse(rawParsed);
    if (!checked.success) {
      logPreview("preview.tunnel.invalid_frame", { reason: "Malformed relay frame ignored" });
      if (
        rawParsed &&
        typeof rawParsed === "object" &&
        (rawParsed as { type?: unknown }).type === "http_open"
      ) {
        const rawStreamId = (rawParsed as { streamId?: unknown }).streamId;
        if (
          typeof rawStreamId === "number" &&
          Number.isInteger(rawStreamId) &&
          rawStreamId >= 0 &&
          rawStreamId <= 0xffff_ffff
        ) {
          sendJson(
            {
              type: "http_end",
              streamId: rawStreamId,
              error: "Preview request headers exceeded allowed limits.",
            },
            ws
          );
        }
      }
      return;
    }
    const parsed = checked.data;
    try {
      switch (parsed.type) {
        case "preview_registered":
          promoteToReady(ws);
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
          if (phase.kind === "ready" && phase.ws === ws && phase.pongTimer) {
            clearTimeout(phase.pongTimer);
            phase.pongTimer = null;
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
        case "error":
          logPreview("preview.tunnel.relay_error", { reason: parsed.message });
          return;
      }
    } catch (err) {
      logPreview("preview.tunnel.frame_error", {
        reason: err instanceof Error ? err.message : "Error handling relay frame",
      });
    }
  });

  ws.on("close", (code?: number, reasonBuf?: Buffer) => {
    if (!isPhaseSocket(ws)) return;
    exitPhase(phase, null);
    phase = { kind: "off", reconnectTimer: null };
    if (grants.size === 0 && wsSplicer === activeWsSplicer) {
      activeWsSplicer.dispose();
      wsSplicer = null;
      stopIdleSweep();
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
  });

  ws.on("error", () => {
    if (phase.kind === "registering" && phase.ws === ws) {
      ws.terminate();
    }
  });
}

function ensureTunnelReady(): Promise<string> {
  if (phase.kind === "ready" && phase.ws.readyState === WebSocket.OPEN) {
    return Promise.resolve(phase.machineId);
  }
  if (!readyWaiter) {
    let resolve!: (machineId: string) => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    readyWaiter = { promise, resolve, reject };
    // Defer start by one microtask so synchronous config errors never reject before caller awaits.
    queueMicrotask(() => void openTunnel());
  }
  return readyWaiter.promise;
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
  if (!transport.getRemotePreviewEnabled()) {
    throw new AppError(
      403,
      "Turn on Experimental → Remote localhost preview on this computer to share previews."
    );
  }
  const activeAccount = currentAccountId();
  if (activeAccount && activeAccount !== session.accountId) {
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
    activeHttpProxy()?.revokePort(port);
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

  let expectedWs: WebSocket | null = null;
  try {
    const machineId =
      phase.kind === "ready" && phase.ws.readyState === WebSocket.OPEN
        ? phase.machineId
        : await ensureTunnelReady();
    expectedWs = phase.kind === "ready" ? phase.ws : null;
    // Confirm the latest grant snapshot on PreviewDO before returning the URL so the
    // caller's very first HTTP/WS request can never race `preview_grants` on the wire.
    await syncGrantsAndWait();
    if (grants.get(port) !== grant || phase.kind !== "ready" || phase.ws !== expectedWs) {
      throw new AppError(409, "Preview changed before it finished opening.");
    }
    grant.confirmed = true;
    notifyPreviewsChanged();
    return { port, url: buildUrl(port, grant.key, machineId) };
  } catch (err) {
    logPreview("preview.grant_sync_failed", {
      port,
      reason: err instanceof Error ? err.message : String(err),
    });
    if (isNewGrant && grants.get(port) === grant && !grant.confirmed) {
      // Roll back unconfirmed brand-new grants cleanly on BOTH already-open and fresh tunnels.
      grants.delete(port);
      if (grants.size === 0) {
        teardownTunnel(false);
        stopIdleSweep();
      } else if (phase.kind === "ready" && phase.ws.readyState === WebSocket.OPEN) {
        sendJson({ type: "preview_grants", grants: currentGrantsList() }, phase.ws);
      }
      notifyPreviewsChanged();
    } else if (options?.rotate && grants.get(port) === grant) {
      // Rotation already persisted the new key locally; if confirmation failed (e.g. ACK timeout),
      // force-reconnect ONLY the socket whose confirmation failed so PreviewDO cannot keep serving
      // the old key without interrupting a newer replacement tunnel.
      if (
        phase.kind === "ready" &&
        phase.ws === expectedWs &&
        phase.ws.readyState === WebSocket.OPEN
      ) {
        phase.ws.terminate();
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
  activeHttpProxy()?.revokePort(port);
  wsSplicer?.revokePort(port);
  logPreview("preview.closed", { port });
  if (grants.size === 0) {
    teardownTunnel(false);
    stopIdleSweep();
  } else if (phase.kind === "ready") {
    sendJson({ type: "preview_grants", grants: currentGrantsList() }, phase.ws);
  }
  notifyPreviewsChanged();
  return { closed: true };
}

/** Currently active localhost preview grants on this computer. */
export function listLocalPreviews(): PreviewGrantInfo[] {
  if (!sessionIdentity) return [];
  const { machineId } = sessionIdentity;
  return [...grants.values()].map(({ port, key }) => ({
    port,
    url: buildUrl(port, key, machineId),
  }));
}

/** Tear down all active preview grants and close the preview tunnel (on shutdown or remote-access off). */
export function closeAllLocalPreviews(): void {
  teardownTunnel(true);
}

export interface PreviewDiagnostics {
  phase: PreviewTunnelPhaseKind;
  activePorts: number[];
  pendingAckCount: number;
  activeHttpStreams: number;
  activeWsSplices: number;
}

/** Secret-free live preview tunnel snapshot for localhost diagnostics (`/api/relay/diagnostics`). */
export function getPreviewDiagnostics(): PreviewDiagnostics {
  return {
    phase: phase.kind,
    activePorts: [...grants.keys()].sort((a, b) => a - b),
    pendingAckCount: pendingGrantAcks.size,
    activeHttpStreams: activeHttpProxy()?.activeStreamCount() ?? 0,
    activeWsSplices: wsSplicer?.activeSpliceCount() ?? 0,
  };
}

/** Test-only helper: inspect internal state machine for invariant & model-based tests. */
export function _inspectPreviewTunnelForTest(): {
  phase: PreviewTunnelPhaseKind;
  grantCount: number;
  pendingAckCount: number;
  hasWsSplicer: boolean;
  hasIdleSweep: boolean;
  hasReconnectTimer: boolean;
  machineId: string | null;
  accountId: string | null;
} {
  return {
    phase: phase.kind,
    grantCount: grants.size,
    pendingAckCount: pendingGrantAcks.size,
    hasWsSplicer: wsSplicer !== null,
    hasIdleSweep: idleSweepTimer !== null,
    hasReconnectTimer: phase.kind === "off" && phase.reconnectTimer !== null,
    machineId: sessionIdentity?.machineId ?? null,
    accountId: currentAccountId(),
  };
}

/** Test-only helper: simulate a transient tunnel socket drop without clearing grants (for reconnect testing). */
export function _dropPreviewTunnelForTest(): boolean {
  const ws = activeSocket();
  if (!ws) return false;
  ws.terminate();
  return true;
}

/** Test-only transport injection hook. */
export function _setPreviewTunnelTransportForTest(
  override: Partial<PreviewTransport> | null
): void {
  teardownTunnel(true);
  transport = override ? { ...defaultTransport, ...override } : defaultTransport;
}
