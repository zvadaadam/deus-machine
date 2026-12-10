// backend/src/services/preview/ws-splice.ts
// Per-WebSocket dial-back splicer for Vite/Next HMR and app WebSockets.
// - Attaches message handler BEFORE "open" so early server-push frames (e.g. Vite HMR's
//   `{ type: "connected" }`) arriving with HTTP 101 are never dropped.
// - Bounds per-message payload (16 MiB), early buffering (256 frames AND 4 MiB), and
//   live send backpressure (8 MiB bufferedAmount) in BOTH forwarding directions.
// - Sends RFC 6455 control ping() every 30s on active dial-back sockets so quiet HMR /
//   LiveView connections survive Cloudflare's ~100s edge idle timeout without touching app frames.

import { WebSocket, type RawData } from "ws";
import {
  MAX_PREVIEW_EARLY_WS_BYTES,
  MAX_PREVIEW_EARLY_WS_FRAMES,
  MAX_PREVIEW_ERROR_CHARS,
  MAX_PREVIEW_WS_MESSAGE_BYTES,
  PREVIEW_PROTOCOL,
  type PreviewHostFrame,
  type PreviewRelayFrame,
} from "@shared/types/preview-tunnel";
import { rewriteRequestHeaders } from "./headers";

const WS_CONNECT_TIMEOUT_MS = 8_000;
const WS_KEEPALIVE_PING_MS = 30_000;
const MAX_WS_BUFFERED_BYTES = 8 * 1024 * 1024;

export interface PreviewWsHost {
  sendJson: (frame: PreviewHostFrame) => void;
  isPortAllowed: (port: number) => boolean;
  dialBackBaseUrl: () => string;
  onActivity: (port: number) => void;
  onDialFailed?: (port: number, reason: string) => void;
  onError?: (port: number, reason: string) => void;
}

function rawDataByteLength(data: RawData): number {
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) return data.reduce((sum, buf) => sum + buf.byteLength, 0);
  return data.byteLength;
}

function safeCloseCode(code: number | undefined): number {
  if (code === 1000) return 1000;
  if (typeof code === "number" && code >= 3000 && code <= 4999) return code;
  return 1000;
}

function safeCloseWs(ws: WebSocket, code = 1000, reason = ""): void {
  try {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(safeCloseCode(code), reason.slice(0, 120));
    }
  } catch {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
  }
}

interface ActiveSplice {
  port: number;
  localWs: WebSocket;
  outbound: WebSocket;
  keepalive: ReturnType<typeof setInterval> | null;
}

export class PreviewWsSplicer {
  private readonly splices = new Set<ActiveSplice>();
  private disposed = false;

  constructor(private readonly host: PreviewWsHost) {}

  async handleDial(frame: Extract<PreviewRelayFrame, { type: "ws_dial" }>): Promise<void> {
    if (this.disposed) return;
    if (!this.host.isPortAllowed(frame.port)) {
      this.host.sendJson({
        type: "ws_dial_failed",
        dialId: frame.dialId,
        status: 404,
        reason: `Port ${frame.port} is not shared for preview`,
      });
      return;
    }
    this.host.onActivity(frame.port);

    const reqHeaders = rewriteRequestHeaders(frame.headers, frame.port, frame.previewOrigin);
    // `ws` handles Sec-WebSocket-Protocol via the protocols argument, not headers.
    delete reqHeaders["sec-websocket-protocol"];
    const wsPath = frame.path.startsWith("/") ? frame.path : `/${frame.path}`;

    const earlyFrames: Array<{ data: RawData; isBinary: boolean }> = [];
    let earlyBytes = 0;
    let earlyClose: { code: number; reason: string } | null = null;
    let dialWs: WebSocket | null = null;
    let localWs: WebSocket;

    const failSplice = (code: number, reason: string) => {
      this.host.onError?.(frame.port, reason);
      safeCloseWs(localWs, code, reason);
      if (dialWs) safeCloseWs(dialWs, code, reason);
      else earlyClose = { code, reason };
    };

    try {
      localWs = await this.openLocalWebSocket(
        frame.port,
        wsPath,
        frame.protocols,
        reqHeaders,
        (data, isBinary) => {
          this.host.onActivity(frame.port);
          const bytes = rawDataByteLength(data);
          if (bytes > MAX_PREVIEW_WS_MESSAGE_BYTES) {
            failSplice(1000, "WebSocket message exceeded size limit");
            return;
          }
          if (dialWs && dialWs.readyState === WebSocket.OPEN) {
            if (dialWs.bufferedAmount + bytes > MAX_WS_BUFFERED_BYTES) {
              failSplice(1000, "Preview WebSocket backpressure limit exceeded");
              return;
            }
            try {
              dialWs.send(data, { binary: isBinary });
            } catch {
              failSplice(1000, "Preview WebSocket send failed");
            }
            return;
          }
          if (
            earlyFrames.length >= MAX_PREVIEW_EARLY_WS_FRAMES ||
            earlyBytes + bytes > MAX_PREVIEW_EARLY_WS_BYTES
          ) {
            failSplice(1000, "Early WebSocket buffer exceeded");
            return;
          }
          earlyBytes += bytes;
          earlyFrames.push({ data, isBinary });
        },
        (code, reason) => {
          if (dialWs) safeCloseWs(dialWs, code, reason);
          else earlyClose = { code, reason };
        }
      );
    } catch (error) {
      const reason = (error instanceof Error ? error.message : "Local WebSocket refused").slice(
        0,
        MAX_PREVIEW_ERROR_CHARS
      );
      this.host.onDialFailed?.(frame.port, reason);
      this.host.sendJson({
        type: "ws_dial_failed",
        dialId: frame.dialId,
        status: 503,
        reason,
      });
      return;
    }

    if (this.disposed || !this.host.isPortAllowed(frame.port)) {
      safeCloseWs(localWs, 1000, "Preview tunnel closed");
      return;
    }

    const negotiated = localWs.protocol || "";
    const base = this.host.dialBackBaseUrl().replace(/\/+$/, "");
    const dialUrl = `${base}/ws-dial/${encodeURIComponent(frame.dialId)}${
      negotiated ? `?protocol=${encodeURIComponent(negotiated)}` : ""
    }`;

    let outbound: WebSocket;
    try {
      outbound = new WebSocket(dialUrl, [PREVIEW_PROTOCOL, frame.dialSecret], {
        maxPayload: MAX_PREVIEW_WS_MESSAGE_BYTES,
      });
    } catch (error) {
      safeCloseWs(localWs, 1000, "Relay dial-back failed");
      const reason = (error instanceof Error ? error.message : "Relay dial-back failed").slice(
        0,
        MAX_PREVIEW_ERROR_CHARS
      );
      this.host.onDialFailed?.(frame.port, reason);
      this.host.sendJson({
        type: "ws_dial_failed",
        dialId: frame.dialId,
        status: 503,
        reason,
      });
      return;
    }

    const splice: ActiveSplice = {
      port: frame.port,
      localWs,
      outbound,
      keepalive: null,
    };
    this.splices.add(splice);

    const cleanupSplice = () => {
      if (splice.keepalive) {
        clearInterval(splice.keepalive);
        splice.keepalive = null;
      }
      this.splices.delete(splice);
    };

    const dialTimer = setTimeout(() => {
      if (outbound.readyState !== WebSocket.OPEN) {
        this.host.onError?.(frame.port, "Dial-back timed out");
        cleanupSplice();
        outbound.terminate();
        safeCloseWs(localWs, 1000, "Dial-back timed out");
      }
    }, WS_CONNECT_TIMEOUT_MS);

    localWs.once("close", () => {
      if (outbound.readyState === WebSocket.CONNECTING) {
        if (earlyFrames.length === 0) {
          clearTimeout(dialTimer);
          cleanupSplice();
          outbound.terminate();
        }
        // When earlyFrames are buffered, keep dialTimer and splice tracked until outbound
        // opens and flushes earlyFrames + earlyClose (or times out / gets revoked).
        return;
      }
      clearTimeout(dialTimer);
      cleanupSplice();
    });

    outbound.on("open", () => {
      clearTimeout(dialTimer);
      dialWs = outbound;

      // RFC 6455 control ping keeps idle HMR/LiveView connections alive through Cloudflare's edge
      // idle timeout without delivering any frame to browser/app `onmessage` handlers.
      splice.keepalive = setInterval(() => {
        if (outbound.readyState === WebSocket.OPEN) {
          try {
            outbound.ping();
          } catch {
            /* close/error handles teardown */
          }
        }
      }, WS_KEEPALIVE_PING_MS);
      splice.keepalive.unref();

      for (const entry of earlyFrames) {
        const bytes = rawDataByteLength(entry.data);
        if (outbound.bufferedAmount + bytes > MAX_WS_BUFFERED_BYTES) {
          cleanupSplice();
          safeCloseWs(outbound, 1000, "Preview WebSocket backpressure limit exceeded");
          safeCloseWs(localWs, 1000, "Preview WebSocket backpressure limit exceeded");
          break;
        }
        try {
          outbound.send(entry.data, { binary: entry.isBinary });
        } catch {
          break;
        }
      }
      earlyFrames.length = 0;
      earlyBytes = 0;

      if (earlyClose) {
        cleanupSplice();
        safeCloseWs(outbound, earlyClose.code, earlyClose.reason);
      }
    });

    outbound.on("message", (data, isBinary) => {
      this.host.onActivity(frame.port);
      if (localWs.readyState !== WebSocket.OPEN) return;
      const bytes = rawDataByteLength(data);
      if (
        bytes > MAX_PREVIEW_WS_MESSAGE_BYTES ||
        localWs.bufferedAmount + bytes > MAX_WS_BUFFERED_BYTES
      ) {
        this.host.onError?.(frame.port, "Preview WebSocket backpressure limit exceeded");
        cleanupSplice();
        safeCloseWs(outbound, 1000, "Preview WebSocket backpressure limit exceeded");
        safeCloseWs(localWs, 1000, "Preview WebSocket backpressure limit exceeded");
        return;
      }
      try {
        localWs.send(data, { binary: isBinary });
      } catch {
        cleanupSplice();
        safeCloseWs(outbound, 1000);
        safeCloseWs(localWs, 1000);
      }
    });

    outbound.on("close", (code, reasonBuf) => {
      clearTimeout(dialTimer);
      cleanupSplice();
      safeCloseWs(localWs, code, reasonBuf.toString());
    });

    outbound.on("error", () => {
      clearTimeout(dialTimer);
      cleanupSplice();
      safeCloseWs(localWs, 1000, "Relay dial-back failed");
    });
  }

  revokePort(port: number): void {
    for (const splice of [...this.splices]) {
      if (splice.port === port) {
        if (splice.keepalive) {
          clearInterval(splice.keepalive);
          splice.keepalive = null;
        }
        this.splices.delete(splice);
        safeCloseWs(splice.localWs, 1000, "Preview closed");
        safeCloseWs(splice.outbound, 1000, "Preview closed");
      }
    }
  }

  hasActivePort(port: number): boolean {
    for (const splice of this.splices) {
      if (splice.port === port) return true;
    }
    return false;
  }

  activeSpliceCount(): number {
    return this.splices.size;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const splice of [...this.splices]) {
      if (splice.keepalive) {
        clearInterval(splice.keepalive);
        splice.keepalive = null;
      }
      safeCloseWs(splice.localWs, 1000, "Preview tunnel closed");
      safeCloseWs(splice.outbound, 1000, "Preview tunnel closed");
    }
    this.splices.clear();
  }

  private openLocalWebSocket(
    port: number,
    path: string,
    protocols: string[],
    headers: Record<string, string | string[]>,
    onMessage: (data: RawData, isBinary: boolean) => void,
    onClosed: (code: number, reason: string) => void
  ): Promise<WebSocket> {
    const attempt = (host: "127.0.0.1" | "::1", fallback: boolean): Promise<WebSocket> =>
      new Promise((resolve, reject) => {
        const urlHost = host === "::1" ? "[::1]" : host;
        let ws: WebSocket;
        try {
          ws = new WebSocket(`ws://${urlHost}:${port}${path}`, protocols, {
            headers: headers as Record<string, string>,
            maxPayload: MAX_PREVIEW_WS_MESSAGE_BYTES,
          });
        } catch (error) {
          reject(error instanceof Error ? error : new Error("Invalid WebSocket request"));
          return;
        }
        let opened = false;
        let settled = false;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve(ws);
        };
        const timer = setTimeout(() => {
          ws.terminate();
          finish(new Error(`Timed out opening WebSocket on localhost:${port}`));
        }, WS_CONNECT_TIMEOUT_MS);

        // Attach message handler BEFORE "open" so early server-push frames
        // (e.g. Vite HMR's `{ type: "connected" }`) arriving with 101 are never lost.
        ws.on("message", (data, isBinary) => {
          onMessage(data, isBinary);
        });
        ws.once("open", () => {
          opened = true;
          ws.on("close", (code, reasonBuf) => onClosed(code, reasonBuf.toString()));
          finish();
        });
        ws.on("error", (err: NodeJS.ErrnoException) => {
          if (opened) {
            onClosed(1000, "Local WebSocket error");
            return;
          }
          if (settled) return;
          ws.terminate();
          if (fallback && (err.code === "ECONNREFUSED" || err.code === "EHOSTUNREACH")) {
            settled = true;
            clearTimeout(timer);
            attempt("::1", false).then(resolve, reject);
            return;
          }
          finish(err);
        });
      });

    return attempt("127.0.0.1", true);
  }
}
