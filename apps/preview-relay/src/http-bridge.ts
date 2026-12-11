// Streaming HTTP multiplexing bridge inside PreviewDO.
// Multiplexes up to 64 concurrent HTTP streams (+ 256 queued waiters) over one
// host WebSocket using shared/tunnel.ts 256 KiB chunks + 1 MiB credit windows
// in both directions and TransformStream with encodeBody: "manual".

import {
  createReceiverWindow,
  createSenderWindow,
  decodeChunk,
  DEFAULT_WINDOW_BYTES,
  encodeChunk,
  MAX_CHUNK_BYTES,
} from "../../../shared/tunnel";
import {
  MAX_PREVIEW_HEADER_NAME,
  MAX_PREVIEW_HEADER_VALUE,
  MAX_PREVIEW_HEADERS,
  MAX_PREVIEW_REQUEST_BODY_BYTES,
  type HeaderTuple,
} from "../../../shared/types/preview-tunnel";
import { previewErrorResponse } from "./error-page";
import { buildResponseHeaders, filterRequestHeaders } from "./headers";
import type { HostConnection, HostSender } from "./types";

const MAX_HTTP_STREAMS = 64;
const MAX_HTTP_WAITERS = 256;
const HEAD_TIMEOUT_MS = 30_000;
const BODY_IDLE_TIMEOUT_MS = 120_000;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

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
    reqReader: ReadableStreamDefaultReader<Uint8Array> | null;
    reqAborted: boolean;
    body?: {
      writer: WritableStreamDefaultWriter<Uint8Array>;
    };
    ending: boolean;
  };
}

export class PreviewHttpBridge {
  private readonly live = new Map<number, HttpStream>();
  private readonly waiting = new Set<HttpStream>();
  private nextStreamId = crypto.getRandomValues(new Uint32Array(1))[0];

  constructor(private readonly sender: HostSender) {}

  handleBrowserHttp(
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
    if (this.waiting.size >= MAX_HTTP_WAITERS) {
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
    if (
      headers.length > MAX_PREVIEW_HEADERS ||
      headers.some(
        ([name, value]) =>
          name.length === 0 ||
          name.length > MAX_PREVIEW_HEADER_NAME ||
          value.length > MAX_PREVIEW_HEADER_VALUE
      )
    ) {
      return previewErrorResponse({
        request,
        status: 431,
        title: "Request headers too large",
        detail: "This request's headers exceeded the preview relay size limit.",
      });
    }

    return new Promise<Response>((resolve) => {
      const abort = () =>
        this.fail(item, 503, "Request cancelled", "The browser cancelled this preview request.");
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
            this.fail(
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

      if (this.live.size < MAX_HTTP_STREAMS) this.start(item);
      else this.waiting.add(item);
    });
  }

  handleReqCredit(host: HostConnection, streamId: number, bytes: number): void {
    const item = this.live.get(streamId);
    const stream = item?.stream;
    if (!item || item.host !== host || !stream || stream.reqAborted) return;
    if (!stream.reqWindow.grant(bytes)) {
      this.fail(item, 503, "Protocol error", "Invalid request upload credit.");
      return;
    }
    const wake = stream.reqWake;
    if (wake) {
      stream.reqWake = null;
      wake();
    }
  }

  handleHead(
    host: HostConnection,
    streamId: number,
    status: number,
    rawHeaders: HeaderTuple[]
  ): void {
    const item = this.live.get(streamId);
    const stream = item?.stream;
    if (!item || item.host !== host || !stream || stream.ending) return;
    if (stream.body) {
      this.fail(item, 503, "Protocol error", "Duplicate response headers received.");
      return;
    }
    clearTimeout(item.timer);

    const headers = buildResponseHeaders(rawHeaders);
    if (item.method === "HEAD" || NULL_BODY_STATUSES.has(status)) {
      let response: Response;
      try {
        response = new Response(null, { status, headers });
      } catch {
        this.fail(
          item,
          503,
          "Invalid response",
          `Local server on localhost:${item.port} returned an unsupported HTTP status (${status}).`
        );
        return;
      }
      item.resolve(response);
      this.release(item);
      return;
    }

    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    let response: Response;
    try {
      response = new Response(readable, {
        status,
        headers,
        // Bytes from the Mac already match Content-Encoding; never let workerd double-compress.
        encodeBody: "manual",
      });
    } catch {
      void writable.abort().catch(() => {});
      this.fail(
        item,
        503,
        "Invalid response",
        `Local server on localhost:${item.port} returned an unsupported HTTP status (${status}).`
      );
      return;
    }

    const writer = writable.getWriter();
    stream.body = { writer };
    this.armBodyIdleTimer(item);
    void writer.closed.catch(() => {
      if (item.stream === stream && !stream.ending) {
        this.fail(item, 503, "Client closed", "Browser closed response stream.");
      }
    });
    item.resolve(response);
  }

  private armBodyIdleTimer(item: HttpStream): void {
    clearTimeout(item.timer);
    item.timer = setTimeout(() => {
      if (item.stream) {
        this.fail(
          item,
          504,
          "Response stream stalled",
          `Local server on localhost:${item.port} stopped making progress on this response.`
        );
      }
    }, BODY_IDLE_TIMEOUT_MS);
  }

  handleHostBinary(host: HostConnection, buffer: ArrayBuffer): void {
    const chunk = decodeChunk(new Uint8Array(buffer));
    if (!chunk.ok) return;
    const item = this.live.get(chunk.streamId);
    const stream = item?.stream;
    if (!item || item.host !== host || !stream || stream.ending || !stream.body) return;

    const n = chunk.payload.byteLength;
    if (n === 0 || !stream.resWindow.receive(n)) {
      this.fail(item, 503, "Protocol error", "Response stream overflowed its flow-control window.");
      return;
    }

    this.armBodyIdleTimer(item);
    const copy = new Uint8Array(n);
    copy.set(chunk.payload);
    void stream.body.writer.write(copy).then(
      () => {
        if (item.stream !== stream || stream.ending) return;
        this.armBodyIdleTimer(item);
        if (
          stream.resWindow.consume(n) &&
          !this.sender.sendJson(host, { type: "http_credit", streamId: stream.id, bytes: n })
        ) {
          this.fail(item, 503, "Computer disconnected", "Preview tunnel closed.", false);
        }
      },
      () => {
        if (item.stream === stream && !stream.ending) {
          this.fail(item, 503, "Client closed", "Browser stopped reading response.");
        }
      }
    );
  }

  handleEnd(host: HostConnection, streamId: number, error?: string): void {
    const item = this.live.get(streamId);
    const stream = item?.stream;
    if (!item || item.host !== host || !stream || stream.ending) return;

    if (error !== undefined) {
      if (!stream.body) {
        const isOffline = /ECONNREFUSED|not listening|refused/i.test(error);
        const hostLabel = host.serverName ? ` on ${host.serverName}` : "";
        this.fail(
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
        this.fail(item, 503, "Response interrupted", error, false);
      }
      return;
    }

    if (!stream.body) {
      this.fail(item, 503, "Empty response", "Local server closed before sending headers.", false);
      return;
    }

    stream.ending = true;
    void stream.body.writer.close().then(
      () => this.release(item),
      () => this.release(item)
    );
  }

  revokeWhere(
    host: HostConnection,
    stillGranted: (port: number, grantKey: string) => boolean
  ): void {
    for (const item of [...this.waiting]) {
      if (item.host === host && !stillGranted(item.port, item.grantKey)) {
        this.fail(
          item,
          404,
          "Preview closed",
          "This preview link was closed on your computer.",
          false
        );
      }
    }
    for (const item of [...this.live.values()]) {
      if (item.host === host && !stillGranted(item.port, item.grantKey)) {
        this.fail(
          item,
          404,
          "Preview closed",
          "This preview link was closed on your computer.",
          true
        );
      }
    }
  }

  teardownHost(host: HostConnection, reason: string): void {
    for (const item of [...this.waiting]) {
      if (item.host === host) {
        this.fail(item, 503, "Preview disconnected", reason, false);
      }
    }
    for (const item of [...this.live.values()]) {
      if (item.host === host) {
        this.fail(item, 503, "Preview disconnected", reason, false);
      }
    }
  }

  private start(item: HttpStream): void {
    while (this.live.has(this.nextStreamId)) {
      this.nextStreamId = (this.nextStreamId + 1) >>> 0;
    }
    const id = this.nextStreamId;
    this.nextStreamId = (id + 1) >>> 0;
    item.stream = {
      id,
      resWindow: createReceiverWindow(DEFAULT_WINDOW_BYTES),
      reqWindow: createSenderWindow(DEFAULT_WINDOW_BYTES),
      reqWake: null,
      reqReader: null,
      reqAborted: false,
      ending: false,
    };
    this.live.set(id, item);

    const sent = this.sender.sendJson(item.host, {
      type: "http_open",
      streamId: id,
      port: item.port,
      method: item.method,
      path: item.path,
      previewOrigin: item.previewOrigin,
      headers: item.headers,
      hasBody: item.hasBody,
      credit: DEFAULT_WINDOW_BYTES,
    });
    if (!sent) {
      this.fail(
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
    stream.reqReader = reader;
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
            this.fail(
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
          if (!this.sender.sendBinary(item.host, encodeChunk(stream.id, chunk))) {
            this.fail(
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
        this.sender.sendJson(item.host, { type: "http_req_end", streamId: stream.id });
      }
    } catch {
      if (!stream.reqAborted && item.stream === stream) {
        this.fail(
          item,
          503,
          "Request stream interrupted",
          "The request body stream ended unexpectedly."
        );
      }
    } finally {
      if (stream.reqReader === reader) stream.reqReader = null;
      reader.releaseLock();
    }
  }

  private fail(
    item: HttpStream,
    status: 400 | 404 | 413 | 429 | 503 | 504,
    title: string,
    detail: string,
    cancelHost = true
  ): void {
    const stream = item.stream;
    if (!stream && !this.waiting.has(item)) return;
    if (stream) {
      stream.reqAborted = true;
      stream.ending = true;
      const wake = stream.reqWake;
      if (wake) {
        stream.reqWake = null;
        wake();
      }
      if (cancelHost) {
        this.sender.sendJson(item.host, { type: "http_cancel", streamId: stream.id });
      }
    }
    if (stream?.body) {
      void stream.body.writer.abort(new Error(detail)).catch(() => {});
    } else {
      item.resolve(previewErrorResponse({ request: item.request, status, title, detail }));
    }
    this.release(item);
  }

  private release(item: HttpStream): void {
    clearTimeout(item.timer);
    item.unlisten();
    if (!item.stream) {
      this.waiting.delete(item);
      return;
    }
    item.stream.reqAborted = true;
    const reader = item.stream.reqReader;
    if (reader) {
      item.stream.reqReader = null;
      void reader.cancel().catch(() => {});
    }
    const wake = item.stream.reqWake;
    if (wake) {
      item.stream.reqWake = null;
      wake();
    }
    this.live.delete(item.stream.id);
    item.stream = undefined;

    const next = this.waiting.values().next().value;
    if (next) {
      this.waiting.delete(next);
      this.start(next);
    }
  }
}
