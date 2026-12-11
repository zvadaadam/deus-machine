// backend/src/services/preview/http-proxy.ts
// Local HTTP proxy engine for one PreviewDO tunnel connection.
// - Uses Node http.request directly (never fetch()) so Content-Encoding streams untouched.
// - Dials 127.0.0.1 first and falls back to ::1 on ECONNREFUSED before any HTTP bytes are written.
// - Streams request & response bodies with shared/tunnel.ts credit windows (zero whole-body buffering).
// - Enforces MAX_PREVIEW_REQUEST_BODY_BYTES defense-in-depth and reports live traffic activity.

import http from "node:http";
import net from "node:net";
import { createSenderWindow, decodeChunk, encodeChunk, MAX_CHUNK_BYTES } from "@shared/tunnel";
import {
  MAX_PREVIEW_ERROR_CHARS,
  MAX_PREVIEW_REQUEST_BODY_BYTES,
  type PreviewHostFrame,
  type PreviewRelayFrame,
} from "@shared/types/preview-tunnel";
import { rewriteRequestHeaders, rewriteResponseHeaders } from "./headers";

const LOCAL_CONNECT_TIMEOUT_MS = 5_000;
const STALL_TIMEOUT_MS = 60_000;

interface ActiveHttpStream {
  id: number;
  port: number;
  req: http.ClientRequest;
  reqBytesReceived: number;
  pendingReqCredit: number;
  drainArmed: boolean;
  res: http.IncomingMessage | null;
  resWindow: ReturnType<typeof createSenderWindow>;
  resQueue: Buffer[];
  resEnded: boolean;
  pumping: boolean;
  stallTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

function clipError(message: string): string {
  return message.slice(0, MAX_PREVIEW_ERROR_CHARS);
}

export interface PreviewHttpHost {
  sendJson: (frame: PreviewHostFrame) => void;
  sendBinary: (chunk: Uint8Array) => Promise<void>;
  isPortAllowed: (port: number) => boolean;
  onActivity: (port: number) => void;
  onError?: (port: number, reason: string) => void;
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

function formatLocalHttpError(port: number, err: NodeJS.ErrnoException): string {
  if (err.code === "ECONNREFUSED") {
    return `ECONNREFUSED localhost:${port}`;
  }
  if (err.code === "HPE_INVALID_CONSTANT" || /Parse Error/i.test(err.message)) {
    return `Local server on localhost:${port} did not speak plain HTTP (if it uses local HTTPS, start it over HTTP for remote preview).`;
  }
  return err.message || `Failed to reach localhost:${port}`;
}

export class PreviewHttpProxy {
  private readonly streams = new Map<number, ActiveHttpStream>();
  private disposed = false;

  constructor(private readonly host: PreviewHttpHost) {}

  open(frame: Extract<PreviewRelayFrame, { type: "http_open" }>): void {
    if (this.disposed) return;
    if (!this.host.isPortAllowed(frame.port)) {
      this.host.sendJson({
        type: "http_end",
        streamId: frame.streamId,
        error: `Port ${frame.port} is not shared for preview`,
      });
      return;
    }
    if (this.streams.has(frame.streamId)) {
      this.cancel(frame.streamId);
    }
    this.host.onActivity(frame.port);

    const headers = rewriteRequestHeaders(frame.headers, frame.port, frame.previewOrigin);
    let req: http.ClientRequest;
    try {
      req = http.request({
        host: "127.0.0.1",
        port: frame.port,
        method: frame.method,
        path: frame.path.startsWith("/") ? frame.path : `/${frame.path}`,
        headers,
        createConnection: (_opts, onCreate) => {
          connectLoopback(frame.port, (err, socket) => {
            onCreate(err, socket as net.Socket);
          });
          return undefined as unknown as net.Socket;
        },
      });
    } catch (err) {
      const msg = clipError(err instanceof Error ? err.message : "Invalid HTTP request");
      this.host.onError?.(frame.port, msg);
      this.host.sendJson({
        type: "http_end",
        streamId: frame.streamId,
        error: msg,
      });
      return;
    }

    const stream: ActiveHttpStream = {
      id: frame.streamId,
      port: frame.port,
      req,
      reqBytesReceived: 0,
      pendingReqCredit: 0,
      drainArmed: false,
      res: null,
      resWindow: createSenderWindow(frame.credit),
      resQueue: [],
      resEnded: false,
      pumping: false,
      stallTimer: null,
      closed: false,
    };
    this.streams.set(frame.streamId, stream);

    req.on("response", (res) => {
      if (stream.closed || this.streams.get(stream.id) !== stream) {
        res.destroy();
        return;
      }
      stream.res = res;
      this.host.onActivity(frame.port);
      let responseHeaders;
      try {
        responseHeaders = rewriteResponseHeaders(res.rawHeaders, frame.port, frame.previewOrigin);
      } catch (err) {
        this.finish(
          stream,
          err instanceof Error ? err.message : "Invalid local response security headers"
        );
        return;
      }
      const statusCode = res.statusCode ?? 200;
      const safeStatus = statusCode >= 200 && statusCode <= 599 ? statusCode : 502;
      this.host.sendJson({
        type: "http_head",
        streamId: stream.id,
        status: safeStatus,
        headers: responseHeaders,
      });

      res.on("data", (buf: Buffer) => {
        if (stream.closed || this.streams.get(stream.id) !== stream) return;
        this.host.onActivity(frame.port);
        for (let offset = 0; offset < buf.length; offset += MAX_CHUNK_BYTES) {
          stream.resQueue.push(
            buf.subarray(offset, Math.min(buf.length, offset + MAX_CHUNK_BYTES))
          );
        }
        res.pause();
        this.schedulePump(stream);
      });

      res.on("end", () => {
        if (stream.closed || this.streams.get(stream.id) !== stream) return;
        stream.resEnded = true;
        this.schedulePump(stream);
      });

      res.on("error", (err) => {
        if (stream.closed || this.streams.get(stream.id) !== stream) return;
        this.finish(stream, err.message || "Local response stream failed");
      });
    });

    req.on("error", (err: NodeJS.ErrnoException) => {
      if (stream.closed || this.streams.get(stream.id) !== stream) return;
      this.finish(stream, formatLocalHttpError(frame.port, err));
    });

    if (!frame.hasBody) {
      req.end();
    }
  }

  receiveBinary(raw: Uint8Array): void {
    if (this.disposed) return;
    const chunk = decodeChunk(raw);
    if (!chunk.ok) return;
    const stream = this.streams.get(chunk.streamId);
    if (!stream || stream.closed) return;

    const payload = Buffer.from(
      chunk.payload.buffer,
      chunk.payload.byteOffset,
      chunk.payload.byteLength
    );
    const bytes = payload.byteLength;
    if (bytes === 0) return;
    if (stream.reqBytesReceived + bytes > MAX_PREVIEW_REQUEST_BODY_BYTES) {
      this.finish(stream, "Request body exceeds maximum preview size");
      return;
    }
    stream.reqBytesReceived += bytes;
    this.host.onActivity(stream.port);

    try {
      const ok = stream.req.write(payload);
      if (ok && stream.pendingReqCredit === 0) {
        this.host.sendJson({ type: "http_req_credit", streamId: stream.id, bytes });
      } else {
        stream.pendingReqCredit += bytes;
        if (!stream.drainArmed) {
          stream.drainArmed = true;
          stream.req.once("drain", () => {
            stream.drainArmed = false;
            const credit = stream.pendingReqCredit;
            stream.pendingReqCredit = 0;
            if (credit > 0 && !stream.closed && this.streams.get(stream.id) === stream) {
              this.host.sendJson({ type: "http_req_credit", streamId: stream.id, bytes: credit });
            }
          });
        }
      }
    } catch {
      this.finish(stream, "Local server rejected request body");
    }
  }

  endRequest(streamId: number): void {
    const stream = this.streams.get(streamId);
    if (!stream || stream.closed) return;
    try {
      stream.req.end();
    } catch {
      /* already ended or destroyed */
    }
  }

  grantResponseCredit(streamId: number, bytes: number): void {
    const stream = this.streams.get(streamId);
    if (!stream || stream.closed) return;
    if (!stream.resWindow.grant(bytes)) {
      this.finish(stream, "Invalid response credit");
      return;
    }
    this.host.onActivity(stream.port);
    this.clearStallTimer(stream);
    this.schedulePump(stream);
  }

  cancel(streamId: number): void {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    this.cleanup(stream);
    stream.req.destroy();
    stream.res?.destroy();
  }

  revokePort(port: number): void {
    for (const stream of [...this.streams.values()]) {
      if (stream.port === port) {
        this.cancel(stream.id);
      }
    }
  }

  hasActivePort(port: number): boolean {
    for (const stream of this.streams.values()) {
      if (!stream.closed && stream.port === port) return true;
    }
    return false;
  }

  activeStreamCount(): number {
    return this.streams.size;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const stream of [...this.streams.values()]) {
      this.cleanup(stream);
      stream.req.destroy();
      stream.res?.destroy();
    }
    this.streams.clear();
  }

  private schedulePump(stream: ActiveHttpStream): void {
    if (stream.pumping || stream.closed) return;
    stream.pumping = true;
    setImmediate(() => void this.pump(stream));
  }

  private async pump(stream: ActiveHttpStream): Promise<void> {
    try {
      while (!stream.closed && this.streams.get(stream.id) === stream) {
        const next = stream.resQueue[0];
        if (!next) {
          if (stream.resEnded) {
            this.finish(stream);
            return;
          }
          // Clear pumping BEFORE resuming so synchronous "data" emission on resume() can schedule again.
          stream.pumping = false;
          this.clearStallTimer(stream);
          stream.res?.resume();
          return;
        }
        if (!stream.resWindow.trySend(next.byteLength)) {
          this.armStallTimer(stream);
          return;
        }
        stream.resQueue.shift();
        this.clearStallTimer(stream);
        await this.host.sendBinary(encodeChunk(stream.id, next));
      }
    } catch {
      if (!stream.closed && this.streams.get(stream.id) === stream) {
        this.finish(stream, "Preview tunnel write failed");
      }
    } finally {
      stream.pumping = false;
    }
  }

  private armStallTimer(stream: ActiveHttpStream): void {
    if (stream.stallTimer || stream.closed) return;
    stream.stallTimer = setTimeout(() => {
      if (!stream.closed && this.streams.get(stream.id) === stream) {
        this.finish(stream, "Response flow-control stalled");
      }
    }, STALL_TIMEOUT_MS);
  }

  private clearStallTimer(stream: ActiveHttpStream): void {
    if (stream.stallTimer) {
      clearTimeout(stream.stallTimer);
      stream.stallTimer = null;
    }
  }

  private finish(stream: ActiveHttpStream, error?: string): void {
    if (stream.closed) return;
    this.cleanup(stream);
    if (error !== undefined) {
      stream.req.destroy();
      stream.res?.destroy();
    } else if (!stream.req.writableEnded) {
      // Response finished early (e.g. 204/401/413 to a streaming POST): abort half-open upload.
      stream.req.destroy();
    }
    const clippedError = error !== undefined ? clipError(error) : undefined;
    if (clippedError !== undefined) {
      this.host.onError?.(stream.port, clippedError);
    }
    this.host.sendJson({
      type: "http_end",
      streamId: stream.id,
      ...(clippedError ? { error: clippedError } : {}),
    });
  }

  private cleanup(stream: ActiveHttpStream): void {
    stream.closed = true;
    this.clearStallTimer(stream);
    stream.resQueue.length = 0;
    this.streams.delete(stream.id);
  }
}
