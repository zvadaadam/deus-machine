// A wire assertion, separate from the scored journey. On both runs a second
// fixture computer lets us see exactly what the connector sent through the
// Worker, including fields a more permissive host might silently ignore.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { withRelay } from "./standin.mjs";

export async function checkCarrier({ cloud, cloudApi, sessions, issuer, relay }) {
  const name = "Carrier probe";
  const secret = randomBytes(32).toString("base64url");
  const post = (route, body) => cloudApi(sessions.aliceDesktop, route, body);
  const created = await post("/me/machines", { name, secret });
  assert.equal(created.status, 201);
  const { machine } = created.data;
  assert.match(machine.id, /^[a-f0-9]{16}$/);
  assert.equal(machine.name, name);
  const dial = await post(`/me/machines/${machine.id}/tickets`, { name, secret, role: "host" });
  assert.equal(dial.status, 200);
  const url = `${cloud.base}/mcp/${machine.id}`;
  const token = await issuer.mint({ sub: "user_alice", resource: url });
  const tunnel = `${relay.ws}/api/servers/${machine.id}/tunnel`;
  await withRelay(tunnel, ["deus.relay.v2", dial.data.ticket], async (send, next, signal) => {
    send({ type: "register", serverName: name, hostPing: true });
    assert.equal((await next()).type, "registered");
    async function probe(body, result) {
      let answered = false;
      const post = async () => {
        const response = await fetch(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        });
        assert(answered, "HTTP response before host answer");
        assert.equal(response.status, result ? 200 : 202);
        if (result) assert.deepEqual(await response.json(), result);
        else assert.equal(await response.text(), "");
      };
      const receive = async () => {
        const connected = await next();
        // Compare only in memory. An assertion diff must never include a token.
        assert(connected.deviceToken === token, "connector must forward the original token");
        const { clientId } = connected;
        assert.deepEqual(Object.keys(connected).sort(), [
          "accountId",
          "clientId",
          "deviceToken",
          "type",
        ]);
        assert.equal(connected.type, "client_connected");
        assert.equal(connected.accountId, "user_alice");
        send({ type: "auth_response", clientId, allowed: true });
        const data = await next();
        assert.equal(data.type, "data");
        assert.equal(data.clientId, clientId);
        const frame = JSON.parse(data.payload);
        assert.equal(typeof frame.id, "string");
        assert.deepEqual(frame, {
          type: "q:mutate",
          id: frame.id,
          action: "agentMcp",
          params: { message: body },
        });
        const payload = JSON.stringify({
          type: "q:mutate_result",
          id: frame.id,
          success: true,
          data: result,
        });
        answered = true;
        send({ type: "data", clientId, payload });
        assert.deepEqual(await next(), { type: "client_disconnected", clientId });
      };
      await Promise.all([post(), receive()]);
    }
    await probe({ jsonrpc: "2.0", method: "notifications/initialized" }, null);
    const id = crypto.randomUUID();
    await probe(
      {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "probe", arguments: { prompt: "Příliš 🐈 " + id } },
      },
      { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: crypto.randomUUID() }] } }
    );
  });
}
