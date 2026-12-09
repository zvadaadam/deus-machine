// PreviewDO — one Durable Object per machineId, dedicated exclusively to
// streaming localhost HTTP + WebSocket (HMR) previews.
//
// Design choices (informed by Deus file-streams, Paradev WS splicing, and T3 Code):
// - Separate DO & Worker from RelayDO so preview traffic/deploys never touch q: chat tunnels.
// - No setWebSocketAutoResponse so spliced app WebSockets carrying "ping" are never hijacked.
// - HTTP streams multiplex over 1 on-demand host preview WS using shared/tunnel.ts credit windows
//   and TransformStream (supports SSE, Next.js RSC, chunked responses, POST uploads, 204/304).
// - App WebSockets (Vite/Next HMR) use Paradev-style per-WS dial-back splicing with native
//   Sec-WebSocket-Protocol echoing and early-frame buffering.

import { DurableObject } from "cloudflare:workers";
import {
  createReceiverWindow,
  createSenderWindow,
  decodeChunk,
  DEFAULT_WINDOW_BYTES,
  encodeChunk,
  MAX_CHUNK_BYTES,
} from "../../../shared/tunnel";
import {
  MAX_PREVIEW_REQUEST_BODY_BYTES,
  PREVIEW_PROTOCOL,
  type HeaderTuple,
  type PreviewRelayFrame,
} from "../../../shared/types/preview-tunnel";
import { previewErrorResponse, PREVIEW_SECURITY_HEADERS } from "./error-page";
import { previewHostFrameSchema } from "./schemas";
import {
  admissionSchema,
  constantTimeEqual,
  tokenFromProtocols,
  type HostAdmission,
} from "./tickets";
import type { Bindings } from "./types";

export const PREVIEW_ADMISSION_HEADER = "x-deus-preview-admission";
export const PREVIEW_PORT_HEADER = "x-deus-preview-port";
export const PREVIEW_KEY_HEADER = "x-deus-preview-key";
export const PREVIEW_ORIGIN_HEADER = "x-deus-preview-origin";
export const PREVIEW_PATH_HEADER = "x-deus-preview-path";

const MAX_HTTP_STREAMS = 64;
const MAX_HTTP_WAITERS = 256;
const HEAD_TIMEOUT_MS = 30_000;
const MAX_WS_DIALS = 16;
const MAX_WS_PROXIES = 32;
const WS_DIAL_TIMEOUT_MS = 10_000;
const MAX_EARLY_FRAMES = 256;
const TICKET_PREFIX = "ticket:";

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

const STRIPPED_REQ_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-accept",
  PREVIEW_ADMISSION_HEADER,
  PREVIEW_PORT_HEADER,
  PREVIEW_KEY_HEADER,
  PREVIEW_ORIGIN_HEADER,
  PREVIEW_PATH_HEADER,
]);

const STRIPPED_RES_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

interface HostConnection {
  ws: WebSocket;
  accountId: string;
  serverName: string | null;
  retired: boolean;
  grants: Map<number, string>;
}

interface HttpStream {
  host: HostConnection;
  request: Request;
  port: number;
  grantKey: string;
  method: string;
  path: string;
  previewOrigin: string;
  headers: HeaderTuple[];
  hasBody: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (response: Response) => void;
  unlisten: () => void;
  stream?: {
    id: number;
    resWindow: ReturnType<typeof createReceiverWindow>;
    reqWindow: ReturnType<typeof createSenderWindow>;
    reqWake: (() => void) | null;
    reqAborted: boolean;
    body?: {
      writer: WritableStreamDefaultWriter<Uint8Array>;
      closing: boolean;
    };
    ending: boolean;
  };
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
      attachBrowser: (browserServer: WebSocket) => void;
    }
  | { ok: false; status: 404 | 503 | 504; reason: string };

interface LiveWsProxy {
  port: number;
  grantKey: string;
  host: HostConnection;
  browser: WebSocket;
  dial: WebSocket;
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let out = "";
  for (const b of buf) out += b.toString(16).padStart(2, "0");
  return out;
}

function safeCloseCode(code: number | undefined): number {
  if (code === 1000) return 1000;
  if (typeof code === "number" && code >= 3000 && code <= 4999) return code;
  return 1000;
}

function safeClose(ws: WebSocket, code = 1000, reason = ""): void {
  try {
    ws.close(safeCloseCode(code), reason.slice(0, 120));
  } catch {
    /* already closed */
  }
}

function filterRequestHeaders(headers: Headers): HeaderTuple[] {
  const out: HeaderTuple[] = [];
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      STRIPPED_REQ_HEADERS.has(lower) ||
      lower.startsWith("cf-") ||
      lower.startsWith("x-forwarded-")
    ) {
      return;
    }
    out.push([key, value]);
  });
  return out;
}

function buildResponseHeaders(tuples: HeaderTuple[]): Headers {
  const headers = new Headers();
  for (const [name, value] of tuples) {
    if (STRIPPED_RES_HEADERS.has(name.toLowerCase())) continue;
    try {
      headers.append(name, value);
    } catch {
      // Ignore any invalid header returned by an eccentric local dev server.
    }
  }
  for (const [k, v] of Object.entries(PREVIEW_SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return headers;
}

export class PreviewDO extends DurableObject<Bindings> {
  private host: HostConnection | null = null;
  private readonly liveHttp = new Map<number, HttpStream>();
  private readonly waitingHttp = new Set<HttpStream>();
  private readonly pendingDials = new Map<string, PendingWsDial>();
  private readonly liveWsProxies = new Set<LiveWsProxy>();
  private nextStreamId = crypto.getRandomValues(new Uint32Array(1))[0];

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/tunnel") {
      return this.handleHostTunnel(request);
    }
    if (url.pathname.startsWith("/ws-dial/")) {
      const dialId = url.pathname.slice("/ws-dial/".length);
      return this.handleWsDialBack(request, dialId, url.searchParams.get("protocol"));
    }
    if (url.pathname === "/proxy") {
      return this.handleProxyRequest(request);
    }
    return new Response("Not found", { status: 404 });
  }

  // ---- Host control tunnel admission & lifecycle ----

  private async handleHostTunnel(request: Request): Promise<Response> {
    const raw = request.headers.get(PREVIEW_ADMISSION_HEADER);
    if (!raw) return new Response("Missing admission", { status: 401 });
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return new Response("Invalid admission", { status: 401 });
    }
    const check = admissionSchema.safeParse(parsed);
    if (!check.success) return new Response("Invalid admission", { status: 401 });
    const admission: HostAdmission = check.data;

    const admitted = await this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      // Opportunistically clean expired tickets (bounded by recent host dials).
      const stored = await this.ctx.storage.list<number>({ prefix: TICKET_PREFIX });
      const expired: string[] = [];
      for (const [key, exp] of stored) {
        if (exp <= now) expired.push(key);
      }
      if (expired.length) await this.ctx.storage.delete(expired);

      const owner = await this.ctx.storage.get<string>("owner");
      if (owner && owner !== admission.accountId) {
        return { ok: false as const, status: 403, message: "Machine belongs to another account" };
      }

      const ticketKey = `${TICKET_PREFIX}${admission.ticketId}`;
      if ((await this.ctx.storage.get<number>(ticketKey)) !== undefined) {
        return { ok: false as const, status: 401, message: "Ticket already used" };
      }
      await this.ctx.storage.put(ticketKey, admission.expiresAt);
      if (!owner) await this.ctx.storage.put("owner", admission.accountId);
      return { ok: true as const };
    });

    if (!admitted.ok) {
      return new Response(admitted.message, { status: admitted.status });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const prev = this.host;
    const next: HostConnection = {
      ws: server,
      accountId: admission.accountId,
      serverName: null,
      retired: false,
      grants: new Map(),
    };
    this.host = next;

    if (prev) {
      prev.retired = true;
      this.teardownHostStreams(prev, "Preview tunnel replaced");
      safeClose(prev.ws, 1000, "Replaced by new preview tunnel");
    }

    server.addEventListener("message", (event) => {
      if (next.retired || this.host !== next) return;
      if (typeof event.data === "string") {
        this.handleHostJson(next, event.data);
      } else if (event.data instanceof ArrayBuffer) {
        this.handleHostBinary(next, event.data);
      } else if (ArrayBuffer.isView(event.data)) {
        const view = event.data as ArrayBufferView;
        const copy = new Uint8Array(view.byteLength);
        copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
        this.handleHostBinary(next, copy.buffer);
      }
    });

    const onEnd = () => {
      if (next.retired) return;
      next.retired = true;
      if (this.host === next) this.host = null;
      this.teardownHostStreams(next, "Computer disconnected");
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
    if (host.retired || this.host !== host) return false;
    try {
      host.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private sendHostBinary(host: HostConnection, data: Uint8Array): boolean {
    if (host.retired || this.host !== host) return false;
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
      case "preview_register": {
        if (frame.serverName !== undefined) host.serverName = frame.serverName;
        this.applyGrants(host, frame.grants);
        this.sendHostJson(host, { type: "preview_registered" });
        return;
      }
      case "preview_grants": {
        this.applyGrants(host, frame.grants);
        return;
      }
      case "preview_ping": {
        this.sendHostJson(host, { type: "preview_pong" });
        return;
      }
      case "http_head": {
        this.handleHttpHead(host, frame.streamId, frame.status, frame.headers);
        return;
      }
      case "http_end": {
        this.handleHttpEnd(host, frame.streamId, frame.error);
        return;
      }
      case "http_req_credit": {
        this.handleHttpReqCredit(host, frame.streamId, frame.bytes);
        return;
      }
      case "ws_dial_failed": {
        const dial = this.pendingDials.get(frame.dialId);
        if (!dial || dial.host !== host) return;
        this.settleWsDial(dial, {
          ok: false,
          status: frame.status === 404 ? 404 : 503,
          reason: frame.reason ?? "Local WebSocket server refused connection",
        });
        return;
      }
    }
  }

  private applyGrants(host: HostConnection, list: Array<{ port: number; key: string }>): void {
    const next = new Map<number, string>();
    for (const item of list) next.set(item.port, item.key);
    host.grants = next;

    // Immediately terminate any live streams or spliced WS on revoked or key-rotated ports.
    const stillGranted = (port: number, grantKey: string): boolean => {
      const expected = next.get(port);
      return expected !== undefined && constantTimeEqual(expected, grantKey);
    };
    for (const item of [...this.waitingHttp]) {
      if (item.host === host && !stillGranted(item.port, item.grantKey)) {
        this.failHttp(
          item,
          404,
          "Preview closed",
          "This preview link was closed on your computer.",
          false
        );
      }
    }
    for (const item of [...this.liveHttp.values()]) {
      if (item.host === host && !stillGranted(item.port, item.grantKey)) {
        this.failHttp(
          item,
          404,
          "Preview closed",
          "This preview link was closed on your computer.",
          true
        );
      }
    }
    for (const dial of [...this.pendingDials.values()]) {
      if (dial.host === host && !stillGranted(dial.port, dial.grantKey)) {
        this.settleWsDial(dial, { ok: false, status: 404, reason: "Preview closed" });
      }
    }
    for (const proxy of [...this.liveWsProxies]) {
      if (proxy.host === host && !stillGranted(proxy.port, proxy.grantKey)) {
        this.liveWsProxies.delete(proxy);
        safeClose(proxy.browser, 1000, "Preview closed");
        safeClose(proxy.dial, 1000, "Preview closed");
      }
    }
  }

  private verifyGrant(
    host: HostConnection | null,
    port: number,
    key: string
  ): host is HostConnection {
    if (!host || host.retired) return false;
    const expected = host.grants.get(port);
    return expected !== undefined && constantTimeEqual(expected, key);
  }

  // ---- Incoming browser HTTP & WebSocket proxy ----

  private async handleProxyRequest(request: Request): Promise<Response> {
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
    if (!host || host.retired) {
      return previewErrorResponse({
        request,
        status: 503,
        title: "Preview isn't connected",
        detail: `No active preview tunnel is connected for port ${port}. Reopen the preview from Deus on your computer or phone.`,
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
      return this.handleBrowserWebSocket(request, host, port, key, targetPath, previewOrigin);
    }
    return this.handleBrowserHttp(request, host, port, key, targetPath, previewOrigin);
  }

  // ---- Streaming HTTP over host tunnel ----

  private handleBrowserHttp(
    request: Request,
    host: HostConnection,
    port: number,
    grantKey: string,
    path: string,
    previewOrigin: string
  ): Response | Promise<Response> {
    if (request.signal.aborted) {
      return previewErrorResponse({
        request,
        status: 503,
        title: "Request cancelled",
        detail: "The request was cancelled before it reached your computer.",
      });
    }
    if (this.waitingHttp.size >= MAX_HTTP_WAITERS) {
      return previewErrorResponse({
        request,
        status: 429,
        title: "Too many concurrent requests",
        detail: "This local preview is handling too many requests at once. Try again in a moment.",
      });
    }

    const method = request.method.toUpperCase();
    const hasBody = request.body !== null && method !== "GET" && method !== "HEAD";
    const headers = filterRequestHeaders(request.headers);

    return new Promise<Response>((resolve) => {
      const abort = () =>
        this.failHttp(
          item,
          503,
          "Request cancelled",
          "The browser cancelled this preview request."
        );
      const item: HttpStream = {
        host,
        request,
        port,
        grantKey,
        method,
        path,
        previewOrigin,
        headers,
        hasBody,
        timer: setTimeout(
          () =>
            this.failHttp(
              item,
              504,
              `Port ${port} didn't respond`,
              `Your local server on localhost:${port} took too long to send response headers.`
            ),
          HEAD_TIMEOUT_MS
        ),
        resolve,
        unlisten: () => request.signal.removeEventListener("abort", abort),
      };
      request.signal.addEventListener("abort", abort, { once: true });

      if (this.liveHttp.size < MAX_HTTP_STREAMS) this.startHttp(item);
      else this.waitingHttp.add(item);
    });
  }

  private startHttp(item: HttpStream): void {
    while (this.liveHttp.has(this.nextStreamId)) {
      this.nextStreamId = (this.nextStreamId + 1) >>> 0;
    }
    const id = this.nextStreamId;
    this.nextStreamId = (id + 1) >>> 0;
    item.stream = {
      id,
      resWindow: createReceiverWindow(DEFAULT_WINDOW_BYTES),
      reqWindow: createSenderWindow(DEFAULT_WINDOW_BYTES),
      reqWake: null,
      reqAborted: false,
      ending: false,
    };
    this.liveHttp.set(id, item);

    const sent = this.sendHostJson(item.host, {
      type: "http_open",
      streamId: id,
      port: item.port,
      method: item.method,
      path: item.path,
      previewOrigin: item.previewOrigin,
      headers: item.headers,
      hasBody: item.hasBody,
      credit: DEFAULT_WINDOW_BYTES,
      reqCredit: DEFAULT_WINDOW_BYTES,
    });
    if (!sent) {
      this.failHttp(
        item,
        503,
        "Computer disconnected",
        "The preview tunnel closed before the request could be sent.",
        false
      );
      return;
    }

    if (item.hasBody && item.request.body) {
      void this.pumpRequestBody(item, item.request.body);
    }
  }

  private async pumpRequestBody(item: HttpStream, body: ReadableStream<Uint8Array>): Promise<void> {
    const stream = item.stream;
    if (!stream) return;
    const reader = body.getReader();
    let totalSent = 0;
    try {
      while (!stream.reqAborted && item.stream === stream) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        let offset = 0;
        while (offset < value.byteLength && !stream.reqAborted && item.stream === stream) {
          const sliceLen = Math.min(MAX_CHUNK_BYTES, value.byteLength - offset);
          totalSent += sliceLen;
          if (totalSent > MAX_PREVIEW_REQUEST_BODY_BYTES) {
            this.failHttp(
              item,
              413,
              "Request body too large",
              "Preview uploads are limited to 32 MiB."
            );
            return;
          }

          while (!stream.reqWindow.trySend(sliceLen)) {
            if (stream.reqAborted || item.stream !== stream) return;
            await new Promise<void>((resolve) => {
              stream.reqWake = resolve;
            });
          }

          if (stream.reqAborted || item.stream !== stream) return;
          const chunk = value.subarray(offset, offset + sliceLen);
          if (!this.sendHostBinary(item.host, encodeChunk(stream.id, chunk))) {
            this.failHttp(
              item,
              503,
              "Computer disconnected",
              "The preview tunnel closed while uploading the request body.",
              false
            );
            return;
          }
          offset += sliceLen;
        }
      }

      if (!stream.reqAborted && item.stream === stream) {
        this.sendHostJson(item.host, { type: "http_req_end", streamId: stream.id });
      }
    } catch {
      if (!stream.reqAborted && item.stream === stream) {
        this.failHttp(
          item,
          503,
          "Request stream interrupted",
          "The request body stream ended unexpectedly."
        );
      }
    } finally {
      reader.releaseLock();
    }
  }

  private handleHttpReqCredit(host: HostConnection, streamId: number, bytes: number): void {
    const item = this.liveHttp.get(streamId);
    const stream = item?.stream;
    if (!item || item.host !== host || !stream || stream.reqAborted) return;
    if (!stream.reqWindow.grant(bytes)) {
      this.failHttp(item, 503, "Protocol error", "Invalid request upload credit.");
      return;
    }
    const wake = stream.reqWake;
    if (wake) {
      stream.reqWake = null;
      wake();
    }
  }

  private handleHttpHead(
    host: HostConnection,
    streamId: number,
    status: number,
    rawHeaders: HeaderTuple[]
  ): void {
    const item = this.liveHttp.get(streamId);
    const stream = item?.stream;
    if (!item || item.host !== host || !stream || stream.ending) return;
    if (stream.body) {
      this.failHttp(item, 503, "Protocol error", "Duplicate response headers received.");
      return;
    }
    clearTimeout(item.timer);

    const headers = buildResponseHeaders(rawHeaders);
    if (item.method === "HEAD" || NULL_BODY_STATUSES.has(status)) {
      item.resolve(new Response(null, { status, headers }));
      this.releaseHttp(item);
      return;
    }

    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    stream.body = { writer, closing: false };
    void writer.closed.catch(() => {
      if (item.stream === stream && !stream.ending) {
        this.failHttp(item, 503, "Client closed", "Browser closed response stream.");
      }
    });
    item.resolve(
      new Response(readable, {
        status,
        headers,
        // Bytes from the Mac already match Content-Encoding; never let workerd double-compress.
        encodeBody: "manual",
      })
    );
  }

  private handleHostBinary(host: HostConnection, buffer: ArrayBuffer): void {
    const chunk = decodeChunk(new Uint8Array(buffer));
    if (!chunk.ok) return;
    const item = this.liveHttp.get(chunk.streamId);
    const stream = item?.stream;
    if (!item || item.host !== host || !stream || stream.ending || !stream.body) return;

    const n = chunk.payload.byteLength;
    if (n === 0 || !stream.resWindow.receive(n)) {
      this.failHttp(
        item,
        503,
        "Protocol error",
        "Response stream overflowed its flow-control window."
      );
      return;
    }

    const copy = new Uint8Array(n);
    copy.set(chunk.payload);
    void stream.body.writer.write(copy).then(
      () => {
        if (item.stream !== stream || stream.ending) return;
        if (
          stream.resWindow.consume(n) &&
          !this.sendHostJson(host, { type: "http_credit", streamId: stream.id, bytes: n })
        ) {
          this.failHttp(item, 503, "Computer disconnected", "Preview tunnel closed.", false);
        }
      },
      () => {
        if (item.stream === stream && !stream.ending) {
          this.failHttp(item, 503, "Client closed", "Browser stopped reading response.");
        }
      }
    );
  }

  private handleHttpEnd(host: HostConnection, streamId: number, error?: string): void {
    const item = this.liveHttp.get(streamId);
    const stream = item?.stream;
    if (!item || item.host !== host || !stream || stream.ending) return;

    if (error !== undefined) {
      if (!stream.body) {
        const isOffline = /ECONNREFUSED|not listening|refused/i.test(error);
        const hostLabel = host.serverName ? ` on ${host.serverName}` : "";
        this.failHttp(
          item,
          503,
          isOffline
            ? `Nothing is listening on port ${item.port}`
            : `Preview error on port ${item.port}`,
          isOffline
            ? `Start your dev server on localhost:${item.port}${hostLabel}, then try again.`
            : error,
          false
        );
      } else {
        this.failHttp(item, 503, "Response interrupted", error, false);
      }
      return;
    }

    if (!stream.body) {
      this.failHttp(
        item,
        503,
        "Empty response",
        "Local server closed before sending headers.",
        false
      );
      return;
    }

    stream.ending = true;
    stream.body.closing = true;
    void stream.body.writer.close().then(
      () => this.releaseHttp(item),
      () => this.releaseHttp(item)
    );
  }

  private failHttp(
    item: HttpStream,
    status: 400 | 404 | 413 | 429 | 503 | 504,
    title: string,
    detail: string,
    cancelHost = true
  ): void {
    const stream = item.stream;
    if (!stream && !this.waitingHttp.has(item)) return;
    if (stream) {
      stream.reqAborted = true;
      stream.ending = true;
      const wake = stream.reqWake;
      if (wake) {
        stream.reqWake = null;
        wake();
      }
      if (cancelHost) {
        this.sendHostJson(item.host, { type: "http_cancel", streamId: stream.id });
      }
    }
    if (stream?.body) {
      void stream.body.writer.abort(new Error(detail)).catch(() => {});
    } else {
      item.resolve(previewErrorResponse({ request: item.request, status, title, detail }));
    }
    this.releaseHttp(item);
  }

  private releaseHttp(item: HttpStream): void {
    clearTimeout(item.timer);
    item.unlisten();
    if (!item.stream) {
      this.waitingHttp.delete(item);
      return;
    }
    item.stream.reqAborted = true;
    const wake = item.stream.reqWake;
    if (wake) {
      item.stream.reqWake = null;
      wake();
    }
    this.liveHttp.delete(item.stream.id);
    item.stream = undefined;

    const next = this.waitingHttp.values().next().value;
    if (next) {
      this.waitingHttp.delete(next);
      this.startHttp(next);
    }
  }

  // ---- Per-WS dial-back splicing (Vite/Next HMR & app WebSockets) ----

  private async handleBrowserWebSocket(
    request: Request,
    host: HostConnection,
    port: number,
    grantKey: string,
    path: string,
    previewOrigin: string
  ): Promise<Response> {
    if (
      this.pendingDials.size >= MAX_WS_DIALS ||
      this.pendingDials.size + this.liveWsProxies.size >= MAX_WS_PROXIES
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
        this.settleWsDial(dial, {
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
            this.settleWsDial(dial, {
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

      const sent = this.sendHostJson(host, {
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
        this.settleWsDial(dial, { ok: false, status: 503, reason: "Preview tunnel disconnected" });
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

    const pair = new WebSocketPair();
    const [browserClient, browserServer] = Object.values(pair);
    browserServer.accept();
    outcome.attachBrowser(browserServer);

    return new Response(null, {
      status: 101,
      webSocket: browserClient,
      headers: outcome.negotiatedProtocol
        ? { "Sec-WebSocket-Protocol": outcome.negotiatedProtocol }
        : undefined,
    });
  }

  private handleWsDialBack(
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
    if (dial.host.retired || this.host !== dial.host) {
      this.settleWsDial(dial, { ok: false, status: 503, reason: "Preview tunnel closed" });
      return new Response("Host offline", { status: 503 });
    }

    // Echo negotiated subprotocol only if the browser originally offered it.
    let negotiatedProtocol: string | null = null;
    if (requestedNegotiatedProtocol) {
      if (dial.requestedProtocols.includes(requestedNegotiatedProtocol)) {
        negotiatedProtocol = requestedNegotiatedProtocol;
      }
    }

    const pair = new WebSocketPair();
    const [dialClient, dialServer] = Object.values(pair);
    dialServer.accept();

    const earlyFrames: Array<string | ArrayBuffer> = [];
    let earlyClose: { code: number; reason: string } | null = null;
    let browserSocket: WebSocket | null = null;
    let liveEntry: LiveWsProxy | null = null;

    const cleanup = () => {
      if (liveEntry) {
        this.liveWsProxies.delete(liveEntry);
        liveEntry = null;
      }
    };

    dialServer.addEventListener("message", (event) => {
      const payload = event.data as string | ArrayBuffer;
      if (browserSocket) {
        try {
          browserSocket.send(payload);
        } catch {
          cleanup();
          safeClose(dialServer, 1000);
        }
      } else if (earlyFrames.length < MAX_EARLY_FRAMES) {
        earlyFrames.push(payload);
      }
    });
    dialServer.addEventListener("close", (event) => {
      cleanup();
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

    const attachBrowser = (browserServer: WebSocket) => {
      browserSocket = browserServer;
      liveEntry = {
        port: dial.port,
        grantKey: dial.grantKey,
        host: dial.host,
        browser: browserServer,
        dial: dialServer,
      };
      this.liveWsProxies.add(liveEntry);

      for (const frame of earlyFrames) {
        try {
          browserServer.send(frame);
        } catch {
          break;
        }
      }
      earlyFrames.length = 0;

      if (earlyClose) {
        cleanup();
        safeClose(browserServer, earlyClose.code, earlyClose.reason);
        return;
      }

      browserServer.addEventListener("message", (event) => {
        try {
          dialServer.send(event.data as string | ArrayBuffer);
        } catch {
          cleanup();
          safeClose(browserServer, 1000);
        }
      });
      browserServer.addEventListener("close", (event) => {
        cleanup();
        safeClose(dialServer, event.code, event.reason);
      });
      browserServer.addEventListener("error", () => {
        cleanup();
        safeClose(dialServer, 1000, "Browser error");
      });
    };

    this.settleWsDial(dial, { ok: true, negotiatedProtocol, attachBrowser });

    return new Response(null, {
      status: 101,
      webSocket: dialClient,
      headers: { "Sec-WebSocket-Protocol": PREVIEW_PROTOCOL },
    });
  }

  private settleWsDial(dial: PendingWsDial, outcome: WsDialOutcome): void {
    if (!this.pendingDials.delete(dial.dialId)) return;
    clearTimeout(dial.timer);
    dial.unlisten();
    dial.resolve(outcome);
  }

  private teardownHostStreams(host: HostConnection, reason: string): void {
    for (const item of [...this.waitingHttp]) {
      if (item.host === host) {
        this.failHttp(item, 503, "Preview disconnected", reason, false);
      }
    }
    for (const item of [...this.liveHttp.values()]) {
      if (item.host === host) {
        this.failHttp(item, 503, "Preview disconnected", reason, false);
      }
    }
    for (const dial of [...this.pendingDials.values()]) {
      if (dial.host === host) {
        this.settleWsDial(dial, { ok: false, status: 503, reason });
      }
    }
    for (const proxy of [...this.liveWsProxies]) {
      if (proxy.host === host) {
        this.liveWsProxies.delete(proxy);
        safeClose(proxy.browser, 1000, reason);
        safeClose(proxy.dial, 1000, reason);
      }
    }
  }
}
