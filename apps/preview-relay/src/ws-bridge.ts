// Per-WebSocket dial-back splicing bridge inside PreviewDO (Vite/Next HMR & app WebSockets).
// Negotiates Sec-WebSocket-Protocol, buffers early server-push frames bounded by both count
// and byte budget, and splices frames directly between browser and Mac dial-back WebSockets.

import {
  MAX_PREVIEW_EARLY_WS_BYTES,
  MAX_PREVIEW_EARLY_WS_FRAMES,
  MAX_PREVIEW_WS_MESSAGE_BYTES,
  PREVIEW_PROTOCOL,
} from "../../../shared/types/preview-tunnel";
import { previewErrorResponse } from "./error-page";
import { filterRequestHeaders, randomHex, safeClose } from "./headers";
import { constantTimeEqual, tokenFromProtocols } from "./tickets";
import type { HostConnection, HostSender } from "./types";

const MAX_WS_DIALS = 16;
const MAX_WS_PROXIES = 32;
const WS_DIAL_TIMEOUT_MS = 10_000;
/** Per-socket cap kept small enough that even MAX_WS_PROXIES slow receivers stay well inside the 128 MiB isolate budget. */
const MAX_WS_BUFFERED_BYTES = 2 * 1024 * 1024;
/** Aggregate cap across every live spliced socket in this Durable Object isolate. */
const MAX_TOTAL_WS_BUFFERED_BYTES = 32 * 1024 * 1024;

function socketBufferedBytes(ws: WebSocket): number {
  const queued = (ws as WebSocket & { bufferedAmount?: number }).bufferedAmount;
  return typeof queued === "number" && Number.isFinite(queued) && queued > 0 ? queued : 0;
}

function exceedsSendBudget(
  target: WebSocket,
  payloadBytes: number,
  proxies: ReadonlySet<LiveWsProxy>
): boolean {
  if (payloadBytes > MAX_PREVIEW_WS_MESSAGE_BYTES) return true;
  const queued = socketBufferedBytes(target);
  // Allow one admissible message (up to MAX_PREVIEW_WS_MESSAGE_BYTES) when the destination
  // queue is empty; once bytes are already queued, enforce the tighter per-socket cap.
  if (queued > 0 && queued + payloadBytes > MAX_WS_BUFFERED_BYTES) return true;
  let totalQueued = payloadBytes;
  for (const proxy of proxies) {
    totalQueued += socketBufferedBytes(proxy.browser) + socketBufferedBytes(proxy.dial);
    if (totalQueued > MAX_TOTAL_WS_BUFFERED_BYTES) return true;
  }
  return false;
}

interface PendingWsDial {
  dialId: string;
  dialSecret: string;
  host: HostConnection;
  port: number;
  grantKey: string;
  requestedProtocols: string[];
  timer: ReturnType<typeof setTimeout>;
  unlisten: () => void;
  resolve: (result: WsDialOutcome) => void;
}

type WsDialOutcome =
  | {
      ok: true;
      negotiatedProtocol: string | null;
      attachBrowser: (browserServer: WebSocket) => boolean;
      abortDial: (reason: string) => void;
    }
  | { ok: false; status: 404 | 503 | 504; reason: string };

interface LiveWsProxy {
  port: number;
  grantKey: string;
  host: HostConnection;
  browser: WebSocket;
  dial: WebSocket;
}

function payloadByteLength(payload: string | ArrayBuffer): number {
  if (typeof payload === "string") return payload.length * 2;
  return payload.byteLength;
}

export class PreviewWsBridge {
  private readonly pendingDials = new Map<string, PendingWsDial>();
  private readonly liveProxies = new Set<LiveWsProxy>();

  constructor(private readonly sender: HostSender) {}

  async handleBrowserWebSocket(
    request: Request,
    host: HostConnection,
    port: number,
    grantKey: string,
    path: string,
    previewOrigin: string
  ): Promise<Response> {
    if (request.signal.aborted) {
      return previewErrorResponse({
        request,
        status: 503,
        title: "WebSocket connection cancelled",
        detail: "The WebSocket upgrade was cancelled before it reached your computer.",
      });
    }
    if (
      this.pendingDials.size >= MAX_WS_DIALS ||
      this.pendingDials.size + this.liveProxies.size >= MAX_WS_PROXIES
    ) {
      return previewErrorResponse({
        request,
        status: 429,
        title: "Too many WebSocket connections",
        detail: "This preview has reached its concurrent WebSocket limit.",
      });
    }

    const rawProtocols = request.headers.get("sec-websocket-protocol") ?? "";
    const protocols = rawProtocols
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const dialId = crypto.randomUUID();
    const dialSecret = randomHex(32);

    const outcome = await new Promise<WsDialOutcome>((resolve) => {
      const onAbort = () =>
        this.settleDial(dial, {
          ok: false,
          status: 503,
          reason: "Client cancelled WebSocket upgrade",
        });
      const dial: PendingWsDial = {
        dialId,
        dialSecret,
        host,
        port,
        grantKey,
        requestedProtocols: protocols,
        timer: setTimeout(
          () =>
            this.settleDial(dial, {
              ok: false,
              status: 504,
              reason: `WebSocket on localhost:${port} timed out`,
            }),
          WS_DIAL_TIMEOUT_MS
        ),
        unlisten: () => request.signal.removeEventListener("abort", onAbort),
        resolve,
      };
      this.pendingDials.set(dialId, dial);
      request.signal.addEventListener("abort", onAbort, { once: true });

      const sent = this.sender.sendJson(host, {
        type: "ws_dial",
        dialId,
        dialSecret,
        port,
        path,
        previewOrigin,
        headers: filterRequestHeaders(request.headers),
        protocols,
      });
      if (!sent) {
        this.settleDial(dial, { ok: false, status: 503, reason: "Preview tunnel disconnected" });
      }
    });

    if (!outcome.ok) {
      return previewErrorResponse({
        request,
        status: outcome.status,
        title: "WebSocket connection failed",
        detail: outcome.reason,
      });
    }

    // Re-verify the host & grant after the microtask handoff from handleDialBack so a
    // revocation or disconnect in that microtask can never attach a live spliced WebSocket.
    if (
      request.signal.aborted ||
      host.state !== "ready" ||
      !this.sender.isCurrentHost(host) ||
      !this.sender.hasGrant(host, port, grantKey)
    ) {
      const revoked = host.state === "ready" && this.sender.isCurrentHost(host);
      outcome.abortDial(revoked ? "Preview closed" : "Preview tunnel closed");
      return previewErrorResponse({
        request,
        status: revoked ? 404 : 503,
        title: revoked ? "Preview closed" : "Preview disconnected",
        detail: revoked
          ? "This preview link was closed on your computer."
          : "The preview tunnel closed before the WebSocket upgrade finished.",
      });
    }

    const pair = new WebSocketPair();
    const [browserClient, browserServer] = Object.values(pair);
    browserServer.accept();
    if (!outcome.attachBrowser(browserServer)) {
      safeClose(browserServer, 1000, "Preview closed");
      return previewErrorResponse({
        request,
        status: 503,
        title: "WebSocket connection failed",
        detail: "Preview connection closed during WebSocket handshake.",
      });
    }

    return new Response(null, {
      status: 101,
      webSocket: browserClient,
      headers: outcome.negotiatedProtocol
        ? { "Sec-WebSocket-Protocol": outcome.negotiatedProtocol }
        : undefined,
    });
  }

  handleDialBack(
    request: Request,
    dialId: string,
    requestedNegotiatedProtocol: string | null
  ): Response {
    const secret = tokenFromProtocols(request.headers.get("sec-websocket-protocol"));
    if (!secret) return new Response("Missing dial secret", { status: 401 });

    const dial = this.pendingDials.get(dialId);
    if (!dial || !constantTimeEqual(dial.dialSecret, secret)) {
      return new Response("Invalid or expired dial", { status: 401 });
    }
    if (dial.host.state !== "ready" || !this.sender.isCurrentHost(dial.host)) {
      this.settleDial(dial, { ok: false, status: 503, reason: "Preview tunnel closed" });
      return new Response("Host offline", { status: 503 });
    }

    let negotiatedProtocol: string | null = null;
    if (
      requestedNegotiatedProtocol &&
      dial.requestedProtocols.includes(requestedNegotiatedProtocol)
    ) {
      negotiatedProtocol = requestedNegotiatedProtocol;
    }

    const pair = new WebSocketPair();
    const [dialClient, dialServer] = Object.values(pair);
    dialServer.accept();

    const earlyFrames: Array<string | ArrayBuffer> = [];
    let earlyBytes = 0;
    let earlyClose: { code: number; reason: string } | null = null;
    let browserSocket: WebSocket | null = null;
    let liveEntry: LiveWsProxy | null = null;

    const cleanup = () => {
      if (liveEntry) {
        this.liveProxies.delete(liveEntry);
        liveEntry = null;
      }
    };

    dialServer.addEventListener("message", (event) => {
      const payload = event.data as string | ArrayBuffer;
      const size = payloadByteLength(payload);
      if (browserSocket) {
        if (exceedsSendBudget(browserSocket, size, this.liveProxies)) {
          cleanup();
          safeClose(browserSocket, 1000, "WebSocket backpressure limit exceeded");
          safeClose(dialServer, 1000, "WebSocket backpressure limit exceeded");
          return;
        }
        try {
          browserSocket.send(payload);
        } catch {
          cleanup();
          safeClose(dialServer, 1000);
        }
        return;
      }
      if (
        size > MAX_PREVIEW_WS_MESSAGE_BYTES ||
        earlyFrames.length >= MAX_PREVIEW_EARLY_WS_FRAMES ||
        earlyBytes + size > MAX_PREVIEW_EARLY_WS_BYTES
      ) {
        earlyClose = { code: 1009, reason: "Early WebSocket buffer exceeded" };
        safeClose(dialServer, 1000, "Early WebSocket buffer exceeded");
        return;
      }
      earlyBytes += size;
      earlyFrames.push(payload);
    });
    dialServer.addEventListener("close", (event) => {
      cleanup();
      // Under compatibility_date 2025-01-01, explicitly echo Close on the receiving leg too.
      safeClose(dialServer, event.code, event.reason);
      if (browserSocket) {
        safeClose(browserSocket, event.code, event.reason);
      } else {
        earlyClose = { code: event.code, reason: event.reason };
      }
    });
    dialServer.addEventListener("error", () => {
      cleanup();
      if (browserSocket) safeClose(browserSocket, 1000, "Upstream error");
      else earlyClose = { code: 1000, reason: "Upstream error" };
    });

    const abortDial = (reason: string) => {
      earlyFrames.length = 0;
      earlyBytes = 0;
      cleanup();
      safeClose(dialServer, 1000, reason);
    };

    const attachBrowser = (browserServer: WebSocket): boolean => {
      if (
        dial.host.state !== "ready" ||
        !this.sender.isCurrentHost(dial.host) ||
        !this.sender.hasGrant(dial.host, dial.port, dial.grantKey)
      ) {
        abortDial("Preview closed");
        return false;
      }
      browserSocket = browserServer;
      liveEntry = {
        port: dial.port,
        grantKey: dial.grantKey,
        host: dial.host,
        browser: browserServer,
        dial: dialServer,
      };
      this.liveProxies.add(liveEntry);

      for (const frame of earlyFrames) {
        try {
          browserServer.send(frame);
        } catch {
          earlyFrames.length = 0;
          earlyBytes = 0;
          cleanup();
          safeClose(dialServer, 1000, "Browser send failed");
          safeClose(browserServer, 1000, "Browser send failed");
          return true;
        }
      }
      earlyFrames.length = 0;
      earlyBytes = 0;

      if (earlyClose) {
        cleanup();
        safeClose(browserServer, earlyClose.code, earlyClose.reason);
        return true;
      }

      browserServer.addEventListener("message", (event) => {
        const payload = event.data as string | ArrayBuffer;
        const size = payloadByteLength(payload);
        if (exceedsSendBudget(dialServer, size, this.liveProxies)) {
          cleanup();
          safeClose(browserServer, 1000, "WebSocket backpressure limit exceeded");
          safeClose(dialServer, 1000, "WebSocket backpressure limit exceeded");
          return;
        }
        try {
          dialServer.send(payload);
        } catch {
          cleanup();
          safeClose(browserServer, 1000);
        }
      });
      browserServer.addEventListener("close", (event) => {
        cleanup();
        safeClose(browserServer, event.code, event.reason);
        safeClose(dialServer, event.code, event.reason);
      });
      browserServer.addEventListener("error", () => {
        cleanup();
        safeClose(dialServer, 1000, "Browser error");
      });
      return true;
    };

    this.settleDial(dial, { ok: true, negotiatedProtocol, attachBrowser, abortDial });

    return new Response(null, {
      status: 101,
      webSocket: dialClient,
      headers: { "Sec-WebSocket-Protocol": PREVIEW_PROTOCOL },
    });
  }

  handleDialFailed(
    host: HostConnection,
    dialId: string,
    status: number | undefined,
    reason: string | undefined
  ): void {
    const dial = this.pendingDials.get(dialId);
    if (!dial || dial.host !== host) return;
    this.settleDial(dial, {
      ok: false,
      status: status === 404 ? 404 : 503,
      reason: reason ?? "Local WebSocket server refused connection",
    });
  }

  revokeWhere(
    host: HostConnection,
    stillGranted: (port: number, grantKey: string) => boolean
  ): void {
    for (const dial of [...this.pendingDials.values()]) {
      if (dial.host === host && !stillGranted(dial.port, dial.grantKey)) {
        this.settleDial(dial, { ok: false, status: 404, reason: "Preview closed" });
      }
    }
    for (const proxy of [...this.liveProxies]) {
      if (!stillGranted(proxy.port, proxy.grantKey)) {
        this.liveProxies.delete(proxy);
        safeClose(proxy.browser, 1000, "Preview closed");
        safeClose(proxy.dial, 1000, "Preview closed");
      } else if (proxy.host !== host && proxy.host.accountId === host.accountId) {
        // Re-associate surviving spliced WebSockets with the reconnected host control tunnel.
        proxy.host = host;
      }
    }
  }

  teardownPendingDials(host: HostConnection, reason: string): void {
    for (const dial of [...this.pendingDials.values()]) {
      if (dial.host === host) {
        this.settleDial(dial, { ok: false, status: 503, reason });
      }
    }
  }

  /** Tear down every pending dial and spliced WebSocket regardless of which host opened it. */
  teardownAll(reason: string): void {
    for (const dial of [...this.pendingDials.values()]) {
      this.settleDial(dial, { ok: false, status: 503, reason });
    }
    for (const proxy of [...this.liveProxies]) {
      this.liveProxies.delete(proxy);
      safeClose(proxy.browser, 1000, reason);
      safeClose(proxy.dial, 1000, reason);
    }
  }

  private settleDial(dial: PendingWsDial, outcome: WsDialOutcome): void {
    if (!this.pendingDials.delete(dial.dialId)) return;
    clearTimeout(dial.timer);
    dial.unlisten();
    dial.resolve(outcome);
  }
}
