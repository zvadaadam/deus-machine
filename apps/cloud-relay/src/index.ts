// Deus Cloud Relay — Cloudflare Worker entry point.
// Verifies each socket's Deus Cloud ticket, then routes the upgrade to the
// RelayDO for that machine (one Durable Object per registered computer).

import { Hono } from "hono";
import { fileNotFound } from "./file-streams";
import { FILE_SEGMENT } from "./schemas";
import { ADMISSION_HEADER } from "./relay-do";
import { MACHINE_ID, TicketError, ticketFromProtocols, verifyTicket } from "./tickets";
import type { Bindings } from "./types";

export { RelayDO } from "./relay-do";

const app = new Hono<{ Bindings: Bindings }>();

const ROLE_BY_ENDPOINT = { tunnel: "host", connect: "client", pair: "client" } as const;

const STATUS_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization",
  "Cache-Control": "no-store",
} as const;

function bearerTicket(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const match = authorization.match(/^Bearer\s+(\S+)$/i);
  return match?.[1] || null;
}

function withStatusCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(STATUS_CORS_HEADERS)) headers.set(key, value);
  return new Response(response.body, { status: response.status, headers });
}

app.get("/health", (c) =>
  c.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    service: "deus-relay",
  })
);

app.get("/api/servers/:serverId/files/:routeKey/:handle", async (c) => {
  const { serverId, routeKey, handle } = c.req.param();
  if (!MACHINE_ID.test(serverId) || !FILE_SEGMENT.test(routeKey) || !FILE_SEGMENT.test(handle)) {
    return fileNotFound("invalid file URL");
  }
  const headers = new Headers();
  const range = c.req.header("range");
  if (range !== undefined) headers.set("range", range);
  const url = new URL(`/files/${routeKey}/${handle}`, c.req.url);
  const request = new Request(url, { method: c.req.raw.method, headers, signal: c.req.raw.signal });
  try {
    return await c.env.RELAY.get(c.env.RELAY.idFromName(serverId)).fetch(request);
  } catch {
    return fileNotFound("object unavailable");
  }
});
app.all("/api/servers/:serverId/files/*", () => fileNotFound("invalid file request"));

app.options(
  "/api/servers/:serverId/status",
  () => new Response(null, { status: 204, headers: STATUS_CORS_HEADERS })
);

app.get("/api/servers/:serverId/status", async (c) => {
  const machineId = c.req.param("serverId");
  if (!MACHINE_ID.test(machineId)) {
    return c.json({ error: "Invalid server ID" }, 400, STATUS_CORS_HEADERS);
  }
  const ticket = bearerTicket(c.req.header("authorization"));
  if (!ticket) return c.json({ error: "Account ticket required" }, 401, STATUS_CORS_HEADERS);
  let admission;
  try {
    admission = await verifyTicket(c.env.RELAY_TICKET_JWKS, ticket);
  } catch (error) {
    if (!(error instanceof TicketError)) throw error;
    return c.json({ error: error.message }, 401, STATUS_CORS_HEADERS);
  }
  if (admission.machineId !== machineId || admission.role !== "client") {
    return c.json({ error: "Ticket is for another connection" }, 403, STATUS_CORS_HEADERS);
  }
  const headers = new Headers();
  headers.set(ADMISSION_HEADER, JSON.stringify(admission));
  const url = new URL("/status", c.req.url);
  const stub = c.env.RELAY.get(c.env.RELAY.idFromName(machineId));
  return withStatusCors(await stub.fetch(new Request(url, { method: "GET", headers })));
});

// tunnel: the computer hosting the machine. connect/pair: the account's other devices.
app.get("/api/servers/:serverId/:endpoint{tunnel|connect|pair}", async (c) => {
  const machineId = c.req.param("serverId");
  const endpoint = c.req.param("endpoint") as keyof typeof ROLE_BY_ENDPOINT;
  if (!MACHINE_ID.test(machineId)) return c.json({ error: "Invalid server ID" }, 400);
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "Expected a WebSocket upgrade" }, 426);
  }

  const ticket = ticketFromProtocols(c.req.header("sec-websocket-protocol"));
  if (!ticket) return c.json({ error: "Account ticket required" }, 401);
  let admission;
  try {
    admission = await verifyTicket(c.env.RELAY_TICKET_JWKS, ticket);
  } catch (error) {
    if (!(error instanceof TicketError)) throw error;
    return c.json({ error: error.message }, 401);
  }
  if (admission.machineId !== machineId || admission.role !== ROLE_BY_ENDPOINT[endpoint]) {
    return c.json({ error: "Ticket is for another connection" }, 403);
  }

  // Only this Worker reaches the DO, and it overwrites any inbound copy of the header.
  const headers = new Headers(c.req.raw.headers);
  headers.set(ADMISSION_HEADER, JSON.stringify(admission));
  const url = new URL(c.req.url);
  url.pathname = `/${endpoint}`;
  const stub = c.env.RELAY.get(c.env.RELAY.idFromName(machineId));
  return stub.fetch(new Request(url, { method: "GET", headers }));
});

app.get("/", (c) =>
  c.json({
    name: "deus-relay",
    version: "0.2.0",
    docs: "https://deusmachine.ai",
  })
);

export default app;
