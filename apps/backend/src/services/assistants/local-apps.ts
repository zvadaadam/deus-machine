// A separate loopback listener. It answers MCP only, never the app's routes or socket.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { agentMcp, type LocalApps, type LocalAppsAccess } from "@shared/api/assistants";
import { refuseLoopbackRequest } from "../../middleware/loopback-origin-gate";
import { invalidate, runAs } from "../query-engine";
import { saveSetting } from "../settings.service";
import { localAppsSetting } from "./access";

const hostname = "127.0.0.1";
const MAX_BODY = 1024 * 1024;
function port() {
  const value = process.env.DEUS_LOCAL_APPS_PORT?.trim();
  const override = Number(value);
  if (value && Number.isInteger(override) && override >= 0 && override <= 65535) return override;
  return process.env.NODE_ENV === "production" ? 43870 : 43871;
}

let listener: { port: number; close(): void } | undefined;
let revoked = new AbortController();

export function localApps(): LocalApps {
  const { access } = localAppsSetting();
  const state = access === "off" ? "off" : listener ? "listening" : "unavailable";
  return { access, state, port: listener?.port ?? port() };
}

export function localAppsAddress() {
  const { key } = localAppsSetting();
  return listener && key ? `http://${hostname}:${listener.port}/mcp/${key}` : null;
}

async function post(request: Request) {
  const host = request.headers.get("host") ?? undefined;
  const origin = request.headers.get("origin") ?? undefined;
  if (refuseLoopbackRequest({ host, origin }, [])) return new Response(null, { status: 403 });

  const { access, key } = localAppsSetting();
  const given = Buffer.from(new URL(request.url).pathname);
  const wanted = Buffer.from(`/mcp/${key}`);
  if (access === "off" || given.length !== wanted.length || !timingSafeEqual(given, wanted))
    return new Response(null, { status: 404 });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "POST" } });

  const caller = { kind: "local-app", admittedAs: access, revoked: revoked.signal } as const;
  const chunks: Uint8Array[] = [];
  let size = 0;
  let message: unknown;
  try {
    for await (const chunk of request.body ?? []) {
      size += chunk.length;
      if (size > MAX_BODY) return new Response(null, { status: 413 });
      chunks.push(chunk);
    }
    message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      { status: 400 }
    );
  }
  const answer = await runAs({ caller, signal: caller.revoked }, agentMcp, { message });
  return answer === null ? new Response(null, { status: 202 }) : Response.json(answer);
}

async function listen() {
  const server = createServer(getRequestListener(post, { overrideGlobalObjects: false }));
  const listening = once(server, "listening");
  server.listen(port(), hostname);
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing local apps port");
  return {
    port: address.port,
    close() {
      // On Bun, close() drops the handle closeAllConnections() needs.
      server.closeAllConnections();
      server.close();
    },
  };
}

function closeListener() {
  listener?.close();
  listener = undefined;
  revoked.abort();
  revoked = new AbortController();
}

// A change or shutdown can arrive while a bind is in flight.
let pending: Promise<unknown> = Promise.resolve();
function enqueue<T>(work: () => T | Promise<T>) {
  const next = pending.then(work);
  pending = next.catch(() => {});
  return next;
}

export function stopLocalApps() {
  return enqueue(closeListener);
}

export function configureLocalApps(change?: { access: LocalAppsAccess } | "reset") {
  return enqueue(async () => {
    const saved = localAppsSetting();
    const access = change && change !== "reset" ? change.access : saved.access;
    if (change) {
      const key = change === "reset" || !saved.key ? randomBytes(32).toString("hex") : saved.key;
      saveSetting("local_apps", { access, key });
    }
    if (access === "off") closeListener();
    else if (!listener) {
      try {
        listener = await listen();
      } catch (error) {
        console.warn("[local-apps] Could not listen:", error);
      }
    } else if (change === "reset") {
      revoked.abort();
      revoked = new AbortController();
    }
    invalidate(["localApps"]);
    return localApps();
  });
}
