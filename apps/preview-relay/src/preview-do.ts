// PreviewDO — thin Durable Object coordinator per machineId dedicated exclusively to
// streaming localhost HTTP + WebSocket (HMR) previews.
//
// Responsibilities stay cleanly separated:
// - admission.ts   — atomic owner pin + ticket replay guard
// - http-bridge.ts — multiplexed streaming HTTP + credit windows + TransformStream
// - ws-bridge.ts   — per-WS dial-back splicing + early-frame buffering
// - headers.ts     — header filtering + non-leaking Referrer-Policy + security headers
//
// Deliberately does NOT call setWebSocketAutoResponse so spliced app WebSockets carrying
// literal "ping" frames are never hijacked by Cloudflare's edge auto-responder.

import { DurableObject } from "cloudflare:workers";
import { PREVIEW_PROTOCOL, type PreviewRelayFrame } from "../../../shared/types/preview-tunnel";
import { admitHostTunnel } from "./admission";
import { previewErrorResponse } from "./error-page";
import {
  PREVIEW_ADMISSION_HEADER,
  PREVIEW_KEY_HEADER,
  PREVIEW_ORIGIN_HEADER,
  PREVIEW_PATH_HEADER,
  PREVIEW_PORT_HEADER,
  safeClose,
} from "./headers";
import { PreviewHttpBridge } from "./http-bridge";
import { previewHostFrameSchema } from "./schemas";
import { constantTimeEqual } from "./tickets";
import type { Bindings, HostConnection, HostSender } from "./types";
import { PreviewWsBridge } from "./ws-bridge";

export {
  PREVIEW_ADMISSION_HEADER,
  PREVIEW_KEY_HEADER,
  PREVIEW_ORIGIN_HEADER,
  PREVIEW_PATH_HEADER,
  PREVIEW_PORT_HEADER,
} from "./headers";

const WS_RECONNECT_GRACE_MS = 15_000;

export class PreviewDO extends DurableObject<Bindings> {
  private host: HostConnection | null = null;
  private orphanWsTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly sender: HostSender = {
    sendJson: (host, frame) => this.sendHostJson(host, frame),
    sendBinary: (host, data) => this.sendHostBinary(host, data),
    isCurrentHost: (host) => this.host === host,
    hasGrant: (host, port, key) => this.verifyGrant(host, port, key),
  };
  private readonly httpBridge = new PreviewHttpBridge(this.sender);
  private readonly wsBridge = new PreviewWsBridge(this.sender);

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/tunnel") {
      return this.handleHostTunnel(request);
    }
    if (url.pathname.startsWith("/ws-dial/")) {
      const dialId = url.pathname.slice("/ws-dial/".length);
      return this.wsBridge.handleDialBack(request, dialId, url.searchParams.get("protocol"));
    }
    if (url.pathname === "/proxy") {
      return this.handleProxyRequest(request);
    }
    return new Response("Not found", { status: 404 });
  }

  private async handleHostTunnel(request: Request): Promise<Response> {
    const result = await admitHostTunnel(this.ctx, request.headers.get(PREVIEW_ADMISSION_HEADER));
    if (!result.ok) {
      return new Response(result.message, { status: result.status });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const prev = this.host;
    const next: HostConnection = {
      ws: server,
      accountId: result.admission.accountId,
      serverName: null,
      state: "registering",
      grants: new Map(),
    };
    this.host = next;

    if (this.orphanWsTimer) {
      clearTimeout(this.orphanWsTimer);
      this.orphanWsTimer = null;
    }

    if (prev) {
      prev.state = "retired";
      this.httpBridge.teardownHost(prev, "Preview tunnel replaced");
      this.wsBridge.teardownPendingDials(prev, "Preview tunnel replaced");
      if (prev.accountId !== next.accountId) {
        this.wsBridge.teardownAll("Preview tunnel replaced");
      }
      safeClose(prev.ws, 1000, "Replaced by new preview tunnel");
    }

    server.addEventListener("message", (event) => {
      if (next.state === "retired" || this.host !== next) return;
      if (typeof event.data === "string") {
        this.handleHostJson(next, event.data);
      } else if (event.data instanceof ArrayBuffer) {
        this.httpBridge.handleHostBinary(next, event.data);
      } else if (ArrayBuffer.isView(event.data)) {
        const view = event.data as ArrayBufferView;
        const copy = new Uint8Array(view.byteLength);
        copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
        this.httpBridge.handleHostBinary(next, copy.buffer);
      }
    });

    const onEnd = () => {
      if (next.state === "retired") return;
      next.state = "retired";
      if (this.host === next) this.host = null;
      this.httpBridge.teardownHost(next, "Computer disconnected");
      this.wsBridge.teardownPendingDials(next, "Computer disconnected");
      // Give healthy independent spliced WebSockets (e.g. Vite HMR) a short grace window
      // so a brief control-tunnel reconnect never interrupts live HMR sessions.
      if (this.orphanWsTimer) clearTimeout(this.orphanWsTimer);
      this.orphanWsTimer = setTimeout(() => {
        this.orphanWsTimer = null;
        if (!this.host) {
          this.wsBridge.teardownAll("Computer disconnected");
        }
      }, WS_RECONNECT_GRACE_MS);
    };
    server.addEventListener("close", onEnd);
    server.addEventListener("error", onEnd);

    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { "Sec-WebSocket-Protocol": PREVIEW_PROTOCOL },
    });
  }

  private sendHostJson(host: HostConnection, frame: PreviewRelayFrame): boolean {
    if (host.state === "retired" || this.host !== host) return false;
    try {
      host.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private sendHostBinary(host: HostConnection, data: Uint8Array): boolean {
    if (host.state === "retired" || this.host !== host) return false;
    try {
      host.ws.send(data);
      return true;
    } catch {
      return false;
    }
  }

  private handleHostJson(host: HostConnection, raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const result = previewHostFrameSchema.safeParse(parsed);
    if (!result.success) return;
    const frame = result.data;

    switch (frame.type) {
      case "preview_register":
        host.state = "ready";
        if (frame.serverName !== undefined) host.serverName = frame.serverName;
        this.applyGrants(host, frame.grants);
        this.sendHostJson(host, { type: "preview_registered" });
        return;
      case "preview_grants":
        this.applyGrants(host, frame.grants);
        if (frame.seq !== undefined) {
          this.sendHostJson(host, { type: "preview_grants_ack", seq: frame.seq });
        }
        return;
      case "preview_ping":
        this.sendHostJson(host, { type: "preview_pong" });
        return;
      case "http_head":
        this.httpBridge.handleHead(host, frame.streamId, frame.status, frame.headers);
        return;
      case "http_end":
        this.httpBridge.handleEnd(host, frame.streamId, frame.error);
        return;
      case "http_req_credit":
        this.httpBridge.handleReqCredit(host, frame.streamId, frame.bytes);
        return;
      case "ws_dial_failed":
        this.wsBridge.handleDialFailed(host, frame.dialId, frame.status, frame.reason);
        return;
    }
  }

  private applyGrants(host: HostConnection, list: Array<{ port: number; key: string }>): void {
    const next = new Map<number, string>();
    for (const item of list) next.set(item.port, item.key);
    host.grants = next;

    const stillGranted = (port: number, grantKey: string): boolean => {
      const expected = next.get(port);
      return expected !== undefined && constantTimeEqual(expected, grantKey);
    };
    this.httpBridge.revokeWhere(host, stillGranted);
    this.wsBridge.revokeWhere(host, stillGranted);
  }

  private verifyGrant(
    host: HostConnection | null,
    port: number,
    key: string
  ): host is HostConnection {
    if (!host || host.state !== "ready") return false;
    const expected = host.grants.get(port);
    return expected !== undefined && constantTimeEqual(expected, key);
  }

  private handleProxyRequest(request: Request): Response | Promise<Response> {
    const port = Number(request.headers.get(PREVIEW_PORT_HEADER));
    const key = request.headers.get(PREVIEW_KEY_HEADER) ?? "";
    const previewOrigin = request.headers.get(PREVIEW_ORIGIN_HEADER) ?? "";
    const targetPath = request.headers.get(PREVIEW_PATH_HEADER) ?? "/";

    if (!Number.isInteger(port) || port < 1 || port > 65535 || !key || !previewOrigin) {
      return previewErrorResponse({
        request,
        status: 404,
        title: "Invalid preview link",
        detail: "This preview address isn't recognized.",
      });
    }

    const host = this.host;
    if (!host || host.state !== "ready") {
      const reconnecting = host?.state === "registering";
      return previewErrorResponse({
        request,
        status: 503,
        title: reconnecting ? "Preview reconnecting" : "Preview isn't connected",
        detail: reconnecting
          ? `Your computer is reconnecting the preview tunnel for port ${port}. Reload in a moment.`
          : `No active preview tunnel is connected for port ${port}. Reopen the preview from Deus on your computer or phone.`,
      });
    }

    if (!this.verifyGrant(host, port, key)) {
      return previewErrorResponse({
        request,
        status: 404,
        title: "Preview link expired",
        detail: `Port ${port} isn't currently shared by this link. Open a fresh preview from Deus.`,
      });
    }

    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      return this.wsBridge.handleBrowserWebSocket(
        request,
        host,
        port,
        key,
        targetPath,
        previewOrigin
      );
    }
    return this.httpBridge.handleBrowserHttp(request, host, port, key, targetPath, previewOrigin);
  }
}
