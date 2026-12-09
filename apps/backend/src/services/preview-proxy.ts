// backend/src/services/preview-proxy.ts
// Local HTTP + WebSocket proxy engine used by preview-tunnel.service.ts.
// - Uses Node http.request directly (never fetch()) so Content-Encoding streams untouched.
// - Dials 127.0.0.1 first and falls back to ::1 on ECONNREFUSED before any HTTP bytes are written.
// - Streams response & request bodies with shared/tunnel.ts credit windows (zero whole-body buffering).
// - Rewrites Host/Origin/Referer/Location/Set-Cookie cleanly for Vite, Next.js, Rails, etc.
// - Splices app WebSockets (Vite/Next HMR) via per-WS dial-back preserving Sec-WebSocket-Protocol.

import http from "node:http";
import net from "node:net";
import { WebSocket, type RawData } from "ws";
import { createSenderWindow, decodeChunk, encodeChunk, MAX_CHUNK_BYTES } from "@shared/tunnel";
import {
  MAX_PREVIEW_REQUEST_BODY_BYTES,
  PREVIEW_PROTOCOL,
  type HeaderTuple,
  type PreviewHostFrame,
  type PreviewRelayFrame,
} from "@shared/types/preview-tunnel";

const LOCAL_CONNECT_TIMEOUT_MS = 5_000;
const STALL_TIMEOUT_MS = 60_000;
const WS_CONNECT_TIMEOUT_MS = 8_000;
const MAX_EARLY_WS_FRAMES = 256;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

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

function normalizeOrigin(origin: string): string {
  return origin.replace(/\/+$/, "").toLowerCase();
}

/** Rewrite browser request headers for localhost:<port> (fixes Vite 6+ Host & Next.js Origin checks). */
export function rewriteRequestHeaders(
  headers: HeaderTuple[],
  port: number,
  previewOrigin: string
): Record<string, string | string[]> {
  const normalizedPreview = normalizeOrigin(previewOrigin);
  const localOrigin = `http://localhost:${port}`;
  const out: Record<string, string | string[]> = {};

  for (const [rawName, rawValue] of headers) {
    const lower = rawName.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower === "host") continue;

    let value = rawValue;
    if (lower === "origin" && normalizeOrigin(rawValue) === normalizedPreview) {
      value = localOrigin;
    } else if (lower === "referer") {
      const lowerRef = rawValue.toLowerCase();
      if (lowerRef === normalizedPreview || lowerRef.startsWith(`${normalizedPreview}/`)) {
        value = `${localOrigin}${rawValue.slice(normalizedPreview.length)}`;
      }
    }

    const existing = out[lower];
    if (existing === undefined) out[lower] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else out[lower] = [existing, value];
  }

  out.host = `localhost:${port}`;
  return out;
}

function rewriteSetCookie(cookie: string, isHttps: boolean): string {
  // Strip any Domain=... attribute so the cookie stays host-only on the preview subdomain.
  let rewritten = cookie.replace(/;\s*domain\s*=\s*[^;]*/gi, "");
  if (isHttps && !/;\s*secure\b/i.test(rewritten)) {
    rewritten += "; Secure";
  }
  return rewritten;
}

function rewriteLocation(location: string, port: number, previewOrigin: string): string {
  const re = new RegExp(
    `^https?://(?:localhost|127\\.0\\.0\\.1|\\[::1\\]):${port}(?=[/?#]|$)`,
    "i"
  );
  if (!re.test(location)) return location;
  return location.replace(re, previewOrigin.replace(/\/+$/, ""));
}

/** Rewrite localhost response rawHeaders for the preview subdomain, preserving duplicate Set-Cookie headers. */
export function rewriteResponseHeaders(
  rawHeaders: string[],
  port: number,
  previewOrigin: string
): HeaderTuple[] {
  const isHttps = previewOrigin.toLowerCase().startsWith("https://");
  const out: HeaderTuple[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!;
    const value = rawHeaders[i + 1]!;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;

    if (lower === "set-cookie") {
      out.push([name, rewriteSetCookie(value, isHttps)]);
    } else if (lower === "location") {
      out.push([name, rewriteLocation(value, port, previewOrigin)]);
    } else {
      out.push([name, value]);
    }
  }
  return out;
}

/**
 * Connect TCP to 127.0.0.1:<port>, transparently falling back to ::1:<port> on ECONNREFUSED.
 * Used as http.request's `createConnection` so even POST requests retry IPv6 cleanly before
 * any HTTP bytes are sent on the socket.
 */
function connectLoopback(port: number, cb: (err: Error | null, socket?: net.Socket) => void): void {
  let settled = false;
  let current: net.Socket | null = null;
  const finish = (err: Error | null, socket?: net.Socket) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    cb(err, socket);
  };
  const timer = setTimeout(() => {
    current?.destroy();
    finish(new Error(`Timed out connecting to localhost:${port}`));
  }, LOCAL_CONNECT_TIMEOUT_MS);

  const attempt = (host: "127.0.0.1" | "::1", fallback: boolean) => {
    const socket = net.createConnection({ host, port });
    current = socket;
    const onConnect = () => {
      socket.removeListener("error", onError);
      finish(null, socket);
    };
    const onError = (err: NodeJS.ErrnoException) => {
      socket.removeListener("connect", onConnect);
      socket.destroy();
      if (fallback && (err.code === "ECONNREFUSED" || err.code === "EHOSTUNREACH")) {
        attempt("::1", false);
        return;
      }
      finish(err);
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
  };

  attempt("127.0.0.1", true);
}

interface ActiveHttpStream {
  id: number;
  port: number;
  req: http.ClientRequest;
  reqBytesReceived: number;
  res: http.IncomingMessage | null;
  resWindow: ReturnType<typeof createSenderWindow>;
  resQueue: Buffer[];
  resEnded: boolean;
  pumping: boolean;
  stallTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

export type PreviewProxyHost = {
  sendJson: (frame: PreviewHostFrame) => void;
  sendBinary: (chunk: Uint8Array) => Promise<void>;
  isPortAllowed: (port: number) => boolean;
  dialBackBaseUrl: () => string;
  onActivity: (port: number) => void;
};

/**
 * Per-tunnel proxy engine handling all HTTP streams and WS dial-backs for one PreviewDO socket.
 * Disposed cleanly whenever the tunnel disconnects or is replaced.
 */
export class PreviewProxyEngine {
  private readonly httpStreams = new Map<number, ActiveHttpStream>();
  private readonly wsSockets = new Map<WebSocket, number>();
  private disposed = false;

  constructor(private readonly host: PreviewProxyHost) {}

  receiveJson(frame: PreviewRelayFrame): void {
    if (this.disposed) return;
    switch (frame.type) {
      case "http_open":
        this.openHttp(frame);
        return;
      case "http_req_end":
        this.endHttpRequest(frame.streamId);
        return;
      case "http_credit":
        this.grantResponseCredit(frame.streamId, frame.bytes);
        return;
      case "http_cancel":
        this.cancelHttp(frame.streamId);
        return;
      case "ws_dial":
        void this.handleWsDial(frame);
        return;
      default:
        return;
    }
  }

  receiveBinary(raw: Uint8Array): void {
    if (this.disposed) return;
    const chunk = decodeChunk(raw);
    if (!chunk.ok) return;
    const stream = this.httpStreams.get(chunk.streamId);
    if (!stream || stream.closed) return;

    const payload = Buffer.from(
      chunk.payload.buffer,
      chunk.payload.byteOffset,
      chunk.payload.byteLength
    );
    const bytes = payload.byteLength;
    if (bytes === 0) return;
    if (stream.reqBytesReceived + bytes > MAX_PREVIEW_REQUEST_BODY_BYTES) {
      this.finishHttp(stream, "Request body exceeds maximum preview size");
      return;
    }
    stream.reqBytesReceived += bytes;

    try {
      const ok = stream.req.write(payload);
      if (ok) {
        this.host.sendJson({ type: "http_req_credit", streamId: stream.id, bytes });
      } else {
        stream.req.once("drain", () => {
          if (!stream.closed && this.httpStreams.get(stream.id) === stream) {
            this.host.sendJson({ type: "http_req_credit", streamId: stream.id, bytes });
          }
        });
      }
    } catch {
      this.finishHttp(stream, "Local server rejected request body");
    }
  }

  /** Immediately close any in-flight HTTP streams and spliced WebSockets for a revoked port. */
  revokePort(port: number): void {
    for (const stream of [...this.httpStreams.values()]) {
      if (stream.port === port) {
        this.cancelHttp(stream.id);
      }
    }
    for (const [ws, wsPort] of [...this.wsSockets.entries()]) {
      if (wsPort === port) {
        this.wsSockets.delete(ws);
        safeCloseWs(ws, 1000, "Preview closed");
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const stream of [...this.httpStreams.values()]) {
      this.cleanupHttp(stream);
      stream.req.destroy();
    }
    this.httpStreams.clear();
    for (const ws of [...this.wsSockets.keys()]) {
      safeCloseWs(ws, 1000, "Preview tunnel closed");
    }
    this.wsSockets.clear();
  }

  // ---- HTTP proxy ----

  private openHttp(frame: Extract<PreviewRelayFrame, { type: "http_open" }>): void {
    if (!this.host.isPortAllowed(frame.port)) {
      this.host.sendJson({
        type: "http_end",
        streamId: frame.streamId,
        error: `Port ${frame.port} is not shared for preview`,
      });
      return;
    }
    if (this.httpStreams.has(frame.streamId)) {
      this.cancelHttp(frame.streamId);
    }
    this.host.onActivity(frame.port);

    const headers = rewriteRequestHeaders(frame.headers, frame.port, frame.previewOrigin);
    const req = http.request({
      host: "127.0.0.1",
      port: frame.port,
      method: frame.method,
      path: frame.path.startsWith("/") ? frame.path : `/${frame.path}`,
      headers,
      createConnection: (_opts, onCreate) => {
        connectLoopback(frame.port, (err, socket) => {
          onCreate(err, socket as net.Socket);
        });
        // Node accepts async `onCreate` callback and ignores undefined return.
        return undefined as unknown as net.Socket;
      },
    });

    const stream: ActiveHttpStream = {
      id: frame.streamId,
      port: frame.port,
      req,
      reqBytesReceived: 0,
      res: null,
      resWindow: createSenderWindow(frame.credit),
      resQueue: [],
      resEnded: false,
      pumping: false,
      stallTimer: null,
      closed: false,
    };
    this.httpStreams.set(frame.streamId, stream);

    req.on("response", (res) => {
      if (stream.closed || this.httpStreams.get(stream.id) !== stream) {
        res.destroy();
        return;
      }
      stream.res = res;
      const responseHeaders = rewriteResponseHeaders(
        res.rawHeaders,
        frame.port,
        frame.previewOrigin
      );
      this.host.sendJson({
        type: "http_head",
        streamId: stream.id,
        status: res.statusCode ?? 200,
        headers: responseHeaders,
      });

      res.on("data", (buf: Buffer) => {
        if (stream.closed || this.httpStreams.get(stream.id) !== stream) return;
        for (let offset = 0; offset < buf.length; offset += MAX_CHUNK_BYTES) {
          stream.resQueue.push(
            buf.subarray(offset, Math.min(buf.length, offset + MAX_CHUNK_BYTES))
          );
        }
        res.pause();
        this.schedulePump(stream);
      });

      res.on("end", () => {
        if (stream.closed || this.httpStreams.get(stream.id) !== stream) return;
        stream.resEnded = true;
        this.schedulePump(stream);
      });

      res.on("error", (err) => {
        if (stream.closed || this.httpStreams.get(stream.id) !== stream) return;
        this.finishHttp(stream, err.message || "Local response stream failed");
      });
    });

    req.on("error", (err: NodeJS.ErrnoException) => {
      if (stream.closed || this.httpStreams.get(stream.id) !== stream) return;
      const message =
        err.code === "ECONNREFUSED"
          ? `ECONNREFUSED localhost:${frame.port}`
          : err.message || `Failed to reach localhost:${frame.port}`;
      this.finishHttp(stream, message);
    });

    if (!frame.hasBody) {
      req.end();
    }
  }

  private endHttpRequest(streamId: number): void {
    const stream = this.httpStreams.get(streamId);
    if (!stream || stream.closed) return;
    try {
      stream.req.end();
    } catch {
      /* already ended or destroyed */
    }
  }

  private grantResponseCredit(streamId: number, bytes: number): void {
    const stream = this.httpStreams.get(streamId);
    if (!stream || stream.closed) return;
    if (!stream.resWindow.grant(bytes)) {
      this.finishHttp(stream, "Invalid response credit");
      return;
    }
    this.clearStallTimer(stream);
    this.schedulePump(stream);
  }

  private schedulePump(stream: ActiveHttpStream): void {
    if (stream.pumping || stream.closed) return;
    stream.pumping = true;
    setImmediate(() => void this.pumpResponse(stream));
  }

  private async pumpResponse(stream: ActiveHttpStream): Promise<void> {
    try {
      while (!stream.closed && this.httpStreams.get(stream.id) === stream) {
        const next = stream.resQueue[0];
        if (!next) {
          if (stream.resEnded) {
            this.finishHttp(stream);
            return;
          }
          // Queue drained: resume upstream socket and make sure no stall timer is armed (SSE-safe).
          this.clearStallTimer(stream);
          stream.res?.resume();
          return;
        }
        if (!stream.resWindow.trySend(next.byteLength)) {
          // Window full with queued data: arm stall timer so a dead consumer can't pin memory forever.
          this.armStallTimer(stream);
          return;
        }
        stream.resQueue.shift();
        this.clearStallTimer(stream);
        await this.host.sendBinary(encodeChunk(stream.id, next));
      }
    } catch {
      if (!stream.closed && this.httpStreams.get(stream.id) === stream) {
        this.finishHttp(stream, "Preview tunnel write failed");
      }
    } finally {
      stream.pumping = false;
    }
  }

  private armStallTimer(stream: ActiveHttpStream): void {
    if (stream.stallTimer || stream.closed) return;
    stream.stallTimer = setTimeout(() => {
      if (!stream.closed && this.httpStreams.get(stream.id) === stream) {
        this.finishHttp(stream, "Response flow-control stalled");
      }
    }, STALL_TIMEOUT_MS);
  }

  private clearStallTimer(stream: ActiveHttpStream): void {
    if (stream.stallTimer) {
      clearTimeout(stream.stallTimer);
      stream.stallTimer = null;
    }
  }

  private cancelHttp(streamId: number): void {
    const stream = this.httpStreams.get(streamId);
    if (!stream) return;
    this.cleanupHttp(stream);
    stream.req.destroy();
    stream.res?.destroy();
  }

  private finishHttp(stream: ActiveHttpStream, error?: string): void {
    if (stream.closed) return;
    this.cleanupHttp(stream);
    if (error !== undefined) {
      stream.req.destroy();
      stream.res?.destroy();
    }
    this.host.sendJson({ type: "http_end", streamId: stream.id, ...(error ? { error } : {}) });
  }

  private cleanupHttp(stream: ActiveHttpStream): void {
    stream.closed = true;
    this.clearStallTimer(stream);
    stream.resQueue.length = 0;
    this.httpStreams.delete(stream.id);
  }

  // ---- Per-WS dial-back splicing ----

  private async handleWsDial(
    frame: Extract<PreviewRelayFrame, { type: "ws_dial" }>
  ): Promise<void> {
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
    // ws handles Sec-WebSocket-Protocol via the protocols argument, not headers.
    delete reqHeaders["sec-websocket-protocol"];
    const wsPath = frame.path.startsWith("/") ? frame.path : `/${frame.path}`;

    const earlyFrames: Array<{ data: RawData; isBinary: boolean }> = [];
    let localWs: WebSocket;
    let earlyClose: { code: number; reason: string } | null = null;
    let dialWs: WebSocket | null = null;
    try {
      localWs = await this.openLocalWebSocket(
        frame.port,
        wsPath,
        frame.protocols,
        reqHeaders,
        (data, isBinary) => {
          if (dialWs && dialWs.readyState === WebSocket.OPEN) {
            try {
              dialWs.send(data, { binary: isBinary });
            } catch {
              safeCloseWs(localWs, 1000);
              safeCloseWs(dialWs, 1000);
            }
          } else if (earlyFrames.length < MAX_EARLY_WS_FRAMES) {
            earlyFrames.push({ data, isBinary });
          }
        },
        (code, reason) => {
          this.wsSockets.delete(localWs);
          if (dialWs) safeCloseWs(dialWs, code, reason);
          else earlyClose = { code, reason };
        }
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Local WebSocket refused";
      this.host.sendJson({
        type: "ws_dial_failed",
        dialId: frame.dialId,
        status: 503,
        reason,
      });
      return;
    }

    if (this.disposed) {
      safeCloseWs(localWs, 1000, "Preview tunnel closed");
      return;
    }

    this.wsSockets.set(localWs, frame.port);

    const negotiated = localWs.protocol || "";
    const base = this.host.dialBackBaseUrl().replace(/\/+$/, "");
    const dialUrl = `${base}/ws-dial/${encodeURIComponent(frame.dialId)}${
      negotiated ? `?protocol=${encodeURIComponent(negotiated)}` : ""
    }`;

    const outbound = new WebSocket(dialUrl, [PREVIEW_PROTOCOL, frame.dialSecret]);
    this.wsSockets.set(outbound, frame.port);

    const dialTimer = setTimeout(() => {
      if (outbound.readyState !== WebSocket.OPEN) {
        outbound.terminate();
        safeCloseWs(localWs, 1000, "Dial-back timed out");
      }
    }, WS_CONNECT_TIMEOUT_MS);

    outbound.on("open", () => {
      clearTimeout(dialTimer);
      dialWs = outbound;
      for (const entry of earlyFrames) {
        try {
          outbound.send(entry.data, { binary: entry.isBinary });
        } catch {
          break;
        }
      }
      earlyFrames.length = 0;
      if (earlyClose) {
        safeCloseWs(outbound, earlyClose.code, earlyClose.reason);
      }
    });

    outbound.on("message", (data, isBinary) => {
      if (localWs.readyState === WebSocket.OPEN) {
        try {
          localWs.send(data, { binary: isBinary });
        } catch {
          safeCloseWs(outbound, 1000);
          safeCloseWs(localWs, 1000);
        }
      }
    });

    outbound.on("close", (code, reasonBuf) => {
      clearTimeout(dialTimer);
      this.wsSockets.delete(outbound);
      safeCloseWs(localWs, code, reasonBuf.toString());
    });

    outbound.on("error", () => {
      clearTimeout(dialTimer);
      this.wsSockets.delete(outbound);
      safeCloseWs(localWs, 1000, "Relay dial-back failed");
    });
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
        const ws = new WebSocket(`ws://${urlHost}:${port}${path}`, protocols, {
          headers: headers as Record<string, string>,
        });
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

        // Attach message/close handlers BEFORE "open" so early server-push frames
        // (e.g. Vite HMR's `{ type: "connected" }`) arriving with 101 are never lost.
        ws.on("message", (data, isBinary) => {
          onMessage(data, isBinary);
        });
        ws.once("open", () => {
          opened = true;
          ws.on("close", (code, reasonBuf) => onClosed(code, reasonBuf.toString()));
          ws.on("error", () => onClosed(1000, "Local WebSocket error"));
          finish();
        });
        ws.once("error", (err: NodeJS.ErrnoException) => {
          if (opened) return;
          ws.terminate();
          if (fallback && (err.code === "ECONNREFUSED" || err.code === "EHOSTUNREACH")) {
            attempt("::1", false).then(resolve, reject);
            return;
          }
          finish(err);
        });
      });

    return attempt("127.0.0.1", true);
  }
}
