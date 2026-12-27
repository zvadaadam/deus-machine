// The carrier for the online path only. Never answer MCP here, even on failure.
// Every POST with a sign-in opens a new client socket through the actual Worker.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";
import { importJWK, SignJWT } from "jose";
import { WebSocket } from "ws";
import { z } from "zod";
import { clientAuthFrameSchema } from "../../../apps/cloud-relay/src/schemas.ts";
import { agentMcp } from "../../../shared/api/assistants.ts";
import { RELAY_PROTOCOL } from "../../../shared/types/relay.ts";

// Every stage has its own deadline. Keep the error listener even while
// closing a socket that never opened.
export async function withRelay(url, protocols, work, signal) {
  const ws = new WebSocket(url, protocols);
  const closed = new AbortController();
  const done = new Promise((resolve) => ws.once("close", resolve));
  ws.on("error", (error) => closed.abort(error));
  ws.once("close", () => closed.abort(new Error("Relay closed before answering")));
  const wait = async (event, ms = 10_000) => {
    const deadline = AbortSignal.timeout(ms);
    try {
      return await once(ws, event, {
        signal: AbortSignal.any([closed.signal, deadline, signal].filter(Boolean)),
      });
    } catch (error) {
      if (deadline.aborted) throw new Error(`Relay ${event} timed out after ${ms}ms`);
      throw closed.signal.reason ?? error;
    }
  };
  const next = async (ms) => JSON.parse(String((await wait("message", ms))[0]));
  const send = (frame) => ws.send(JSON.stringify(frame));
  try {
    await wait("open");
    assert.equal(ws.protocol, protocols[0]);
    return await work(send, next, closed.signal);
  } finally {
    closed.abort();
    ws.close();
    const timer = setTimeout(() => ws.terminate(), 1000);
    await done;
    clearTimeout(timer);
  }
}

// Also used by direct admission checks without the connector.
export async function exchange({ relay, machineId, ticket, token, message, signal, onSent }) {
  const url = `${relay}/api/servers/${machineId}/connect`;
  return withRelay(
    url,
    [RELAY_PROTOCOL, ticket],
    async (send, next) => {
      send(clientAuthFrameSchema.strict().parse({ type: "authenticate", token }));
      const auth = await next();
      if (auth.type === "auth_failed" || message === undefined) return auth;
      assert.equal(auth.type, "authenticated");
      assert(!("deviceToken" in auth), "an assistant must not receive a device grant");
      const id = crypto.randomUUID();
      send({
        type: "q:mutate",
        id,
        action: "agentMcp",
        params: agentMcp.input.strict().parse({ message }),
      });
      onSent?.();
      const result = await next((Number(message.params?.arguments?.wait ?? 60) + 20) * 1000);
      if (result.type === "auth_failed") return result;
      assert.equal(result.type, "q:mutate_result");
      assert.equal(result.id, id);
      assert.equal(result.success, true, result.error);
      return result;
    },
    signal
  );
}

const registration = z.strictObject({
  name: z.string().min(1).max(80),
  secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
const host = registration.extend({ role: z.literal("host") });
const client = z.strictObject({ role: z.literal("client") });

export async function startStandin({ sessionAccounts, signingKey, vars }) {
  // Each active handler owns its relay socket and awaits close in withRelay.
  const active = new Set();
  const shutdown = new AbortController();
  const jwk = JSON.parse(signingKey);
  const key = await importJWK(jwk, "ES256");
  const machines = new Map();
  const labels = new Set();
  const failures = [];

  // Independent wire values. The Worker checks the signature, claims, role,
  // machine, one-use id and pinned owner before either socket can open.
  async function ticket(sub, mid, role) {
    return new SignJWT({ mid, role })
      .setProtectedHeader({ alg: "ES256", typ: "deus-relay-ticket+jwt", kid: jwk.kid })
      .setIssuer("deus-cloud")
      .setAudience("deus-relay")
      .setSubject(sub)
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime("1m")
      .sign(key);
  }

  async function serve(req, res) {
    const route = `${req.method} ${req.url}`;
    function reply(status, body, headers = {}) {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    }
    try {
      const raw = (await buffer(req)).toString("utf8");
      const bearer = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
      const resource = `${base}/mcp/`;
      const metadata = "/.well-known/oauth-protected-resource/mcp/";
      const discovery = route.match(
        /^GET \/\.well-known\/oauth-protected-resource\/mcp\/([a-f0-9]{16})$/
      );
      if (discovery && machines.has(discovery[1])) {
        return reply(200, {
          resource: resource + discovery[1],
          authorization_servers: [vars.ASSISTANT_ISSUER],
          bearer_methods_supported: ["header"],
        });
      }
      const mcp = req.url.match(/^\/mcp\/([a-f0-9]{16})$/);
      if (mcp) {
        const machineId = mcp[1];
        if (req.method === "GET") return reply(405);
        assert.equal(req.method, "POST");
        assert(!req.headers.origin);
        if (!bearer) {
          return reply(401, undefined, {
            "www-authenticate": `Bearer resource_metadata="${base}${metadata}${machineId}"`,
          });
        }
        // Opaque to the carrier. Only the computer verifies the sign-in.
        const { owner } = machines.get(machineId);
        const ended = new AbortController();
        res.on("close", () => ended.abort());
        const answer = await exchange({
          relay: vars.RELAY_URL,
          machineId,
          ticket: await ticket(owner, machineId, "client"),
          token: bearer,
          message: JSON.parse(raw),
          signal: AbortSignal.any([ended.signal, shutdown.signal]),
        });
        assert.equal(answer.type, "q:mutate_result", answer.message);
        return answer.data === null ? reply(202) : reply(200, answer.data);
      }

      const owner = sessionAccounts.get(bearer);
      assert(owner, "unknown fixture session");
      if (route === "POST /me/machines") {
        const { name, secret } = registration.parse(JSON.parse(raw));
        const id = randomBytes(8).toString("hex");
        machines.set(id, { owner, secret });
        return reply(201, { machine: { id, name } });
      }
      const dial = route.match(/^POST \/me\/machines\/([a-f0-9]{16})\/tickets$/);
      if (dial) {
        const machine = machines.get(dial[1]);
        assert.equal(machine?.owner, owner);
        const body = JSON.parse(raw);
        if (body.role === "host") {
          host.parse(body);
          assert(machine.secret === body.secret, "host secret changed");
        } else {
          client.parse(body);
        }
        return reply(200, { ticket: await ticket(owner, dial[1], body.role) });
      }
      // Synthetic lookup failures only. Never score these as Cloud behavior.
      const label = route.match(/^GET \/me\/assistants\/([^/]+)$/);
      if (label) {
        const id = decodeURIComponent(label[1]);
        res.once("finish", () => labels.add(id));
      }
      if (label || route === "GET /me/connections" || route === "GET /dashboard/orgs")
        return reply(503, { error: "synthetic fixture failure" });
      throw new Error("unexpected request");
    } catch (error) {
      // The backend deliberately tolerates some lookup failures. Fail the
      // journey even for those, and never print a credential or request body.
      const fields = error.issues?.map((issue) => issue.path.join(".")).join(", ");
      failures.push(`${route.split("?")[0]}: ${error.name} ${fields ?? error.code ?? ""}`);
      reply(500, { error: "unexpected request or relay response" });
    }
  }
  const server = createServer((req, res) => {
    const job = serve(req, res);
    active.add(job);
    job.finally(() => active.delete(job));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    labels,
    failures,
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      shutdown.abort();
      server.closeAllConnections();
      await Promise.all([closed, ...active]);
    },
  };
}
