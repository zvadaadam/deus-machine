// Manual real-workerd verification for Cloudflare Durable Object hibernation edge cases:
//   1. Retired zombie tunnel isolation: a silently dead host T1 whose TCP socket stays open
//      (flipping back to readyState === 1 after hibernation) never steals heartbeats, viewer
//      traffic, or online status from its live replacement T2.
//   2. Edge auto-response keepalive (`hostPing: true`): host sends literal `"ping"` across
//      hibernation windows and past the 65s registration fallback, receives `"pong"` at
//      Cloudflare's edge with zero relay-initiated JSON pings, stays online via
//      `getWebSocketAutoResponseTimestamp`, and viewer JSON pings still reach the host untouched.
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
const MAX_UPGRADE_HEADER_BYTES = 8 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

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

function connectZombieHost(port, machineId, ticket, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let headerText = "";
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
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error("Zombie host upgrade timed out")), timeoutMs);
    sock.on("data", (buf) => {
      if (settled) return;
      headerText += buf.toString("latin1");
      if (headerText.length > MAX_UPGRADE_HEADER_BYTES) {
        fail(new Error("Zombie upgrade response header exceeded limit"));
        return;
      }
      const end = headerText.indexOf("\r\n\r\n");
      if (end === -1) return;
      const head = headerText.slice(0, end);
      if (!head.startsWith("HTTP/1.1 101")) {
        fail(new Error(`Zombie upgrade failed: ${head.slice(0, 120)}`));
        return;
      }
      settled = true;
      clearTimeout(timer);
      // Register once, then stay 100% silent (never answers Close or Ping).
      sendMaskedText(sock, JSON.stringify({ type: "register", serverName: "Zombie Mac" }));
      resolve(sock);
    });
    sock.on("close", () => fail(new Error("Zombie socket closed before HTTP 101 upgrade")));
    sock.on("error", fail);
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
    signal: AbortSignal.timeout(5_000),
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
  const startupDeadline = Date.now() + 30_000;
  let ready = false;
  while (Date.now() < startupDeadline) {
    assert.equal(wrangler.exitCode, null, `wrangler exited early:\n${logs}`);
    const remaining = Math.max(100, startupDeadline - Date.now());
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(Math.min(2_000, remaining)),
      });
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      // Wrangler not listening yet.
    }
    await sleep(100);
  }
  if (!ready) {
    throw new Error(`Wrangler did not become ready within 30s:\n${logs}`);
  }
  console.log("[1/9] Real workerd relay listening on", port);

  // ---- Scenario 1: Retired zombie tunnel isolation across real hibernation ----
  const zombieSock = await connectZombieHost(
    port,
    ZOMBIE_MACHINE,
    await mintTicket(ZOMBIE_MACHINE, "host")
  );
  socketsToClean.push(() => zombieSock.destroy());
  await until(
    async () => {
      const s = await fetchStatus(ZOMBIE_MACHINE);
      return s.online === true && s.serverName === "Zombie Mac";
    },
    5_000,
    "Zombie host T1 registration"
  );
  console.log("[2/9] Zombie host T1 confirmed registered and now silent");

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
  await until(() => liveRegistered, 5_000, "T2 registration");
  console.log("[3/9] Live host T2 registered (replacing zombie T1)");

  // ---- Scenario 2: hostPing edge auto-response keepalive across hibernation ----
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
  const pingRegisteredAt = Date.now();
  pingHost.send(JSON.stringify({ type: "register", serverName: "AutoPing Mac", hostPing: true }));
  await until(() => pingHostRegistered !== null, 5_000, "hostPing registration");
  assert.deepEqual(pingHostRegistered, { type: "registered", hostPing: true });
  console.log("[4/9] hostPing host registered (echoed hostPing: true)");

  const sendEdgePing = async () => {
    const target = edgePongs + 1;
    pingHost.send("ping");
    await until(() => edgePongs >= target, 5_000, `edge pong #${target}`);
  };

  // Wait 14s so workerd hibernates idle DOs, then wake ZOMBIE_MACHINE via /status and ping PING_MACHINE at the edge.
  await sleep(14_000);
  const s1 = await fetchStatus(ZOMBIE_MACHINE);
  assert.equal(s1.online, true);
  assert.equal(s1.serverName, "Live Mac");

  await sendEdgePing();
  assert.equal(
    pingHostJsonPings,
    0,
    `Expected 0 relay-initiated JSON pings on hostPing tunnel, got ${pingHostJsonPings}`
  );
  console.log("[5/9] Hibernated hostPing DO answered literal ping with edge pong (0 relay pings)");

  // Wait for T2's 30s heartbeat alarm (bounded wait) and verify T2 survives replacement + hibernation.
  await until(() => hostPings >= 1, 30_000, "T2 heartbeat ping across hibernation");
  assert.equal(liveHost.readyState, WebSocket.OPEN, "T2 closed unexpectedly");
  console.log(
    `[6/9] T2 received ${hostPings} heartbeat ping(s) across hibernation and stayed OPEN`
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
  console.log("[7/9] Zombie T1 isolated through auth, data, and offline transition!");

  // Keep sending literal pings past the 65s registration fallback so /status depends on getWebSocketAutoResponseTimestamp.
  await sendEdgePing();
  const waitUntilPastFallback = Math.max(0, pingRegisteredAt + 66_000 - Date.now());
  if (waitUntilPastFallback > 0) {
    console.log(
      `[8/9] Waiting ${Math.ceil(waitUntilPastFallback / 1000)}s past 65s registration fallback to verify edge auto-response timestamp...`
    );
    await sleep(Math.min(20_000, waitUntilPastFallback));
    await sendEdgePing();
    const remaining = Math.max(0, pingRegisteredAt + 66_000 - Date.now());
    if (remaining > 0) await sleep(remaining);
  }
  assert.equal(
    pingHostJsonPings,
    0,
    `Expected 0 relay-initiated JSON pings after 66s on hostPing tunnel, got ${pingHostJsonPings}`
  );
  const pingStatus = await fetchStatus(PING_MACHINE);
  assert.equal(
    pingStatus.online,
    true,
    "Expected hostPing host online past 65s via edge timestamp"
  );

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
  console.log(
    "[9/9] Past 65s fallback, hostPing stayed online via edge timestamp and viewer JSON ping passed through untouched!"
  );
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
