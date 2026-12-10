// Deus Preview Relay — dedicated Cloudflare Worker for streaming remote localhost previews.
//
// Routing priority (critical!):
// 1. Recognized preview hostnames (`<port>-<machineId>-<key>.<PREVIEW_HOST_SUFFIX>`) ALWAYS
//    proxy directly to PreviewDO(machineId) — even if the local app itself serves `/health`
//    or `/api/preview/...`!
// 2. Relay control routes (`/health`, `/api/preview/:machineId/tunnel`,
//    `/api/preview/:machineId/ws-dial/:dialId`) match ONLY on non-preview hostnames.

import { Hono } from "hono";
import {
  DEFAULT_PREVIEW_HOST_SUFFIX,
  parsePreviewHost,
} from "../../../shared/types/preview-tunnel";
import { previewErrorResponse } from "./error-page";
import {
  PREVIEW_ADMISSION_HEADER,
  PREVIEW_KEY_HEADER,
  PREVIEW_ORIGIN_HEADER,
  PREVIEW_PATH_HEADER,
  PREVIEW_PORT_HEADER,
} from "./headers";
import { MACHINE_ID, TicketError, tokenFromProtocols, verifyHostTicket } from "./tickets";
import type { Bindings } from "./types";

export { PreviewDO } from "./preview-do";

const app = new Hono<{ Bindings: Bindings }>();

const DIAL_ID_RE = /^[0-9a-f-]{8,64}$/i;

// 1. Wildcard preview host dispatch runs FIRST so a local app's `/health` or `/api/preview/*`
//    is never intercepted by the relay's control routes.
app.use("*", async (c, next) => {
  const hostSuffix = c.env.PREVIEW_HOST_SUFFIX || DEFAULT_PREVIEW_HOST_SUFFIX;
  const rawHost = c.req.header("host") ?? new URL(c.req.url).host;
  const parsed = parsePreviewHost(rawHost, hostSuffix);
  if (!parsed) {
    return next();
  }

  const incomingUrl = new URL(c.req.url);
  const scheme = incomingUrl.protocol === "https:" ? "https" : "http";
  const previewOrigin = `${scheme}://${parsed.host}`;
  const targetPath = `${incomingUrl.pathname}${incomingUrl.search}`;

  const headers = new Headers(c.req.raw.headers);
  headers.set(PREVIEW_PORT_HEADER, String(parsed.port));
  headers.set(PREVIEW_KEY_HEADER, parsed.key);
  headers.set(PREVIEW_ORIGIN_HEADER, previewOrigin);
  headers.set(PREVIEW_PATH_HEADER, targetPath);

  const forwardUrl = new URL("/proxy", incomingUrl.origin);
  const hasBody =
    c.req.raw.body !== null && c.req.raw.method !== "GET" && c.req.raw.method !== "HEAD";
  const forwardReq = new Request(forwardUrl, {
    method: c.req.raw.method,
    headers,
    redirect: "manual",
    ...(hasBody ? { body: c.req.raw.body } : {}),
    signal: c.req.raw.signal,
  });

  const stub = c.env.PREVIEW.get(c.env.PREVIEW.idFromName(parsed.machineId));
  try {
    return await stub.fetch(forwardReq);
  } catch {
    return previewErrorResponse({
      request: c.req.raw,
      status: 503,
      title: "Preview temporarily unavailable",
      detail:
        "The preview relay couldn't reach your computer right now. Try reloading in a moment.",
    });
  }
});

// 2. Relay control routes (control hostname only — preview hostnames were dispatched above).
app.get("/health", (c) =>
  c.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    service: "deus-preview-relay",
  })
);

// Host control tunnel (verified at the edge with Deus Cloud's ES256 host ticket).
app.get("/api/preview/:machineId/tunnel", async (c) => {
  const machineId = c.req.param("machineId");
  if (!MACHINE_ID.test(machineId)) return c.json({ error: "Invalid machine ID" }, 400);
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "Expected a WebSocket upgrade" }, 426);
  }
  const ticket = tokenFromProtocols(c.req.header("sec-websocket-protocol"));
  if (!ticket) return c.json({ error: "Host ticket required" }, 401);

  let admission;
  try {
    admission = await verifyHostTicket(c.env.RELAY_TICKET_JWKS, ticket);
  } catch (error) {
    if (!(error instanceof TicketError)) throw error;
    return c.json({ error: error.message }, 401);
  }
  if (admission.machineId !== machineId) {
    return c.json({ error: "Ticket is for another machine" }, 403);
  }

  const headers = new Headers(c.req.raw.headers);
  headers.set(PREVIEW_ADMISSION_HEADER, JSON.stringify(admission));
  const url = new URL(c.req.url);
  url.pathname = "/tunnel";
  const stub = c.env.PREVIEW.get(c.env.PREVIEW.idFromName(machineId));
  return stub.fetch(new Request(url, { method: "GET", headers }));
});

// Host dial-back WebSocket for splicing one browser WebSocket (e.g. Vite/Next HMR).
app.get("/api/preview/:machineId/ws-dial/:dialId", async (c) => {
  const machineId = c.req.param("machineId");
  const dialId = c.req.param("dialId");
  if (!MACHINE_ID.test(machineId) || !DIAL_ID_RE.test(dialId)) {
    return c.json({ error: "Invalid dial parameters" }, 400);
  }
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "Expected a WebSocket upgrade" }, 426);
  }
  const url = new URL(c.req.url);
  url.pathname = `/ws-dial/${dialId}`;
  const stub = c.env.PREVIEW.get(c.env.PREVIEW.idFromName(machineId));
  return stub.fetch(new Request(url, { method: "GET", headers: c.req.raw.headers }));
});

app.all("*", (c) => {
  if (new URL(c.req.url).pathname === "/") {
    return c.json({ name: "deus-preview-relay", version: "0.1.0" });
  }
  return previewErrorResponse({
    request: c.req.raw,
    status: 404,
    title: "Preview not found",
    detail: "This address doesn't match an active Deus preview.",
  });
});

export default app;
