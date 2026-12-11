// Cloudflare Durable Object for relay WebSocket multiplexing.
// One DO per registered computer. Holds its tunnel + all client connections.
// Uses the WebSocket Hibernation API for efficient connection handling.
// Durable state in ctx.storage and socket attachments survives hibernation.
// HTTP file streams live in memory only while their responses are open.
//
// The Worker (index.ts) verifies each socket's Deus Cloud ticket and passes
// its claims in ADMISSION_HEADER. This object pins the machine to the account
// of the first host ticket, admits only that account's clients, consumes each
// ticket once, and tells the host which account every client belongs to.
//
// Storage keys:
//   owner                        — account the machine belongs to (pinned by its first host)
//   ticket:<jti>                 — when to forget a consumed ticket (replay protection)
//   tunnelRegistered             — boolean, true after successful register handshake
//   serverDisconnectedAt         — timestamp when server disconnected (persists until reconnect)
//   serverName                   — server name for display to clients
//   pending:<clientId>           — auth deadline timestamp for pending clients
//   pending:pair:<pairId>       — deadline timestamp for one-shot pairing requests

import { DurableObject } from "cloudflare:workers";
import {
  RELAY_PING,
  RELAY_PONG,
  RELAY_PROTOCOL,
  type PairerFrame,
  type RelayClientFrame,
  type RelayFrame,
  type RelayPairerFrame,
  type ServerFrame,
} from "../../../shared/types/relay";
import { fileNotFound, FileStreams } from "./file-streams";
import {
  clientAuthFrameSchema,
  FILE_SEGMENT,
  pairerFrameSchema,
  serverFrameSchema,
} from "./schemas";
import { admissionSchema, type Admission, type RelayRole } from "./tickets";
import type { Bindings } from "./types";

/** Set by the Worker after ticket verification; never trusted from a peer. */
export const ADMISSION_HEADER = "x-deus-relay-admission";
const RELAY_PROTOCOL_RESPONSE = { "Sec-WebSocket-Protocol": RELAY_PROTOCOL };
const encoder = new TextEncoder();

/** The admitted identity, file route key, and keepalive metadata survive socket hibernation. */
interface SocketIdentity {
  accountId: string;
  role: RelayRole;
  /** Epoch ms when the socket was accepted/registered (fallback before first edge auto-response ping). */
  connectedAt?: number;
  routeKey?: string;
  /** Host sends edge-answered `RELAY_PING` keepalives; no idle DO heartbeat alarm needed. */
  hostPing?: true;
  /** Replaced or terminated tunnel; ignored even if hibernation restores readyState === 1. */
  retired?: true;
  /** Epoch ms when the current unanswered legacy heartbeat ping was sent (older hosts only). */
  pingSentAt?: number;
  /** Consecutive unanswered legacy heartbeat pings (older hosts only). */
  missedPings?: number;
}

/** Durable Object storage accepts at most 128 keys per delete. */
const MAX_KEYS_PER_DELETE = 128;
const AUTH_TIMEOUT_MS = 5_000;
/** A consumed ticket is remembered past its expiry, so clock skew cannot reopen it. */
const TICKET_RETENTION_MS = 60_000;
const OFFLINE_WAIT_MS = 300_000; // 5 min — max time a client waits for server to reconnect
const HEARTBEAT_INTERVAL_MS = 30_000;
/** Max silence from a host using edge auto-response pings (25s cadence) before declaring it dead. */
const HOST_PING_STALE_MS = 65_000;
/** Elapsed time after a host ping before an alarm counts it as unanswered (avoids early non-heartbeat alarms). */
const HOST_PONG_TIMEOUT_MS = 25_000;
/** Consecutive unanswered pings before declaring a silent host tunnel dead. */
const MAX_MISSED_HOST_PINGS = 2;
const PAIR_TIMEOUT_MS = 30_000;
/** Shown by the pairing page: only the computer itself can approve a device. */
const COMPUTER_OFFLINE = "This computer is offline. Open Deus on it, then try again.";

export class RelayDO extends DurableObject {
  private readonly files = new FileStreams((host, frame) => this.safeSend(host, frame));

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    // Answer host keepalive literals at Cloudflare's edge without waking this DO from hibernation.
    // Viewer probes are JSON (`{"type":"ping","id":"..."}`) and pass through untouched.
    if (
      typeof WebSocketRequestResponsePair === "function" &&
      typeof ctx.setWebSocketAutoResponse === "function"
    ) {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(RELAY_PING, RELAY_PONG));
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const segments = url.pathname.split("/");
    if (segments[1] === "files") {
      const [, , key, handle] = segments;
      if (segments.length !== 4 || !FILE_SEGMENT.test(key) || !FILE_SEGMENT.test(handle)) {
        return fileNotFound("invalid file URL");
      }
      for (const tunnel of this.liveTunnels()) {
        if (this.isHostPingStale(tunnel)) {
          await this.terminateDeadTunnel(tunnel, "Host keepalive timeout");
          continue;
        }
        const identity = tunnel.deserializeAttachment() as SocketIdentity | null;
        if (
          identity?.routeKey &&
          crypto.subtle.timingSafeEqual(encoder.encode(key), encoder.encode(identity.routeKey))
        ) {
          return this.files.open(request, handle, tunnel);
        }
      }
      return fileNotFound("no matching host");
    }
    if (url.pathname === "/status") {
      return this.handleStatus(request);
    }
    const handler = (
      {
        "/tunnel": this.handleTunnel,
        "/connect": this.handleClient,
        "/pair": this.handlePairer,
      } as const
    )[url.pathname as "/tunnel"];
    if (!handler) return new Response("Not found", { status: 404 });

    const admission = this.readAdmission(request);
    const expectedRole: RelayRole = url.pathname === "/tunnel" ? "host" : "client";
    if (!admission || admission.role !== expectedRole) {
      return Response.json({ error: "Account ticket required" }, { status: 401 });
    }
    const rejected = await this.admit(admission);
    if (rejected) return rejected;
    return handler.call(this, admission);
  }

  // ---- Admission ----

  private readAdmission(request: Request): Admission | null {
    try {
      const parsed = admissionSchema.safeParse(JSON.parse(request.headers.get(ADMISSION_HEADER)!));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /** Pins the owner on the first host and consumes the ticket. Storage-only: no other I/O interleaves. */
  private async admit(admission: Admission): Promise<Response | null> {
    const owner = await this.ctx.storage.get<string>("owner");
    if (!owner && admission.role === "client") {
      return Response.json({ error: "server_not_found" }, { status: 503 });
    }
    if (owner && owner !== admission.accountId) {
      return Response.json({ error: "This computer belongs to another account" }, { status: 403 });
    }
    const ticketKey = `ticket:${admission.ticketId}`;
    if ((await this.ctx.storage.get<number>(ticketKey)) !== undefined) {
      return Response.json({ error: "Ticket already used" }, { status: 401 });
    }
    const forgetAt = admission.expiresAt + TICKET_RETENTION_MS;
    await this.ctx.storage.put({
      [ticketKey]: forgetAt,
      ...(owner ? {} : { owner: admission.accountId }),
    });
    // The alarm chain sweeps consumed tickets; start one if nothing else will.
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(forgetAt);
    return null;
  }

  /** Lightweight authenticated probe: reports live tunnel status without opening a WebSocket. */
  private async handleStatus(request: Request): Promise<Response> {
    const admission = this.readAdmission(request);
    if (!admission || admission.role !== "client") {
      return Response.json({ error: "Account ticket required" }, { status: 401 });
    }
    const owner = await this.ctx.storage.get<string>("owner");
    if (owner && owner !== admission.accountId) {
      return Response.json({ error: "This computer belongs to another account" }, { status: 403 });
    }
    const ticketKey = `ticket:${admission.ticketId}`;
    if ((await this.ctx.storage.get<number>(ticketKey)) !== undefined) {
      return Response.json({ error: "Ticket already used" }, { status: 401 });
    }
    const forgetAt = admission.expiresAt + TICKET_RETENTION_MS;
    await this.ctx.storage.put(ticketKey, forgetAt);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(forgetAt);

    if (!owner) {
      return Response.json({ online: false, serverName: null, disconnectedAt: null });
    }
    await this.reapStaleHostTunnel();
    const tunnel = this.getTunnel();
    const isRegistered = await this.ctx.storage.get<boolean>("tunnelRegistered");
    const online = Boolean(tunnel && isRegistered);
    const serverName = (await this.ctx.storage.get<string>("serverName")) ?? null;
    const disconnectedAt = online
      ? null
      : ((await this.ctx.storage.get<number>("serverDisconnectedAt")) ?? null);
    return Response.json({ online, serverName, disconnectedAt });
  }

  // ---- Server Tunnel ----

  private async handleTunnel(admission: Admission): Promise<Response> {
    // Close any existing tunnel before accepting a new one to prevent
    // stale connections from receiving messages meant for the new tunnel.
    const existingTunnels = this.ctx.getWebSockets("tunnel");
    for (const tunnel of existingTunnels) {
      this.retireTunnel(tunnel);
      try {
        tunnel.close(1000, "New tunnel connection");
      } catch (err) {
        console.error("relay: failed to close existing tunnel", err);
      }
    }

    // New tunnel is not yet registered — must complete register handshake first
    await this.ctx.storage.put("tunnelRegistered", false);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

    this.acceptSocket(server, ["tunnel"], admission);

    return this.upgraded(client);
  }

  // ---- Client Connection ----

  private async handleClient(admission: Admission): Promise<Response> {
    // An owned machine accepts viewers while its host is away: it may come back.
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

    const clientId = crypto.randomUUID();
    // Tags are immutable after acceptWebSocket — don't encode mutable state in them.
    // Auth state is tracked via storage keys instead.
    this.acceptSocket(server, ["client", clientId], admission);

    // Store auth deadline in durable storage (survives hibernation)
    await this.ctx.storage.put(`pending:${clientId}`, Date.now() + AUTH_TIMEOUT_MS);
    await this.scheduleNextAlarm();

    return this.upgraded(client);
  }

  // ---- Pairing (one-shot code exchange) ----

  private async handlePairer(admission: Admission): Promise<Response> {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

    // Pairing requires an active, registered server tunnel. A browser cannot
    // read a refused upgrade's status, so the refusal is said on the socket.
    await this.reapStaleHostTunnel();
    const tunnel = this.getTunnel();
    const isRegistered = await this.ctx.storage.get<boolean>("tunnelRegistered");
    if (!tunnel || !isRegistered) {
      server.accept();
      this.safeSend(server, { type: "pair_failed", message: COMPUTER_OFFLINE });
      server.close(1000, "Computer offline");
      return this.upgraded(client);
    }

    const pairId = crypto.randomUUID();
    this.acceptSocket(server, ["pairer", pairId], admission);

    // Store deadline for cleanup via alarm
    await this.ctx.storage.put(`pending:pair:${pairId}`, Date.now() + PAIR_TIMEOUT_MS);
    await this.scheduleNextAlarm();

    return this.upgraded(client);
  }

  /** A browser fails the handshake unless the offered subprotocol is echoed back. */
  private upgraded(client: WebSocket): Response {
    return new Response(null, { status: 101, webSocket: client, headers: RELAY_PROTOCOL_RESPONSE });
  }

  // ---- WebSocket Handlers (Hibernation API) ----

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // A viewer, tunnel or pairer we closed may still deliver queued frames. Ignore them.
    if (ws.readyState !== 1) return;
    const tags = this.ctx.getTags(ws);
    const host = tags.includes("tunnel");
    if (host && (!this.ctx.getWebSockets("tunnel").includes(ws) || !this.isLiveTunnel(ws))) return;
    if (host && typeof message !== "string") {
      this.recordHostActivity(ws);
      this.files.chunk(ws, message);
      return;
    }
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      console.error("relay: failed to parse WebSocket message as JSON");
      return;
    }

    if (host) {
      const result = serverFrameSchema.safeParse(json);
      if (!result.success) {
        // Zod issue paths can include arbitrary header names from a file_head.
        console.error("relay: invalid server frame");
        return;
      }
      this.recordHostActivity(ws);
      if (result.data.type === "file_head" || result.data.type === "file_end") {
        this.files.control(ws, result.data);
      } else {
        await this.handleServerMessage(ws, result.data);
      }
    } else if (tags.includes("pairer")) {
      const pairId = tags.find((t) => t !== "pairer");
      if (!pairId) return;
      const result = pairerFrameSchema.safeParse(json);
      if (!result.success) {
        console.error("relay: invalid pairer frame", result.error.issues);
        return;
      }
      await this.handlePairerMessage(pairId, result.data);
    } else if (tags.includes("client")) {
      const clientId = tags.find((t) => t !== "client");
      if (!clientId) return;
      await this.handleClientMessage(ws, clientId, json);
    }
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean
  ): Promise<void> {
    // Our 2025 compatibility date requires a reciprocal Close frame. Otherwise
    // a CLOSING socket can remain in getWebSockets() after its peer has gone.
    // https://developers.cloudflare.com/durable-objects/api/base/#websocketclose
    try {
      ws.close([1005, 1006, 1015].includes(code) ? 1000 : code, reason);
    } catch {
      // The transport may already have failed; still remove its logical state.
    }
    await this.handleWebSocketTermination(ws);
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    await this.handleWebSocketTermination(ws);
  }

  private async handleWebSocketTermination(ws: WebSocket): Promise<void> {
    const tags = this.ctx.getTags(ws);

    if (tags.includes("tunnel")) {
      await this.handleServerDisconnect(ws);
      this.files.disconnect(ws);
    } else if (tags.includes("pairer")) {
      const pairId = tags.find((t) => t !== "pairer");
      if (pairId) {
        await this.ctx.storage.delete(`pending:pair:${pairId}`);
      }
    } else if (tags.includes("client")) {
      const clientId = tags.find((t) => t !== "client");
      if (clientId) {
        await this.handleClientDisconnect(clientId);
      }
    }
  }

  // ---- Alarm (auth timeout + heartbeat) ----

  async alarm(): Promise<void> {
    const now = Date.now();

    // 1. Reject clients whose auth deadline has expired
    const pendingClients = await this.getPendingClients();
    const expiredClientIds: string[] = [];
    for (const [clientId, deadline] of pendingClients) {
      if (now >= deadline) {
        expiredClientIds.push(clientId);
      }
    }
    if (expiredClientIds.length > 0) {
      await this.deleteKeys(expiredClientIds.map((id) => `pending:${id}`));
      for (const clientId of expiredClientIds) {
        // A slow handshake says nothing about credential validity. Retry the
        // connection without sending auth_failed (which removes the pairing).
        const clientWs = this.findClientWs(clientId);
        if (clientWs) {
          this.safeSend(clientWs, { type: "error", message: "Authentication timeout" });
          try {
            clientWs.close(1013, "Authentication timeout");
          } catch {
            // Already closed; pending state was removed above.
          }
        }
      }
    }

    // 1b. Reject pairers whose deadline has expired
    const pendingPairs = await this.ctx.storage.list<number>({ prefix: "pending:pair:" });
    for (const [key, deadline] of pendingPairs) {
      if (now >= deadline) {
        const pairId = key.slice("pending:pair:".length);
        const pairerWs = this.findPairerWs(pairId);
        if (pairerWs) {
          this.safeSend(pairerWs, { type: "pair_failed", message: "Pairing timed out" });
          try {
            pairerWs.close(1000, "Pairing timed out");
          } catch (err) {
            console.error("relay: failed to close expired pairer", err);
          }
        }
        await this.ctx.storage.delete(key);
      }
    }

    // 1c. Forget consumed tickets once they could no longer be presented
    const consumed = await this.ctx.storage.list<number>({ prefix: "ticket:" });
    const expiredTickets = [...consumed].filter(([, expiry]) => expiry <= now).map(([key]) => key);
    await this.deleteKeys(expiredTickets);
    const remaining = [...consumed.values()].filter((expiry) => expiry > now);

    // 1d. Delete credentials an earlier relay stored, one batch per alarm.
    // Only the object itself can tell whether any remain, and every viewer, pairer and registered
    // host schedules this alarm.
    const legacyCredentials = await this.ctx.storage.list({
      prefix: "auth_token:",
      limit: MAX_KEYS_PER_DELETE,
    });
    if (legacyCredentials.size > 0) await this.ctx.storage.delete([...legacyCredentials.keys()]);

    // 2. Check host pong liveness and send next heartbeat ping
    await this.checkHostHeartbeat(now);

    // 3. Reschedule for next event, including the sweep of tickets still remembered
    await this.scheduleNextAlarm();
    if (remaining.length > 0 && (await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Math.min(...remaining));
    }
  }

  private recordHostActivity(ws: WebSocket): void {
    const identity = ws.deserializeAttachment() as SocketIdentity | null;
    if (!identity || (identity.pingSentAt === undefined && identity.missedPings === undefined)) {
      return;
    }
    const { pingSentAt: _pingSentAt, missedPings: _missedPings, ...clean } = identity;
    ws.serializeAttachment(clean satisfies SocketIdentity);
  }

  private async checkHostHeartbeat(now: number): Promise<void> {
    const tunnel = this.getTunnel();
    if (!tunnel) return;

    const identity = tunnel.deserializeAttachment() as SocketIdentity | null;
    if (identity?.hostPing) {
      if (this.isHostPingStale(tunnel, now)) {
        await this.terminateDeadTunnel(tunnel, "Host keepalive timeout");
      }
      return;
    }

    const pingSentAt = identity?.pingSentAt;

    // An unrelated alarm (e.g. a 5s client auth deadline) fired while a recent
    // ping is still awaiting its pong — wait for the heartbeat window to elapse.
    if (pingSentAt !== undefined && now - pingSentAt < HOST_PONG_TIMEOUT_MS) {
      return;
    }

    const missedPings = pingSentAt !== undefined ? (identity?.missedPings ?? 0) + 1 : 0;
    if (missedPings >= MAX_MISSED_HOST_PINGS) {
      await this.terminateDeadTunnel(tunnel, "Host heartbeat timeout");
      return;
    }

    if (!this.safeSend(tunnel, { type: "ping" })) {
      await this.terminateDeadTunnel(tunnel, "Host heartbeat send failed");
      return;
    }

    if (identity) {
      tunnel.serializeAttachment({
        ...identity,
        pingSentAt: now,
        missedPings,
      } satisfies SocketIdentity);
    }
  }

  private async terminateDeadTunnel(tunnel: WebSocket, reason: string): Promise<void> {
    this.retireTunnel(tunnel);
    try {
      tunnel.close(1001, reason);
    } catch {
      // Transport may already be gone; still transition logical state to offline.
    }
    await this.handleServerDisconnect(tunnel);
  }

  // ---- Server Message Handling ----

  private async handleServerMessage(ws: WebSocket, frame: ServerFrame): Promise<void> {
    const isRegistered = await this.ctx.storage.get<boolean>("tunnelRegistered");

    switch (frame.type) {
      case "register": {
        await this.handleRegister(ws, frame);
        break;
      }
      case "auth_response": {
        // Only registered tunnels may send auth_response
        if (!isRegistered) break;
        await this.handleAuthResponse(
          frame.clientId,
          frame.allowed,
          frame.reason,
          frame.deviceToken
        );
        break;
      }
      case "pair_response": {
        if (!isRegistered) break;
        await this.ctx.storage.delete(`pending:pair:${frame.pairId}`);
        const pairerWs = this.findPairerWs(frame.pairId);
        if (!pairerWs) break;
        if (frame.success) {
          this.safeSend(pairerWs, { type: "pair_success", token: frame.deviceToken });
        } else {
          this.safeSend(pairerWs, { type: "pair_failed", message: frame.reason });
        }
        // Close the one-shot pairer WS — buffered messages are sent before the close frame
        try {
          pairerWs.close(1000, "Pairing complete");
        } catch (err) {
          console.error("relay: failed to close pairer after response", err);
        }
        break;
      }
      case "data": {
        // Only registered tunnels may send data
        if (!isRegistered) break;
        await this.forwardToClient(frame.clientId, frame.payload);
        break;
      }
      case "pong": {
        break;
      }
    }
  }

  private async handleRegister(
    ws: WebSocket,
    frame: Extract<ServerFrame, { type: "register" }>
  ): Promise<void> {
    // The tunnel's ticket already proved the host.
    // Always update server name (user might have changed it)
    if (frame.serverName) {
      await this.ctx.storage.put("serverName", frame.serverName);
    }

    // Mark tunnel as registered — gates auth_response/data processing
    await this.ctx.storage.put("tunnelRegistered", true);

    // Clear the previous outage before admitting viewers on this host.
    await this.ctx.storage.delete("serverDisconnectedAt");

    this.setFileRouteKey(ws, frame.routeKey);

    const hostPing = frame.hostPing === true;
    if (hostPing) {
      const identity = ws.deserializeAttachment() as SocketIdentity | null;
      if (identity) {
        const { pingSentAt: _pingSentAt, missedPings: _missedPings, ...rest } = identity;
        ws.serializeAttachment({
          ...rest,
          connectedAt: rest.connectedAt ?? Date.now(),
          hostPing: true,
        } satisfies SocketIdentity);
      }
    }

    // Confirm registration to the WebSocket that sent it
    this.safeSend(ws, hostPing ? { type: "registered", hostPing: true } : { type: "registered" });

    this.closeViewersForNewHost();

    // Legacy hosts need a 30s heartbeat alarm; hostPing hosts keep alive at the edge with no idle alarm.
    await this.scheduleNextAlarm();
  }

  /** Retire a tunnel in its attachment and drop its file route key before closing it. */
  private retireTunnel(ws: WebSocket): void {
    this.files.disconnect(ws);
    const identity = ws.deserializeAttachment() as SocketIdentity | null;
    if (!identity) return;
    const { routeKey: _routeKey, ...rest } = identity;
    ws.serializeAttachment({ ...rest, retired: true } satisfies SocketIdentity);
  }

  private setFileRouteKey(ws: WebSocket, routeKey?: string): void {
    // A tunnel serves files only under its registered key, and changing or dropping it ends its reads.
    const identity = ws.deserializeAttachment() as SocketIdentity | null;
    if (identity && identity.routeKey === routeKey) return;
    this.files.disconnect(ws);
    if (identity) ws.serializeAttachment({ ...identity, routeKey } satisfies SocketIdentity);
  }

  private closeViewersForNewHost(): void {
    // A viewer needs a fresh ticket and its own credential to reach the new host.
    for (const clientWs of this.ctx.getWebSockets("client")) {
      try {
        clientWs.close(1012, "Host reconnected; authenticate again");
      } catch (error) {
        console.error("relay: failed to close client for reauthorization", error);
      }
    }
  }

  // ---- Auth Delegation ----

  private async handleAuthResponse(
    clientId: string,
    allowed: boolean,
    reason?: string,
    deviceToken?: string
  ): Promise<void> {
    await this.ctx.storage.delete(`pending:${clientId}`);

    if (allowed) {
      this.activateClient(clientId, deviceToken);
      // Ensure a connected viewer's host-liveness sweep is scheduled for hostPing tunnels.
      await this.scheduleNextAlarm();
    } else {
      this.rejectClient(clientId, reason || "Authentication denied");
    }
  }

  private activateClient(clientId: string, deviceToken?: string): void {
    const ws = this.findClientWs(clientId);
    if (ws) {
      this.safeSend(ws, {
        type: "authenticated",
        ...(deviceToken ? { deviceToken } : {}),
      });
    }
  }

  private rejectClient(clientId: string, message: string): void {
    const ws = this.findClientWs(clientId);
    if (ws) {
      this.safeSend(ws, { type: "auth_failed", message });
      try {
        ws.close(4003, message);
      } catch (err) {
        console.error(`relay: failed to close rejected client ${clientId}`, err);
      }
    }
  }

  // ---- Client Message Handling ----

  private async handleClientMessage(ws: WebSocket, clientId: string, json: unknown): Promise<void> {
    await this.reapStaleHostTunnel();
    const isPending = await this.ctx.storage.get<number>(`pending:${clientId}`);

    // An offline host cannot answer the end-to-end probe. Keep the waiting
    // client's relay connection alive without authenticating it or forwarding
    // application data. Once authorized, probes travel all the way to the host.
    if (
      typeof json === "object" &&
      json !== null &&
      "type" in json &&
      json.type === "ping" &&
      "id" in json &&
      typeof json.id === "string"
    ) {
      if (
        isPending !== undefined ||
        !this.getTunnel() ||
        !(await this.ctx.storage.get<boolean>("tunnelRegistered"))
      ) {
        this.safeSend(ws, { type: "pong", id: json.id });
        return;
      }
    }

    if (isPending !== undefined) {
      // Client is still pending — only accept authenticate messages
      const authResult = clientAuthFrameSchema.safeParse(json);
      if (!authResult.success) return;

      const tunnel = this.getTunnel();
      const isRegistered = tunnel
        ? (await this.ctx.storage.get<boolean>("tunnelRegistered")) === true
        : false;
      if (tunnel && isRegistered) {
        const accountId = this.accountOf(ws);
        if (accountId) {
          this.safeSend(tunnel, {
            type: "client_connected",
            clientId,
            deviceToken: authResult.data.token,
            accountId,
            ...(authResult.data.mode ? { mode: authResult.data.mode } : {}),
            ...(authResult.data.deviceName ? { deviceName: authResult.data.deviceName } : {}),
          });
        }
      } else {
        const serverDisconnectedAt = await this.ctx.storage.get<number>("serverDisconnectedAt");
        await this.ctx.storage.put(`pending:${clientId}`, Date.now() + OFFLINE_WAIT_MS);
        const serverName = await this.ctx.storage.get<string>("serverName");
        this.safeSend(ws, {
          type: "server_reconnecting",
          serverDisconnectedAt: serverDisconnectedAt ?? Date.now(),
          serverName: serverName || null,
        });
      }
      return;
    }

    // Authenticated client — forward data to server
    const tunnel = this.getTunnel();
    if (tunnel) {
      this.safeSend(tunnel, {
        type: "data",
        clientId,
        payload: JSON.stringify(json),
      });
    }
  }

  // ---- Pairer Message Handling ----

  private async handlePairerMessage(pairId: string, frame: PairerFrame): Promise<void> {
    await this.reapStaleHostTunnel();
    const isPending = await this.ctx.storage.get<number>(`pending:pair:${pairId}`);
    if (isPending === undefined) return;

    const tunnel = this.getTunnel();
    const isRegistered = await this.ctx.storage.get<boolean>("tunnelRegistered");
    const accountId = this.accountOf(this.findPairerWs(pairId));
    if (tunnel && isRegistered && accountId) {
      this.safeSend(tunnel, {
        type: "pair_request",
        pairId,
        code: frame.code,
        deviceName: frame.deviceName,
        accountId,
      });
    } else {
      const pairerWs = this.findPairerWs(pairId);
      if (pairerWs) {
        this.safeSend(pairerWs, { type: "pair_failed", message: COMPUTER_OFFLINE });
        try {
          pairerWs.close(1000, "Computer offline");
        } catch (err) {
          console.error("relay: failed to close pairer (server offline)", err);
        }
      }
      await this.ctx.storage.delete(`pending:pair:${pairId}`);
    }
  }

  // ---- Client/Server Lifecycle ----

  private async handleClientDisconnect(clientId: string): Promise<void> {
    await this.ctx.storage.delete(`pending:${clientId}`);

    const tunnel = this.getTunnel();
    if (tunnel) {
      this.safeSend(tunnel, {
        type: "client_disconnected",
        clientId,
      });
    }
  }

  private async handleServerDisconnect(terminated: WebSocket): Promise<void> {
    // If another tunnel is already active (e.g. old tunnel's close callback firing
    // after handleTunnel replaced it), skip the disconnect flow.
    const tunnels = this.liveTunnels().filter((socket) => socket !== terminated);
    if (tunnels.length > 0) return;

    const existing = await this.ctx.storage.get<number>("serverDisconnectedAt");
    if (existing !== undefined) return; // Already handling disconnect

    await this.ctx.storage.put("tunnelRegistered", false);
    const disconnectedAt = Date.now();
    await this.ctx.storage.put("serverDisconnectedAt", disconnectedAt);

    const serverName = await this.ctx.storage.get<string>("serverName");
    const clients = this.ctx.getWebSockets("client");
    for (const clientWs of clients) {
      this.safeSend(clientWs, {
        type: "server_reconnecting",
        serverDisconnectedAt: disconnectedAt,
        serverName: serverName || null,
      });
    }

    await this.scheduleNextAlarm();
  }

  // ---- Data Forwarding ----

  private async forwardToClient(clientId: string, payload: string): Promise<void> {
    const isPending = await this.ctx.storage.get<number>(`pending:${clientId}`);
    if (isPending !== undefined) {
      return;
    }

    const ws = this.findClientWs(clientId);
    if (ws) {
      try {
        ws.send(payload);
      } catch (err) {
        console.error(`relay: failed to forward data to client ${clientId}`, err);
      }
    }
  }

  // ---- Alarm Scheduling ----

  private async scheduleNextAlarm(): Promise<void> {
    const now = Date.now();
    const candidates: number[] = [];

    // All pending deadlines (clients + pairs share the "pending:" prefix)
    const allPending = await this.ctx.storage.list<number>({ prefix: "pending:" });
    for (const [, deadline] of allPending) {
      candidates.push(deadline);
    }

    // Heartbeat interval (only if an open server tunnel exists)
    const tunnel = this.getTunnel();
    if (tunnel) {
      const identity = tunnel.deserializeAttachment() as SocketIdentity | null;
      if (identity?.hostPing) {
        // Host keepalives are answered at Cloudflare's edge without waking this DO.
        // Only run a liveness alarm while at least one live viewer is attached and needs push disconnect.
        if (this.ctx.getWebSockets("client").some((clientWs) => clientWs.readyState === 1)) {
          candidates.push(now + HEARTBEAT_INTERVAL_MS);
        }
      } else {
        const nextHeartbeat =
          identity?.pingSentAt !== undefined
            ? identity.pingSentAt + HEARTBEAT_INTERVAL_MS
            : now + HEARTBEAT_INTERVAL_MS;
        candidates.push(nextHeartbeat);
      }
    }

    if (candidates.length > 0) {
      const nextAlarm = Math.min(...candidates);
      await this.ctx.storage.setAlarm(Math.max(nextAlarm, now + 100));
    }
  }

  // ---- Helpers ----

  private async deleteKeys(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += MAX_KEYS_PER_DELETE) {
      await this.ctx.storage.delete(keys.slice(i, i + MAX_KEYS_PER_DELETE));
    }
  }

  /** Get pending client auth entries, filtering out pair entries that share the prefix. */
  private async getPendingClients(): Promise<Map<string, number>> {
    const entries = await this.ctx.storage.list<number>({ prefix: "pending:" });
    const result = new Map<string, number>();
    for (const [key, deadline] of entries) {
      if (key.startsWith("pending:pair:")) continue;
      result.set(key.slice("pending:".length), deadline);
    }
    return result;
  }

  private findWs(group: string, id: string): WebSocket | null {
    for (const ws of this.ctx.getWebSockets(group)) {
      if (this.ctx.getTags(ws).includes(id)) return ws;
    }
    return null;
  }

  private findClientWs(clientId: string): WebSocket | null {
    return this.findWs("client", clientId);
  }

  private findPairerWs(pairId: string): WebSocket | null {
    return this.findWs("pairer", pairId);
  }

  private isHostPingStale(ws: WebSocket, now = Date.now()): boolean {
    const identity = ws.deserializeAttachment() as SocketIdentity | null;
    if (!identity?.hostPing) return false;
    const autoTs = this.ctx.getWebSocketAutoResponseTimestamp?.(ws)?.getTime() ?? 0;
    const lastAlive = Math.max(autoTs, identity.connectedAt ?? 0);
    return lastAlive > 0 && now - lastAlive > HOST_PING_STALE_MS;
  }

  private async reapStaleHostTunnel(now = Date.now()): Promise<void> {
    const tunnel = this.getTunnel();
    if (tunnel && this.isHostPingStale(tunnel, now)) {
      await this.terminateDeadTunnel(tunnel, "Host keepalive timeout");
    }
  }

  private isLiveTunnel(ws: WebSocket): boolean {
    if (ws.readyState !== 1) return false;
    const identity = ws.deserializeAttachment() as SocketIdentity | null;
    return identity?.retired !== true;
  }

  private liveTunnels(): WebSocket[] {
    return this.ctx.getWebSockets("tunnel").filter((socket) => this.isLiveTunnel(socket));
  }

  private getTunnel(): WebSocket | null {
    return this.liveTunnels()[0] ?? null;
  }

  private acceptSocket(ws: WebSocket, tags: string[], admission: Admission): void {
    this.ctx.acceptWebSocket(ws, tags);
    ws.serializeAttachment({
      accountId: admission.accountId,
      role: admission.role,
    } satisfies SocketIdentity);
  }

  private accountOf(ws: WebSocket | null): string | null {
    const identity = ws?.deserializeAttachment() as SocketIdentity | null | undefined;
    return identity?.accountId ?? null;
  }

  private safeSend(ws: WebSocket, data: RelayFrame | RelayClientFrame | RelayPairerFrame): boolean {
    try {
      ws.send(JSON.stringify(data));
      return true;
    } catch (err) {
      console.error("relay: safeSend failed", err);
      return false;
    }
  }
}
