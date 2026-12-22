// backend/src/services/relay.service.ts
// Manages the outbound WebSocket tunnel to the cloud relay.
// Creates virtual WsConnections in ws.service for relay-forwarded clients.
// Registers the query-engine protocol handler for q:* frames.
//
// Remote access belongs to the Deus account the desktop is signed in to. The
// tunnel opens with a Deus Cloud host ticket for this computer's machine in
// that account; the relay admits only the same account's devices and names
// each one's account, and a pairing made here is bound to it.
//
// A hosted assistant arrives the same way, as a relay client, but with the
// account's access token instead of a device grant. This computer verifies
// the token itself (services/assistants); the relay and Deus Cloud only carry it.

import { WebSocket } from "ws";
import { match } from "ts-pattern";
import type { RelayState, RelayStatus } from "@shared/types/devices";
import { sessionRefreshLine } from "@shared/session-refresh";
import {
  RELAY_PING,
  RELAY_PONG,
  RELAY_PROTOCOL,
  type ServerFrame,
  type RelayFrame,
} from "@shared/types/relay";
import { fileHandles } from "./relay-file-handles";
import { RelayFileStreams } from "./relay-file-streams";
import { recordRelayEvent, type RelayLogEvent } from "./relay-log";
import { closeAllLocalPreviews } from "./preview";
import { getSetting } from "./settings.service";
import { getServerName } from "./server-name";
import {
  validateDeviceToken,
  authorizePairing,
  createDeviceToken,
  updateLastSeen,
} from "./remote-auth.service";
import { admitAssistant } from "./assistants";
import { SIGN_IN_UNCHECKED } from "./assistants/sentences";
import { assistantAddress, AssistantRefusedError, isAssistantToken } from "./assistants/token";
import {
  CloudRequestError,
  currentAccountSession,
  forgetRemovedMachine,
  getMachineId,
  isMachineRemoved,
  MachineRemovedError,
  obtainHostTicket,
} from "./remote-machine.service";
import { DEFAULT_RELAY_URL } from "../lib/network";
import {
  addConnection,
  FrameTooLarge,
  removeConnection,
  setProtocolHandlers,
  handleProtocolMessage,
  type AssistantAdmission,
  type WsSendable,
} from "./ws.service";
import {
  handleFrame as handleQueryFrame,
  invalidate,
  removeSubs as removeQuerySubs,
} from "./query-engine";

// ---- Tunnel State ----

let tunnelWs: WebSocket | null = null;
let fileStreams: RelayFileStreams | null = null;
let registered = false;
/** The account the current tunnel serves; a different signed-in account replaces it. */
let hostAccount: string | null = null;
let machineId: string | null = null;
let dial: AbortController | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
// First the registration deadline, then the time a registered tunnel must stay up to reset backoff.
let tunnelTimer: ReturnType<typeof setTimeout> | undefined;
// Fires if the relay stops sending heartbeats (legacy) or answering host keepalive pings.
let livenessTimer: ReturnType<typeof setTimeout> | undefined;
// Sends edge-answered `RELAY_PING` keepalives when the relay confirmed `hostPing: true`.
let hostPingInterval: ReturnType<typeof setInterval> | undefined;
let hostPingActive = false;
// Active wake probe deadline when verifying a tunnel after system resume.
let probeTimer: ReturnType<typeof setTimeout> | undefined;
let socketOpenedAt = 0;
let lastFrameAt = 0;
let activeSessionToken: string | null = null;
let lastRefreshRequestAt = 0;
let lastRefreshRequestToken: string | null = null;
let reconnectAttempt = 0;
let lastError: string | null = null;

// ---- Relay clients ----

const clientToConn = new Map<string, string>();
/** Relay clients whose assistant sign-in is being checked (the latest check each); gone once they disconnect. */
const admitting = new Map<string, symbol>();

const MAX_RECONNECT_DELAY = 30_000;
const BASE_RECONNECT_DELAY = 1_000;
/** A tunnel must stay registered this long before backoff starts over. */
const STABLE_TUNNEL_MS = 60_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
/** Legacy RelayDO sends a heartbeat ping every 30s; 2.5x silence detects a half-open or dead tunnel. */
const LIVENESS_TIMEOUT_MS = 75_000;
/** Cadence of edge-answered `RELAY_PING` keepalives when the relay supports `hostPing`. */
const HOST_PING_INTERVAL_MS = 25_000;
/** Deadline for an edge-answered `"pong"` after sending `RELAY_PING`. */
const HOST_PONG_TIMEOUT_MS = 10_000;
/** Wall-clock sleep silence window matching RelayDO's `HOST_PING_STALE_MS` (65s). */
const HOST_PING_STALE_MS = 65_000;
/** Deadline for a wake probe before tearing down the socket. */
const WAKE_PROBE_TIMEOUT_MS = 5_000;
/** Rate limit stdout session-refresh requests so a 401 loop never hammers desktop main. */
const SESSION_REFRESH_MIN_INTERVAL_MS = 30_000;
/** The relay's close reason when another tunnel for this machine replaced ours. */
const DISPLACED = "New tunnel connection";

// ---- Protocol Handler ----
// Registered once at module load. Routes q:* frames to the query engine.

setProtocolHandlers({
  onQueryFrame: handleQueryFrame,
  onDisconnect: removeQuerySubs,
});

// ---- Public API ----

type TunnelDisconnectReason =
  | "signed_out"
  | "disabled"
  | "account_changed"
  | "removed"
  | "disconnect";

/**
 * Bring the tunnel in line with Settings and the desktop's account: open it
 * when remote access is on and an account is signed in, replace it when the
 * account changes, and close it otherwise. Idempotent; call it on any change.
 * `restart` is the user turning remote access on, which re-adds a computer the
 * account removed.
 */
export function reconcileRelay({ restart = false }: { restart?: boolean } = {}): void {
  const enabled = getSetting("remote_access_enabled") === true;
  const session = enabled ? currentAccountSession() : null;
  if (session && restart) forgetRemovedMachine(session.accountId);
  if (!session || isMachineRemoved(session.accountId)) {
    closeAllLocalPreviews();
    if (hostAccount !== null || tunnelWs || dial || reconnectTimer) {
      const reason: TunnelDisconnectReason = !enabled
        ? "disabled"
        : !session
          ? "signed_out"
          : hostAccount !== null && hostAccount !== session.accountId
            ? "account_changed"
            : "removed";
      resetTunnel(reason);
    }
  } else if (hostAccount !== session.accountId || !(tunnelWs || dial || reconnectTimer)) {
    const accountChanged = hostAccount !== null && hostAccount !== session.accountId;
    if (accountChanged) closeAllLocalPreviews();
    resetTunnel(accountChanged ? "account_changed" : undefined);
    hostAccount = session.accountId;
    machineId = getMachineId(session.accountId);
    activeSessionToken = session.sessionToken;
    reconnectAttempt = 0;
    void openTunnel();
  } else if (!tunnelWs && !dial && reconnectTimer && session.sessionToken !== activeSessionToken) {
    // A refreshed session token arrived while waiting to retry (e.g. after 401): dial now.
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    activeSessionToken = session.sessionToken;
    reconnectAttempt = 0;
    lastError = null;
    void openTunnel();
  } else if (session.sessionToken !== activeSessionToken) {
    activeSessionToken = session.sessionToken;
  }
  invalidate(["relayStatus"]);
}

export function disconnectFromRelay(): void {
  closeAllLocalPreviews();
  resetTunnel("disconnect");
  invalidate(["relayStatus"]);
}

/**
 * Verify the active relay tunnel after system wake (`powerMonitor` "resume").
 * No-op when remote access is off, signed out, or removed. Reconnects right
 * away if waiting in backoff or stuck; otherwise sends an RFC 6455 WebSocket
 * ping (no custom JSON frame) and tears down the socket if no pong or relay
 * frame arrives within WAKE_PROBE_TIMEOUT_MS.
 */
export function probeRelayTunnel(): "noop" | "probing" | "reconnecting" {
  const enabled = getSetting("remote_access_enabled") === true;
  const session = enabled ? currentAccountSession() : null;
  if (!session || isMachineRemoved(session.accountId)) return "noop";

  if (hostAccount !== session.accountId || !(tunnelWs || dial || reconnectTimer)) {
    reconcileRelay();
    return "reconnecting";
  }

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconnectAttempt = 0;
    void openTunnel();
    invalidate(["relayStatus"]);
    return "reconnecting";
  }

  if (dial) return "probing";

  const socket = tunnelWs;
  if (!socket) return "noop";

  if (socket.readyState !== WebSocket.OPEN || !registered) {
    if (socket.readyState !== WebSocket.CONNECTING && socket.readyState !== WebSocket.OPEN) {
      abortCurrentTunnel(socket, "Connection to relay closed during sleep", {
        resetBackoff: true,
      });
      return "reconnecting";
    }
    if (Date.now() - socketOpenedAt >= HANDSHAKE_TIMEOUT_MS) {
      abortCurrentTunnel(socket, "Connection to relay timed out during sleep", {
        resetBackoff: true,
      });
      return "reconnecting";
    }
    return "probing";
  }

  const silenceLimit = hostPingActive ? HOST_PING_STALE_MS : LIVENESS_TIMEOUT_MS;
  if (lastFrameAt > 0 && Date.now() - lastFrameAt >= silenceLimit) {
    const silenceMs = Date.now() - lastFrameAt;
    console.warn("[Relay] Wall-clock silence exceeded liveness window across sleep — reconnecting");
    logRelay("wake.reconnect", { silenceMs, reason: "sleep_silence" });
    abortCurrentTunnel(socket, "Connection to relay timed out during sleep", {
      resetBackoff: true,
    });
    return "reconnecting";
  }

  // Deduplicate rapid resume notifications while a probe is already in flight.
  if (probeTimer) return "probing";

  logRelay("wake.probe", {
    mode: hostPingActive ? "host-ping" : "relay-ping",
    ...(lastFrameAt > 0 ? { silenceMs: Date.now() - lastFrameAt } : {}),
  });
  probeTimer = setTimeout(() => {
    if (tunnelWs !== socket) return;
    probeTimer = undefined;
    console.warn("[Relay] Wake probe timed out — tearing down half-open tunnel");
    abortCurrentTunnel(socket, "Connection to relay timed out after wake", {
      resetBackoff: true,
    });
  }, WAKE_PROBE_TIMEOUT_MS);

  try {
    if (hostPingActive) {
      // Refreshes Cloudflare's edge auto-response timestamp in the same RTT without waking the DO.
      socket.send(RELAY_PING);
    } else if (typeof socket.ping === "function") {
      socket.ping();
    }
  } catch {
    clearTimeout(probeTimer);
    probeTimer = undefined;
    abortCurrentTunnel(socket, "Connection to relay failed after wake", {
      resetBackoff: true,
    });
    return "reconnecting";
  }
  return "probing";
}

function clearTunnelTimers(): void {
  clearTimeout(tunnelTimer);
  tunnelTimer = undefined;
  clearTimeout(livenessTimer);
  livenessTimer = undefined;
  clearInterval(hostPingInterval);
  hostPingInterval = undefined;
  hostPingActive = false;
  clearTimeout(probeTimer);
  probeTimer = undefined;
}

function armLivenessWatchdog(socket: WebSocket): void {
  clearTimeout(livenessTimer);
  livenessTimer = setTimeout(() => {
    if (tunnelWs !== socket) return;
    console.warn("[Relay] Tunnel liveness timeout — tearing down silent socket");
    abortCurrentTunnel(socket, "Connection to relay timed out");
  }, LIVENESS_TIMEOUT_MS);
}

function startHostKeepalive(socket: WebSocket): void {
  clearInterval(hostPingInterval);
  clearTimeout(livenessTimer);
  livenessTimer = undefined;
  hostPingActive = true;
  hostPingInterval = setInterval(() => {
    if (tunnelWs !== socket || socket.readyState !== WebSocket.OPEN) {
      clearInterval(hostPingInterval);
      hostPingInterval = undefined;
      return;
    }
    try {
      socket.send(RELAY_PING);
    } catch {
      abortCurrentTunnel(socket, "Connection to relay timed out");
      return;
    }
    if (!livenessTimer) {
      livenessTimer = setTimeout(() => {
        if (tunnelWs !== socket) return;
        console.warn("[Relay] Host keepalive ping timed out — tearing down silent socket");
        abortCurrentTunnel(socket, "Connection to relay timed out");
      }, HOST_PONG_TIMEOUT_MS);
    }
  }, HOST_PING_INTERVAL_MS);
}

function abortCurrentTunnel(
  socket: WebSocket,
  errorMessage: string,
  { resetBackoff = false }: { resetBackoff?: boolean } = {}
): void {
  if (tunnelWs !== socket) return;
  const silenceMs = lastFrameAt > 0 ? Date.now() - lastFrameAt : undefined;
  lastError = errorMessage;
  fileStreams?.disconnect();
  fileStreams = null;
  tunnelWs = null;
  lastFrameAt = 0;
  clearTunnelTimers();
  registered = false;
  dropClients();
  logRelay("tunnel.abort", { reason: errorMessage, silenceMs });
  if (resetBackoff) reconnectAttempt = 0;
  try {
    socket.terminate();
  } catch {
    // Best-effort abort of an already broken socket.
  }
  scheduleReconnect();
}

function requestSessionRefresh(rejectedToken: string): void {
  const now = Date.now();
  if (
    rejectedToken === lastRefreshRequestToken &&
    now >= lastRefreshRequestAt &&
    now - lastRefreshRequestAt < SESSION_REFRESH_MIN_INTERVAL_MS
  ) {
    return;
  }
  lastRefreshRequestToken = rejectedToken;
  lastRefreshRequestAt = now;
  logRelay("session.refresh_requested");
  process.stdout.write(`${sessionRefreshLine()}\n`);
}

function resetTunnel(reason?: TunnelDisconnectReason): void {
  const hadTunnel =
    hostAccount !== null || tunnelWs !== null || dial !== null || reconnectTimer !== null;
  if (reason && hadTunnel) {
    const silenceMs = lastFrameAt > 0 ? Date.now() - lastFrameAt : undefined;
    const outgoingState: RelayState =
      registered && tunnelWs?.readyState === WebSocket.OPEN ? "connected" : "connecting";
    console.log(`[Relay] Tunnel disconnected (${reason})`);
    logRelay("tunnel.disconnected", { state: outgoingState, reason, silenceMs });
  }
  fileHandles.clear();
  fileStreams?.disconnect();
  fileStreams = null;
  hostAccount = null;
  machineId = null;
  activeSessionToken = null;
  socketOpenedAt = 0;
  lastFrameAt = 0;
  lastRefreshRequestAt = 0;
  lastRefreshRequestToken = null;
  lastError = null;
  dial?.abort();
  dial = null;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  clearTunnelTimers();
  const socket = tunnelWs;
  tunnelWs = null;
  registered = false;
  socket?.close(1000, "Disconnecting");
  dropClients();
}

/** This computer's address for assistants: it reaches the computer only through the tunnel it hosts. */
function assistantUrlOf(enabled: boolean): string | null {
  const session = enabled && hostAccount && machineId ? currentAccountSession() : null;
  return session?.accountId === hostAccount && machineId
    ? assistantAddress(session.cloudUrl, machineId)
    : null;
}

function currentRelayState(): { enabled: boolean; connected: boolean; state: RelayState } {
  const enabled = getSetting("remote_access_enabled") === true;
  const connected = registered && tunnelWs?.readyState === WebSocket.OPEN;
  const session = enabled && !hostAccount ? currentAccountSession() : null;
  const removed = session !== null && isMachineRemoved(session.accountId);
  const state: RelayState = !enabled
    ? "off"
    : removed
      ? "removed"
      : !hostAccount
        ? "signed_out"
        : connected
          ? "connected"
          : "connecting";
  return { enabled, connected, state };
}

/** What Settings shows about the tunnel (`relayStatus`, and `GET /api/relay/status`). */
export function getRelayStatus(): RelayStatus {
  const { enabled, connected, state } = currentRelayState();
  return {
    state,
    connected,
    clients: clientToConn.size,
    serverId: machineId,
    // Shown beside the pairing code so a code is typed into this computer only.
    serverName: getServerName(),
    accountId: hostAccount,
    relayUrl: DEFAULT_RELAY_URL,
    error:
      state === "connecting"
        ? lastError
        : state === "removed"
          ? new MachineRemovedError().message
          : null,
    // For a viewer on another device ("Keep this Mac awake").
    platform: process.platform,
    assistantUrl: assistantUrlOf(enabled),
  };
}

// ---- Tunnel Lifecycle ----

async function openTunnel(): Promise<void> {
  const account = hostAccount;
  const session = currentAccountSession();
  if (!account || session?.accountId !== account) return;
  activeSessionToken = session.sessionToken;

  const controller = new AbortController();
  dial = controller;
  let hostTicket: { machineId: string; ticket: string };
  try {
    hostTicket = await obtainHostTicket(session, getServerName(), controller.signal);
  } catch (err) {
    if (controller.signal.aborted) return;
    dial = null;
    if (err instanceof MachineRemovedError) {
      // Removing a computer is a decision, not an outage: stay off, don't re-register.
      console.log("[Relay] This computer was removed from the account; remote access is off");
      logRelay("machine.removed");
      closeAllLocalPreviews();
      resetTunnel("removed");
      invalidate(["relayStatus"]);
      return;
    }
    if (err instanceof CloudRequestError && err.status === 401) {
      // A newer token may have arrived while this dial was in flight; redial at once without
      // aborting an in-flight registration (which could otherwise create a duplicate machine).
      const latest = currentAccountSession();
      if (latest && latest.accountId === account && latest.sessionToken !== session.sessionToken) {
        reconnectAttempt = 0;
        lastError = null;
        void openTunnel();
        return;
      }
      // The desktop main process owns safeStorage and the WorkOS refresh token;
      // ask it to renew and push fresh credentials while we keep retrying.
      requestSessionRefresh(session.sessionToken);
    }
    lastError = err instanceof Error ? err.message : String(err);
    console.error(`[Relay] Could not obtain a host ticket: ${lastError}`);
    logRelay("dial.error", { error: lastError });
    scheduleReconnect();
    return;
  }
  if (controller.signal.aborted || hostAccount !== account) return;
  dial = null;
  machineId = hostTicket.machineId;
  invalidate(["relayStatus"]);

  const url = `${DEFAULT_RELAY_URL}/api/servers/${machineId}/tunnel`;
  console.log(`[Relay] Connecting to ${url}...`);
  let socket: WebSocket;
  try {
    // Browsers can only send a credential as a subprotocol; the host does the same.
    socket = new WebSocket(url, [RELAY_PROTOCOL, hostTicket.ticket], {
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });
  } catch (err) {
    console.error("[Relay] Failed to create WebSocket:", err);
    scheduleReconnect();
    return;
  }
  tunnelWs = socket;
  socketOpenedAt = Date.now();
  lastFrameAt = 0;
  fileStreams = new RelayFileStreams(
    (frame) => sendToRelay(frame, socket),
    (chunk) =>
      new Promise<void>((resolve, reject) => {
        socket.send(chunk, { binary: true }, (error) => (error ? reject(error) : resolve()));
      })
  );
  // A replaced or abandoned socket's late events must not touch its successor.
  const current = () => tunnelWs === socket;

  // Bun ignores ws's `handshakeTimeout` option, so enforce our own connect deadline.
  tunnelTimer = setTimeout(() => {
    if (!current()) return;
    abortCurrentTunnel(socket, "Connection to relay timed out");
  }, HANDSHAKE_TIMEOUT_MS);

  socket.on("open", () => {
    if (!current()) return;
    console.log("[Relay] Tunnel connected, registering...");
    lastError = null;
    logRelay("tunnel.open");
    invalidate(["relayStatus"]);
    clearTimeout(tunnelTimer);
    tunnelTimer = setTimeout(() => {
      if (!current()) return;
      abortCurrentTunnel(socket, "The relay did not confirm registration");
    }, HANDSHAKE_TIMEOUT_MS);
    sendToRelay({
      type: "register",
      serverName: getServerName(),
      routeKey: fileHandles.routeKey,
      hostPing: true,
    });
  });

  socket.on("message", (raw: Buffer | string) => {
    if (!current()) return;
    lastFrameAt = Date.now();
    const text = typeof raw === "string" ? raw : raw.toString();
    if (hostPingActive) {
      if (text === RELAY_PONG) {
        if (probeTimer) {
          clearTimeout(probeTimer);
          probeTimer = undefined;
        }
        if (livenessTimer) {
          clearTimeout(livenessTimer);
          livenessTimer = undefined;
        }
        return;
      }
    } else {
      if (probeTimer) {
        clearTimeout(probeTimer);
        probeTimer = undefined;
      }
      if (registered) armLivenessWatchdog(socket);
    }
    let frame: RelayFrame;
    try {
      frame = JSON.parse(text) as RelayFrame;
    } catch {
      // Ignore malformed frames
      return;
    }
    try {
      handleRelayFrame(frame, socket);
    } catch (err) {
      console.error("[Relay] Error handling relay frame:", err);
    }
  });

  socket.on("pong", () => {
    if (!current()) return;
    lastFrameAt = Date.now();
    if (probeTimer) {
      clearTimeout(probeTimer);
      probeTimer = undefined;
      if (registered && !hostPingActive) armLivenessWatchdog(socket);
    }
  });

  socket.on("close", (code, reason) => {
    if (!current()) return;
    const reasonText = String(reason);
    const silenceMs = lastFrameAt > 0 ? Date.now() - lastFrameAt : undefined;
    console.log(`[Relay] Tunnel closed: ${code} ${reason}`);
    fileStreams?.disconnect();
    fileStreams = null;
    tunnelWs = null;
    lastFrameAt = 0;
    clearTunnelTimers();
    registered = false;
    dropClients();
    if (reasonText === DISPLACED) {
      lastError = "Another Deus app on this computer is hosting remote access";
      reconnectAttempt = Math.max(reconnectAttempt, 5);
    }
    logRelay("tunnel.close", { code, reason: reasonText || undefined, silenceMs });
    scheduleReconnect();
  });

  socket.on("error", (err) => {
    if (!current()) return;
    const status = err.message.match(/Unexpected server response:\s*(\d{3})/)?.[1];
    if (status) {
      lastError = `The relay refused this computer (${status})`;
    } else if (/Expected 101 status code/i.test(err.message)) {
      lastError = "The relay refused this computer";
    }
    console.error("[Relay] Tunnel error:", err.message);
    logRelay("tunnel.error", { error: err.message });
  });
}

function dropClients(): void {
  const connections = [...clientToConn.values()];
  clientToConn.clear();
  for (const id of connections) removeConnection(id);
  admitting.clear();
}

/** Admit a relay client: a virtual connection whose data goes back through the tunnel. */
function attachClient(
  clientId: string,
  deviceId: string | null,
  admission: AssistantAdmission | null = null,
  issuedDeviceToken?: string
): void {
  // Clean up existing connection (idempotent on tunnel reconnect)
  const existingConnId = clientToConn.get(clientId);
  if (existingConnId) {
    removeConnection(existingConnId);
  }

  // Virtual WsSendable routes data back through the relay tunnel
  const virtualWs: WsSendable = {
    send(data: string | ArrayBuffer) {
      const payload =
        typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer);
      sendToRelay({ type: "data", clientId, payload });
    },
    close(_code, reason) {
      sendToRelay({ type: "auth_response", clientId, allowed: false, reason });
    },
    onRemove() {
      if (clientToConn.delete(clientId)) invalidate(["relayStatus"]);
    },
  };
  clientToConn.set(clientId, addConnection(virtualWs, deviceId, true, admission));
  sendToRelay({
    type: "auth_response",
    clientId,
    allowed: true,
    ...(issuedDeviceToken ? { deviceToken: issuedDeviceToken } : {}),
  });
  invalidate(["relayStatus"]);
  logRelay("client.admitted", { reason: admission ? "assistant" : "device" });
}

/**
 * A relay client that offered an access token: an assistant. Verified here,
 * asynchronously; the tunnel, its account or the client may change meanwhile,
 * and then nothing is admitted.
 */
async function admitAssistantClient(
  f: Extract<RelayFrame, { type: "client_connected" }>
): Promise<void> {
  const refuse = (reason: string) =>
    sendToRelay({ type: "auth_response", clientId: f.clientId, allowed: false, reason });
  const socket = tunnelWs;
  const account = hostAccount;
  const machine = machineId;
  const session = currentAccountSession();
  if (
    !socket ||
    !account ||
    !machine ||
    f.accountId !== account ||
    session?.accountId !== account
  ) {
    refuse("This computer is signed in to another Deus account");
    return;
  }
  const check = Symbol(f.clientId);
  admitting.set(f.clientId, check);
  const current = () => admitting.get(f.clientId) === check && tunnelWs === socket;
  try {
    const admission = await admitAssistant(f.deviceToken, {
      accountId: account,
      machineId: machine,
      cloudUrl: session.cloudUrl,
    });
    if (!current() || hostAccount !== account) return;
    attachClient(f.clientId, null, admission);
    const { assistant } = admission;
    console.log(
      `[Relay] Client ${f.clientId} admitted as assistant ${assistant.clientId} (${assistant.access})`
    );
  } catch (error) {
    if (!current()) return;
    if (!(error instanceof AssistantRefusedError)) {
      console.error("[Relay] Assistant admission failed:", error);
    }
    refuse(error instanceof AssistantRefusedError ? error.message : SIGN_IN_UNCHECKED);
    console.log(`[Relay] Client ${f.clientId} assistant sign-in refused`);
  } finally {
    if (admitting.get(f.clientId) === check) admitting.delete(f.clientId);
  }
}

function handleRelayFrame(frame: RelayFrame, socket: WebSocket): void {
  match(frame)
    .with({ type: "file_open" }, { type: "file_credit" }, { type: "file_cancel" }, (f) =>
      fileStreams?.receive(f)
    )
    .with({ type: "registered" }, (f) => {
      if (registered) return;
      registered = true;
      clearTimeout(tunnelTimer);
      tunnelTimer = setTimeout(() => {
        reconnectAttempt = 0;
      }, STABLE_TUNNEL_MS);
      if (f.hostPing === true) startHostKeepalive(socket);
      else armLivenessWatchdog(socket);
      invalidate(["relayStatus"]);
      logRelay("tunnel.registered", { mode: f.hostPing === true ? "host-ping" : "relay-ping" });
      console.log(
        `[Relay] Registered with relay successfully (${f.hostPing === true ? "host-ping" : "relay-ping"})`
      );
    })
    .with({ type: "client_connected" }, (f) => {
      if (f.deviceToken && isAssistantToken(f.deviceToken)) {
        void admitAssistantClient(f);
        return;
      }
      // Same-account auto-grant applies ONLY on the relay path (where the relay
      // verified the Deus Cloud ticket for this account + machine) and only when
      // the user has not required a pairing code for new browsers.
      if (!f.deviceToken && f.mode === "account") {
        if (!machineId || f.accountId !== hostAccount) {
          sendToRelay({
            type: "auth_response",
            clientId: f.clientId,
            allowed: false,
            reason: "This computer is signed in to another Deus account",
          });
          console.log(`[Relay] Client ${f.clientId} account auth rejected (account mismatch)`);
          return;
        }
        if (getSetting("remote_require_approval") === true) {
          sendToRelay({
            type: "auth_response",
            clientId: f.clientId,
            allowed: false,
            reason: "approval_required",
          });
          console.log(`[Relay] Client ${f.clientId} requires pairing code approval`);
          return;
        }
        const name = f.deviceName?.trim().slice(0, 120) || "Web browser";
        const { token, device } = createDeviceToken(name, null, "account-auto", {
          accountId: f.accountId,
          machineId,
        });
        attachClient(f.clientId, device.id, null, token);
        console.log(`[Relay] Client ${f.clientId} auto-authenticated as "${device.name}"`);
        return;
      }
      const device = f.deviceToken ? validateDeviceToken(f.deviceToken) : null;
      // A pairing works only for the account and machine it was made for, on this
      // account's tunnel: removing the computer from the account retires its grants.
      if (
        device &&
        machineId &&
        device.account_id === f.accountId &&
        device.machine_id === machineId &&
        f.accountId === hostAccount
      ) {
        attachClient(f.clientId, device.id);
        updateLastSeen(device.token_hash);
        console.log(`[Relay] Client ${f.clientId} authenticated as device ${device.name}`);
      } else {
        sendToRelay({
          type: "auth_response",
          clientId: f.clientId,
          allowed: false,
          reason: "Invalid device token",
        });
        logRelay("client.rejected", { reason: "Invalid device token" });
        console.log(`[Relay] Client ${f.clientId} auth rejected`);
      }
    })
    .with({ type: "client_disconnected" }, (f) => {
      admitting.delete(f.clientId);
      const connId = clientToConn.get(f.clientId);
      if (connId) {
        removeConnection(connId);
        logRelay("client.disconnected");
        console.log(`[Relay] Client ${f.clientId} disconnected`);
      }
    })
    .with({ type: "data" }, (f) => {
      const connId = clientToConn.get(f.clientId);
      if (!connId) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(f.payload) as Record<string, unknown>;
      } catch {
        // Ignore malformed inner messages
        return;
      }
      // Unified protocol handler — same as local WS clients
      handleProtocolMessage(connId, msg);
    })
    .with({ type: "pair_request" }, (f) => {
      handlePairRequest(f.pairId, f.code, f.deviceName, f.accountId);
    })
    .with({ type: "ping" }, () => {
      sendToRelay({ type: "pong" });
    })
    .with({ type: "error" }, (f) => {
      console.error(`[Relay] Error from relay: ${f.message}`);
    })
    .exhaustive();
}

// ---- Pairing ----

function handlePairRequest(
  pairId: string,
  code: string,
  deviceName: string,
  accountId: string
): void {
  if (accountId !== hostAccount || !machineId) {
    sendToRelay({
      type: "pair_response",
      pairId,
      success: false,
      reason: "This computer is signed in to another Deus account",
    });
    return;
  }
  // The relay supplies no trustworthy client IP; redialing must not reset this budget.
  const error = authorizePairing(code, "relay");
  if (error) {
    sendToRelay({
      type: "pair_response",
      pairId,
      success: false,
      reason:
        error === "rate_limited"
          ? "Too many failed attempts. Try again later."
          : "Invalid or expired pairing code",
    });
    console.log(`[Relay] Pair request ${pairId} rejected: ${error}`);
    return;
  }

  const { token } = createDeviceToken(deviceName || "Web Portal", null, "relay-paired", {
    accountId,
    machineId,
  });
  sendToRelay({ type: "pair_response", pairId, success: true, deviceToken: token });
  console.log(`[Relay] Pair request ${pairId} succeeded, device "${deviceName}" paired`);
}

// ---- Helpers ----

// https://developers.cloudflare.com/durable-objects/platform/limits/ — the Mac-to-relay
// envelope limit is 33,554,432 bytes in our measurements. Leave 4 KiB of headroom.
const MAX_RELAY_FRAME_BYTES = 32 * 1024 * 1024 - 4096;
// Log frames over 1 MiB so we can observe whether real traffic approaches slow-uplink ping windows.
const LARGE_RELAY_FRAME_BYTES = 1024 * 1024;

function sendToRelay(frame: ServerFrame, socket = tunnelWs): void {
  if (socket?.readyState !== WebSocket.OPEN) return;
  const encoded = Buffer.from(JSON.stringify(frame));
  if (encoded.length > MAX_RELAY_FRAME_BYTES) {
    logRelay("frame.dropped", { bytes: encoded.length, frameType: frame.type });
    console.warn(`[Relay] Dropped ${frame.type} (${encoded.length} bytes)`);
    if (frame.type === "data") throw new FrameTooLarge(encoded.length);
    return;
  }
  if (encoded.length > LARGE_RELAY_FRAME_BYTES) {
    logRelay("frame.large", { bytes: encoded.length, frameType: frame.type });
    console.warn(`[Relay] Large ${frame.type} frame (${encoded.length} bytes)`);
  }
  try {
    socket.send(encoded, { binary: false });
  } catch {
    // Will be handled by close/error handlers
  }
}

function logRelay(
  event: string,
  extra: Omit<RelayLogEvent, "ts" | "event" | "state" | "machineId" | "clients"> & {
    state?: RelayState;
  } = {}
): void {
  const { state = currentRelayState().state, ...rest } = extra;
  recordRelayEvent({
    event,
    state,
    machineId,
    clients: clientToConn.size,
    ...rest,
  });
}

function scheduleReconnect(): void {
  invalidate(["relayStatus"]);
  if (reconnectTimer || !hostAccount) return;
  const baseDelay = Math.min(BASE_RECONNECT_DELAY * 2 ** reconnectAttempt, MAX_RECONNECT_DELAY);
  // Spread reconnects (±20%, capped at MAX_RECONNECT_DELAY) so a relay deploy does not hit Deus Cloud in one burst.
  const delay = Math.min(MAX_RECONNECT_DELAY, Math.round(baseDelay * (0.8 + Math.random() * 0.4)));
  reconnectAttempt++;
  console.log(`[Relay] Reconnecting in ${delay}ms (attempt ${reconnectAttempt})...`);
  logRelay("reconnect.scheduled", { attempt: reconnectAttempt, delayMs: delay });
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void openTunnel();
  }, delay);
}
