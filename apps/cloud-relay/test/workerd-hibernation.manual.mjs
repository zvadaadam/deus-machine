// Manual real-workerd verification for Cloudflare Durable Object hibernation edge cases:
//   1. Retired zombie tunnel isolation: a silently dead host T1 whose TCP socket stays open
//      (flipping back to readyState === 1 after hibernation) never steals heartbeats, viewer
//      traffic, or online status from its live replacement T2.
//   2. Edge auto-response keepalive (`hostPing: true`): host sends literal `"ping"` after real
//      DO hibernation, receives `"pong"` at Cloudflare's edge with zero relay-initiated JSON
//      pings, stays online via `getWebSocketAutoResponseTimestamp`, and viewer JSON pings still
//      reach the host untouched.
//
// Run from repo root: `bun run test:relay:workerd`
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { WebSocket } from "ws";

const ROOT = process.cwd();
const ZOMBIE_MACHINE = "0123456789abcdef";
const PING_MACHINE = "fedcba9876543210";
const ACCOUNT = "user_workerd_proof";
const PROTOCOL = "deus.relay.v2";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const s = net.createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

function sendMaskedText(sock, text) {
  const payload = Buffer.from(text, "utf8");
  const mask = crypto.randomBytes(4);
  const header =
    payload.length < 126
      ? Buffer.from([0x81, 0x80 | payload.length])
      : Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
  sock.write(Buffer.concat([header, mask, masked]));
}

function connectZombieHost(port, machineId, ticket) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      const key = crypto.randomBytes(16).toString("base64");
      sock.write(
        `GET /api/servers/${machineId}/tunnel HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `Sec-WebSocket-Protocol: ${PROTOCOL}, ${ticket}\r\n\r\n`
      );
    });
    let upgraded = false;
    sock.on("data", (buf) => {
      if (!upgraded) {
        if (buf.toString().startsWith("HTTP/1.1 101")) {
          upgraded = true;
          // Register once, then go 100% silent (never answers Close or Ping).
          sendMaskedText(sock, JSON.stringify({ type: "register", serverName: "Zombie Mac" }));
          resolve(sock);
        } else {
          reject(new Error(`Zombie upgrade failed: ${buf.toString().slice(0, 120)}`));
        }
      }
    });
    sock.on("error", reject);
  });
}

const dir = await mkdtemp(path.join(tmpdir(), "deus-relay-workerd-proof-"));
const port = await freePort();
const { publicKey, privateKey } = await generateKeyPair("ES256");
const pubJwk = await exportJWK(publicKey);
const jwks = JSON.stringify({ keys: [{ ...pubJwk, kid: "proof-kid", alg: "ES256", use: "sig" }] });

async function mintTicket(machineId, role) {
  return new SignJWT({ sub: ACCOUNT, mid: machineId, role })
    .setProtectedHeader({ alg: "ES256", kid: "proof-kid", typ: "deus-relay-ticket+jwt" })
    .setIssuer("deus-cloud")
    .setAudience("deus-relay")
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime("60s")
    .sign(privateKey);
}

async function fetchStatus(machineId) {
  const res = await fetch(`http://127.0.0.1:${port}/api/servers/${machineId}/status`, {
    headers: { authorization: `Bearer ${await mintTicket(machineId, "client")}` },
  });
  assert.equal(res.status, 200);
  return res.json();
}

const envFile = path.join(dir, "relay.env");
await writeFile(envFile, `RELAY_TICKET_JWKS=${jwks}\n`);

const wrangler = spawn(
  process.execPath,
  [
    path.join(ROOT, "apps/cloud-relay/node_modules/wrangler/bin/wrangler.js"),
    "dev",
    "--config",
    path.join(ROOT, "apps/cloud-relay/wrangler.toml"),
    "--env-file",
    envFile,
    "--local",
    "--ip",
    "127.0.0.1",
    "--port",
    String(port),
    "--persist-to",
    path.join(dir, "state"),
    "--log-level",
    "warn",
  ],
  {
    cwd: path.join(ROOT, "apps/cloud-relay"),
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      WRANGLER_SEND_METRICS: "false",
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "true",
      CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
    },
  }
);

let logs = "";
wrangler.stdout.on("data", (d) => (logs += d));
wrangler.stderr.on("data", (d) => (logs += d));

const socketsToClean = [];

try {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    assert.equal(wrangler.exitCode, null, `wrangler exited early:\n${logs}`);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) break;
    } catch {
      // Wrangler not listening yet.
    }
    await sleep(100);
  }
  console.log("[1/8] Real workerd relay listening on", port);

  // ---- Scenario 1: Retired zombie tunnel isolation across real hibernation ----
  const zombieSock = await connectZombieHost(
    port,
    ZOMBIE_MACHINE,
    await mintTicket(ZOMBIE_MACHINE, "host")
  );
  socketsToClean.push(() => zombieSock.destroy());
  await sleep(300);
  console.log("[2/8] Zombie host T1 registered and now silent");

  const liveHost = new WebSocket(`ws://127.0.0.1:${port}/api/servers/${ZOMBIE_MACHINE}/tunnel`, [
    PROTOCOL,
    await mintTicket(ZOMBIE_MACHINE, "host"),
  ]);
  socketsToClean.push(() => liveHost.terminate());

  let hostPings = 0;
  let liveRegistered = false;
  let resolveClientConn;
  const clientConnectedP = new Promise((r) => (resolveClientConn = r));
  let resolveData;
  const dataP = new Promise((r) => (resolveData = r));

  liveHost.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === "registered") liveRegistered = true;
    if (msg.type === "ping") {
      hostPings++;
      liveHost.send(JSON.stringify({ type: "pong" }));
    }
    if (msg.type === "client_connected") {
      resolveClientConn?.(msg);
      liveHost.send(
        JSON.stringify({ type: "auth_response", clientId: msg.clientId, allowed: true })
      );
    }
    if (msg.type === "data") resolveData?.(msg);
  });
  await once(liveHost, "open");
  liveHost.send(JSON.stringify({ type: "register", serverName: "Live Mac" }));
  for (let i = 0; i < 40 && !liveRegistered; i++) await sleep(50);
  assert.equal(liveRegistered, true, "T2 did not register");
  console.log(
    "[3/8] Live host T2 registered (replacing zombie T1); waiting 36s across hibernation + 30s alarm..."
  );

  // Also connect Scenario 2 host (hostPing: true) in parallel so both hibernate simultaneously!
  const pingHost = new WebSocket(`ws://127.0.0.1:${port}/api/servers/${PING_MACHINE}/tunnel`, [
    PROTOCOL,
    await mintTicket(PING_MACHINE, "host"),
  ]);
  socketsToClean.push(() => pingHost.terminate());

  let pingHostRegistered = null;
  let pingHostJsonPings = 0;
  let edgePongs = 0;
  let resolveViewerJsonPing;
  const viewerJsonPingP = new Promise((r) => (resolveViewerJsonPing = r));

  pingHost.on("message", (raw) => {
    const text = String(raw);
    if (text === "pong") {
      edgePongs++;
      return;
    }
    const msg = JSON.parse(text);
    if (msg.type === "registered") pingHostRegistered = msg;
    if (msg.type === "ping") pingHostJsonPings++;
    if (msg.type === "client_connected") {
      pingHost.send(
        JSON.stringify({ type: "auth_response", clientId: msg.clientId, allowed: true })
      );
    }
    if (msg.type === "data") {
      const inner = JSON.parse(msg.payload);
      if (inner.type === "ping" && inner.id === "viewer-e2e-ping") {
        resolveViewerJsonPing?.(inner);
      }
    }
  });
  await once(pingHost, "open");
  pingHost.send(JSON.stringify({ type: "register", serverName: "AutoPing Mac", hostPing: true }));
  for (let i = 0; i < 40 && !pingHostRegistered; i++) await sleep(50);
  assert.deepEqual(pingHostRegistered, { type: "registered", hostPing: true });
  console.log("[4/8] hostPing host registered (echoed hostPing: true)");

  // Wait 14s so both DOs hibernate, then probe status on ZOMBIE_MACHINE and send literal "ping" on PING_MACHINE.
  await sleep(14_000);
  const s1 = await fetchStatus(ZOMBIE_MACHINE);
  assert.equal(s1.online, true);
  assert.equal(s1.serverName, "Live Mac");

  pingHost.send("ping");
  await sleep(500);
  assert.equal(edgePongs, 1, `Expected 1 edge auto-response pong, got ${edgePongs}`);
  assert.equal(
    pingHostJsonPings,
    0,
    `Expected 0 relay-initiated JSON pings on hostPing tunnel, got ${pingHostJsonPings}`
  );
  console.log("[5/8] Hibernated hostPing DO answered literal ping with edge pong (0 relay pings)");

  // Finish the 36s window for Scenario 1's 2nd hibernation wake + 30s legacy heartbeat alarm.
  await sleep(22_000);
  assert.ok(
    hostPings >= 1,
    `Expected T2 to receive >=1 heartbeat ping across 36s, got ${hostPings}`
  );
  assert.equal(liveHost.readyState, WebSocket.OPEN, "T2 closed unexpectedly");
  assert.equal(
    pingHostJsonPings,
    0,
    `Expected 0 relay-initiated JSON pings after 36s on hostPing tunnel, got ${pingHostJsonPings}`
  );
  const pingStatus = await fetchStatus(PING_MACHINE);
  assert.equal(pingStatus.online, true);
  console.log(
    `[6/8] After 36s + hibernation: T2 got ${hostPings} ping(s) & stayed OPEN; hostPing got 0 relay pings & stayed online`
  );

  // Verify Scenario 1 viewer routes to T2 (not zombie T1), then T2 close goes offline while T1 is still open.
  const viewer = new WebSocket(`ws://127.0.0.1:${port}/api/servers/${ZOMBIE_MACHINE}/connect`, [
    PROTOCOL,
    await mintTicket(ZOMBIE_MACHINE, "client"),
  ]);
  socketsToClean.push(() => viewer.terminate());
  let resolveAuth;
  const authP = new Promise((r) => (resolveAuth = r));
  let resolveReconn;
  const reconnP = new Promise((r) => (resolveReconn = r));
  viewer.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === "authenticated") resolveAuth?.(msg);
    if (msg.type === "server_reconnecting") resolveReconn?.(msg);
  });
  await once(viewer, "open");
  viewer.send(JSON.stringify({ type: "authenticate", token: "dev-grant-ok" }));

  const cc = await Promise.race([
    clientConnectedP,
    sleep(5000).then(() => {
      throw new Error("Timed out waiting for client_connected on T2");
    }),
  ]);
  assert.equal(cc.deviceToken, "dev-grant-ok");
  await Promise.race([
    authP,
    sleep(5000).then(() => {
      throw new Error("Timed out waiting for authenticated on viewer");
    }),
  ]);
  viewer.send(JSON.stringify({ type: "q:request", id: "r1", resource: "repos" }));
  const forwarded = await Promise.race([
    dataP,
    sleep(5000).then(() => {
      throw new Error("Timed out waiting for data frame on T2");
    }),
  ]);
  assert.equal(JSON.parse(forwarded.payload).id, "r1");

  liveHost.close(1000, "Mac sleep");
  await Promise.race([
    reconnP,
    sleep(5000).then(() => {
      throw new Error("Timed out waiting for server_reconnecting after T2 closed");
    }),
  ]);
  const s2 = await fetchStatus(ZOMBIE_MACHINE);
  assert.equal(s2.online, false, `Expected offline after T2 closed, got ${JSON.stringify(s2)}`);
  console.log("[7/8] Zombie T1 isolated through auth, data, and offline transition!");

  // Verify Scenario 2 viewer JSON ping passes through untouched (never intercepted by literal "ping" auto-response).
  const pingViewer = new WebSocket(`ws://127.0.0.1:${port}/api/servers/${PING_MACHINE}/connect`, [
    PROTOCOL,
    await mintTicket(PING_MACHINE, "client"),
  ]);
  socketsToClean.push(() => pingViewer.terminate());
  let resolvePingViewerAuth;
  const pingViewerAuthP = new Promise((r) => (resolvePingViewerAuth = r));
  pingViewer.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === "authenticated") resolvePingViewerAuth?.(msg);
  });
  await once(pingViewer, "open");
  pingViewer.send(JSON.stringify({ type: "authenticate", token: "grant-ping" }));
  await Promise.race([
    pingViewerAuthP,
    sleep(5000).then(() => {
      throw new Error("Timed out authenticating viewer on hostPing DO");
    }),
  ]);
  pingViewer.send(JSON.stringify({ type: "ping", id: "viewer-e2e-ping" }));
  const receivedViewerPing = await Promise.race([
    viewerJsonPingP,
    sleep(5000).then(() => {
      throw new Error("Viewer JSON ping did not reach hostPing host");
    }),
  ]);
  assert.equal(receivedViewerPing.id, "viewer-e2e-ping");
  console.log("[8/8] Viewer JSON ping passed through hostPing DO untouched!");
  console.log("PASS: Real workerd hibernation + edge auto-response proofs succeeded.");
} finally {
  for (const cleanup of socketsToClean) {
    try {
      cleanup();
    } catch {
      // Best-effort socket cleanup on shutdown.
    }
  }
  wrangler.kill("SIGTERM");
  await sleep(300);
  await rm(dir, { recursive: true, force: true });
}
