// backend/src/services/ws.service.ts
// WebSocket connection manager for remote access.
// Manages connected clients, heartbeat pings, message routing, and protocol dispatch.

import { match } from "ts-pattern";
import type { QServerFrame } from "@shared/types/query-protocol";
import type { Caller } from "../api/registry";

/** Minimal interface for sending/closing WebSocket-like connections.
 *  WSContext already satisfies this — used to also accept virtual relay connections. */
export interface WsSendable {
  /** A transport may throw FrameTooLarge before sending any bytes. */
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  /** Release a relay route even when its silent connection is forgotten without a close. */
  onRemove?(): void;
}

export interface WsConnection {
  id: string;
  ws: WsSendable;
  readonly caller: Caller;
  readonly signal: AbortSignal;
  /** When the client was last heard from: a pong, or any frame it sent. */
  lastPong: number;
  /** An assistant's connection is closed by this timer, whatever its traffic. */
  endTimer?: ReturnType<typeof setTimeout>;
}

// ---- State ----

type ManagedConnection = WsConnection & { controller: AbortController };
const connections = new Map<string, ManagedConnection>();
let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
let deviceListener: (() => void) | null = null;

const HEARTBEAT_INTERVAL_MS = 30_000;
const HEARTBEAT_TIMEOUT_MS = 10_000;
/** A relayed viewer probes every 30s (its runtime client's ping). Two missed
 *  probes and it is gone, whether or not the relay noticed. */
const VIRTUAL_SILENCE_MS = 2 * HEARTBEAT_INTERVAL_MS + HEARTBEAT_TIMEOUT_MS;
/** The longest an assistant's connection lives, whatever its traffic. It
 *  carries one request and does not probe: Deus Cloud opens one per request,
 *  holds a call at most about 150s and closes it when it has the answer; this
 *  bounds one it never closed. It ends sooner when its sign-in does. */
const ASSISTANT_CONNECTION_MS = 200_000;

function notifyListener(tell: () => void): void {
  try {
    tell();
  } catch (error) {
    console.error("[WS] A connection listener failed:", error);
  }
}

// ---- Public API ----

/** Register a new WebSocket connection. Returns the connection ID. */
export function addConnection(ws: WsSendable, caller: Caller): string {
  const id = crypto.randomUUID();
  const now = Date.now();
  if (caller.kind === "assistant") {
    caller = { ...caller, endsAt: Math.min(caller.endsAt, now + ASSISTANT_CONNECTION_MS) };
  }
  const controller = new AbortController();
  const conn: ManagedConnection = {
    id,
    ws,
    caller,
    controller,
    signal: controller.signal,
    lastPong: now,
  };
  connections.set(id, conn);
  if (caller.kind === "assistant") {
    // Neither a ping nor a request extends it.
    const end = caller.endsAt;
    conn.endTimer = setTimeout(
      () =>
        closeConnection(
          conn,
          4001,
          end - now < ASSISTANT_CONNECTION_MS
            ? "Assistant sign-in expired"
            : "Assistant connection ended"
        ),
      Math.max(0, end - now)
    );
    conn.endTimer.unref?.();
  }

  startHeartbeat();
  if ("deviceId" in caller) notifyListener(() => deviceListener?.());
  return id;
}

/** Remove a connection by ID. */
export function removeConnection(id: string): void {
  const conn = connections.get(id);
  if (!conn) return;
  connections.delete(id);
  conn.controller.abort();
  if (conn.endTimer) clearTimeout(conn.endTimer);
  if (connections.size === 0) stopHeartbeat();
  notifyListener(() => onDisconnect?.(id));
  conn.ws.onRemove?.();
  if ("deviceId" in conn.caller) notifyListener(() => deviceListener?.());
}

/** Paired devices with a live connection (relay or local network). The desktop's own window has none. */
export function connectedDeviceIds(): Set<string> {
  const ids = new Set<string>();
  for (const { caller } of connections.values()) if ("deviceId" in caller) ids.add(caller.deviceId);
  return ids;
}

/** Called whenever a paired device connects or disconnects. */
export function onDeviceConnectionsChange(listener: (() => void) | null): void {
  deviceListener = listener;
}

function closeConnection(conn: WsConnection, code: number, reason: string): void {
  // Stop dispatch and subscriptions before the transport's close event arrives.
  removeConnection(conn.id);
  try {
    conn.ws.close(code, reason);
  } catch {
    // The connection is already removed even if its transport has gone away.
  }
}

/** Revoke every live connection belonging to a paired device. */
export function closeDeviceConnections(deviceId: string): void {
  for (const conn of connections.values()) {
    if ("deviceId" in conn.caller && conn.caller.deviceId === deviceId)
      closeConnection(conn, 4001, "Device access revoked");
  }
}

/** An assistant's access changed or it was removed: its connections end now, not at their next request. */
export function closeAssistantConnections(clientId: string): void {
  for (const conn of connections.values()) {
    if (conn.caller.kind === "assistant" && conn.caller.clientId === clientId)
      closeConnection(conn, 4001, "Assistant access changed");
  }
}

/**
 * Remote access was turned off: disconnect the devices on the local network
 * (relayed ones go with the tunnel). Not a revocation: each keeps its approval
 * and reconnects once remote access is back on.
 */
export function disconnectDirectDevices(): void {
  for (const conn of connections.values()) {
    if (conn.caller.kind === "local-device")
      closeConnection(conn, 1001, "Remote access turned off");
  }
}

/** Get a connection by ID. */
export function getConnection(id: string): WsConnection | undefined {
  return connections.get(id);
}

/** A transport refused the encoded message before sending any bytes. */
export class FrameTooLarge extends Error {
  constructor(bytes: number) {
    super(`Frame is too large (${bytes} bytes)`);
  }
}

type ConnectionFrame =
  | QServerFrame
  | { type: "connected"; connectionId: string }
  | { type: "ping" }
  | { type: "pong"; id?: string };

/**
 * Sends one frame and reports a gone connection or a refusal by its transport.
 * The caller decides what to tell its peer when a frame is refused.
 */
export function sendFrame(
  connectionId: string,
  frame: ConnectionFrame
): "sent" | "too-large" | "unavailable" {
  const connection = connections.get(connectionId);
  if (!connection) return "unavailable";
  try {
    connection.ws.send(JSON.stringify(frame));
    return "sent";
  } catch (error) {
    return error instanceof FrameTooLarge ? "too-large" : "unavailable";
  }
}

/** Close all connections and stop heartbeat (for shutdown). */
export function closeAll(): void {
  stopHeartbeat();
  for (const conn of connections.values()) {
    closeConnection(conn, 1001, "Server shutting down");
  }
}

// ---- Heartbeat ----

function startHeartbeat(): void {
  if (heartbeatInterval) return;
  heartbeatInterval = setInterval(checkHeartbeats, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat(): void {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
}

function checkHeartbeats(): void {
  const now = Date.now();
  for (const [id, conn] of connections) {
    // An assistant's connection ends by its own timer.
    if (conn.caller.kind === "assistant") continue;
    // The relay tunnel carries a virtual connection's pings: the viewer probes
    // and this end answers (handleProtocolMessage). One whose probes stopped
    // (a half-open phone the relay never saw leave, a suspended tab) is
    // forgotten here, not closed: the relay's only way to close one viewer is
    // a denial, which revokes its grant. A viewer that comes back finds its
    // probes unanswered and reconnects with the same grant.
    if (conn.caller.kind === "relay-device") {
      if (now - conn.lastPong > VIRTUAL_SILENCE_MS) {
        console.log(`[WS] Forgetting silent relay connection: ${id}`);
        removeConnection(id);
      }
      continue;
    }

    if (now - conn.lastPong > HEARTBEAT_INTERVAL_MS + HEARTBEAT_TIMEOUT_MS) {
      // Client hasn't responded to pings — close
      console.log(`[WS] Closing stale connection: ${id}`);
      closeConnection(conn, 1001, "Heartbeat timeout");
      continue;
    }

    if (sendFrame(id, { type: "ping" }) === "unavailable") {
      closeConnection(conn, 1001, "Connection lost");
    }
  }

  if (connections.size === 0) stopHeartbeat();
}

// ---- Protocol Dispatch ----

let onQueryFrame: ((connectionId: string, msg: Record<string, unknown>) => void) | undefined;
let onDisconnect: ((connectionId: string) => void) | undefined;

/** Wire both transports to the query engine when the app starts. */
export function setProtocolHandlers(
  handleFrame: NonNullable<typeof onQueryFrame>,
  removeSubs: NonNullable<typeof onDisconnect>
): void {
  onQueryFrame = handleFrame;
  onDisconnect = removeSubs;
}

/**
 * Handle an incoming WS protocol message for an authenticated connection.
 * Shared by local WS (app.ts) and virtual relay connections (relay.service.ts).
 *
 * Core: ping / pong
 * Query protocol: q:* frames routed to query engine
 */
export function handleProtocolMessage(connectionId: string, msg: Record<string, unknown>): void {
  const connection = connections.get(connectionId);
  if (!connection) return;
  connection.lastPong = Date.now();
  match(msg.type as string)
    .with("ping", () => {
      // Echo a client probe through the same authenticated path, including relay
      // virtual connections, so the client can detect a silent one-way failure.
      const id = typeof msg.id === "string" ? msg.id : undefined;
      if (sendFrame(connectionId, { type: "pong", id }) === "unavailable") {
        closeConnection(connection, 1001, "Connection lost");
      }
    })
    .otherwise(() => {
      // Route q:* frames to query engine handler
      if (typeof msg.type === "string" && msg.type.startsWith("q:")) {
        onQueryFrame?.(connectionId, msg);
      }
    });
}
