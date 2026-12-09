// Real workerd stress experiment for apps/preview-relay + Mac preview-tunnel.service.ts.
// Spins up an actual local Cloudflare workerd instance (wrangler dev) with ephemeral ES256 keys,
// connects the real Mac backend preview tunnel service, and exercises real dev-server workloads:
//   1. Strict Vite-style Host/Origin checks, multi-Set-Cookie, Location redirect, security headers
//   2. Null-body responses (304 Not Modified, 204 No Content, HEAD)
//   3. Vite cold-reload burst: 150 concurrent ESM module fetches (> MAX_HTTP_STREAMS=64)
//   4. Live chunked SSE streaming (incremental arrival) + client abort propagation to local server
//   5. Multi-MiB streaming POST upload (3 MiB) & streaming download (3 MiB) + gzip passthrough
//   6. WebSocket HMR dial-back splice (Sec-WebSocket-Protocol: vite-hmr, early frames, binary, raw "ping")
//   7. IPv6-only (::1) local server fallback
//   8. Dead port branded 503 HTML/JSON (never 502), SSRF self-port block, wrong key 404, live revocation
//
// Run: bun run test:preview-relay:workerd

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { WebSocket, WebSocketServer } from "ws";
import {
  _resetPreviewKeysForTest,
  _setPreviewTunnelTransportForTest,
  closeAllLocalPreviews,
  closeLocalPreview,
  openLocalPreview,
  setPreviewBlockedBackendPort,
} from "../../backend/src/services/preview/index.ts";

const MACHINE_ID = "0123456789abcdef";
const ACCOUNT_ID = "user_stress_test";

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      s.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

async function waitForHealth(port, timeoutMs, getLogs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) return;
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`wrangler dev did not become ready on :${port}\n${getLogs()}`);
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/** Raw HTTP request via node:http so we can set exact Host headers (no Undici host quirks) and stream chunks. */
function httpRequest(relayPort, previewHost, reqPath, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: relayPort,
        method: options.method ?? "GET",
        path: reqPath,
        headers: {
          host: previewHost,
          ...(options.headers ?? {}),
        },
      },
      (res) => resolve(res)
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function readBody(res) {
  const chunks = [];
  for await (const c of res) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

const workDir = await mkdtemp(path.join(tmpdir(), "deus-preview-stress-"));
let wranglerProc = null;
let devServer = null;
let ipv6Server = null;
let wss = null;
const logs = [];

try {
  // 1. Generate ephemeral ES256 ticket keypair for workerd.
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const pubJwk = { ...(await exportJWK(publicKey)), kid: "stress-k1", alg: "ES256", use: "sig" };
  const jwks = JSON.stringify({ keys: [pubJwk] });

  const signHostTicket = async () =>
    new SignJWT({ mid: MACHINE_ID, role: "host" })
      .setProtectedHeader({ alg: "ES256", typ: "deus-relay-ticket+jwt", kid: "stress-k1" })
      .setIssuer("deus-cloud")
      .setAudience("deus-relay")
      .setSubject(ACCOUNT_ID)
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime("2m")
      .sign(privateKey);

  // 2. Start local test dev server (HTTP + SSE + large upload/download + gzip + HMR WebSocket).
  let sseAbortedOnLocal = false;
  const downloadPayload = randomBytes(3 * 1024 * 1024); // 3 MiB > 1 MiB credit window
  const downloadSha = sha256(downloadPayload);
  const gzipPlaintext = "Hello compressed preview world! ".repeat(500);
  const gzipCompressed = gzipSync(Buffer.from(gzipPlaintext));

  let devPort = 0;
  devServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://localhost:${devPort}`);
    if (url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ appHealth: true }));
      return;
    }
    if (url.pathname === "/strict") {
      // Simulate Vite 6+ Host check & Next.js Server Action Origin check.
      if (req.headers.host !== `localhost:${devPort}`) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end(`BAD HOST: ${req.headers.host}`);
        return;
      }
      if (req.headers.origin !== `http://localhost:${devPort}`) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end(`BAD ORIGIN: ${req.headers.origin}`);
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Set-Cookie": ["a=1; Domain=localhost; Path=/", "b=2; Path=/; HttpOnly"],
      });
      res.end(`<h1>ok:${req.headers.referer}</h1>`);
      return;
    }
    if (url.pathname === "/redir") {
      res.writeHead(302, { Location: `http://localhost:${devPort}/after?x=1` });
      res.end();
      return;
    }
    if (url.pathname === "/not-modified") {
      res.writeHead(304, { ETag: '"v1"' });
      res.end();
      return;
    }
    if (url.pathname === "/no-content") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname.startsWith("/mod/")) {
      const id = url.pathname.slice(5);
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end(`export const id = ${JSON.stringify(id)};\n` + "// pad\n".repeat(40));
      return;
    }
    if (url.pathname === "/sse") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      for (let i = 1; i <= 4; i += 1) {
        res.write(`data: tick-${i}\n\n`);
        await new Promise((r) => setTimeout(r, 120));
      }
      res.end();
      return;
    }
    if (url.pathname === "/sse-infinite") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: open\n\n");
      const timer = setInterval(() => {
        if (!res.destroyed) res.write("data: beat\n\n");
      }, 200);
      res.on("close", () => {
        clearInterval(timer);
        sseAbortedOnLocal = true;
      });
      return;
    }
    if (url.pathname === "/upload" && req.method === "POST") {
      const body = await readBody(req);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ bytes: body.length, sha256: sha256(body) }));
      return;
    }
    if (url.pathname === "/download") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      // Stream in 192 KiB slices to exercise chunking + credit windows.
      for (let off = 0; off < downloadPayload.length; off += 192 * 1024) {
        res.write(downloadPayload.subarray(off, off + 192 * 1024));
      }
      res.end();
      return;
    }
    if (url.pathname === "/gzip") {
      res.writeHead(200, {
        "Content-Type": "text/plain",
        "Content-Encoding": "gzip",
        "Content-Length": String(gzipCompressed.length),
      });
      res.end(gzipCompressed);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has("vite-hmr") ? "vite-hmr" : false),
  });
  wss.on("connection", (ws, req) => {
    // Immediately push an early HMR frame on connect to exercise early-frame buffering.
    ws.send(JSON.stringify({ type: "connected", host: req.headers.host }));
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        ws.send(data, { binary: true });
      } else {
        const text = data.toString();
        ws.send(text === "ping" ? "app-ping-echo" : `echo:${text}`);
      }
    });
  });
  devServer.on("upgrade", (req, socket, head) => {
    if (req.url === "/hmr") {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    } else {
      socket.destroy();
    }
  });
  await new Promise((resolve) => devServer.listen(0, "127.0.0.1", resolve));
  devPort = devServer.address().port;

  // 3. Start IPv6-only local server (::1 only).
  ipv6Server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("hello-from-ipv6");
  });
  await new Promise((resolve) => ipv6Server.listen(0, "::1", resolve));
  const ipv6Port = ipv6Server.address().port;

  // 4. Start real Cloudflare workerd (wrangler dev) for apps/preview-relay.
  const relayPort = await freePort();
  const wranglerConfig = path.join(workDir, "wrangler.json");
  await writeFile(
    wranglerConfig,
    JSON.stringify({
      name: "deus-preview-relay-stress",
      main: path.resolve("apps/preview-relay/src/index.ts"),
      compatibility_date: "2025-01-01",
      compatibility_flags: ["nodejs_compat", "enable_request_signal"],
      vars: {
        ENVIRONMENT: "test",
        PREVIEW_HOST_SUFFIX: "localhost",
        RELAY_TICKET_JWKS: jwks,
      },
      durable_objects: {
        bindings: [{ name: "PREVIEW", class_name: "PreviewDO" }],
      },
      migrations: [{ tag: "v1", new_sqlite_classes: ["PreviewDO"] }],
    })
  );

  const wranglerBin = path.resolve("apps/preview-relay/node_modules/.bin/wrangler");
  wranglerProc = spawn(
    wranglerBin,
    [
      "dev",
      "--config",
      wranglerConfig,
      "--ip",
      "127.0.0.1",
      "--port",
      String(relayPort),
      "--persist-to",
      path.join(workDir, "state"),
      "--log-level",
      "error",
    ],
    {
      cwd: path.resolve("apps/preview-relay"),
      env: { ...process.env, CLOUDFLARE_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  wranglerProc.stdout.on("data", (d) => logs.push(d.toString()));
  wranglerProc.stderr.on("data", (d) => logs.push(d.toString()));

  await waitForHealth(relayPort, 20_000, () => logs.join(""));
  console.log(`[workerd] Preview relay ready on 127.0.0.1:${relayPort}`);

  // 5. Connect the real Mac backend preview tunnel service to local workerd.
  const fakeBackendPort = await freePort();
  _resetPreviewKeysForTest(null);
  setPreviewBlockedBackendPort(fakeBackendPort);
  _setPreviewTunnelTransportForTest({
    getRemoteAccessEnabled: () => true,
    getServerName: () => "Stress Mac",
    currentAccountSession: () => ({
      accountId: ACCOUNT_ID,
      cloudUrl: "https://cloud.test",
      sessionToken: "session-stress",
    }),
    obtainHostTicket: async () => ({ machineId: MACHINE_ID, ticket: await signHostTicket() }),
    getConfig: () => ({
      relayWsUrl: `ws://127.0.0.1:${relayPort}`,
      hostSuffix: "localhost",
      scheme: "http",
      relayPort,
    }),
  });

  const grant = await openLocalPreview(devPort);
  const previewUrl = new URL(grant.url);
  const previewHost = previewUrl.host;
  console.log(`[1] Preview opened -> ${grant.url}`);

  // ---- Test 1: Strict Host/Origin/Referer, multi Set-Cookie, Location redirect ----
  {
    const res = await httpRequest(relayPort, previewHost, "/strict", {
      headers: {
        origin: grant.url,
        referer: `${grant.url}/home`,
      },
    });
    const body = (await readBody(res)).toString();
    assert.equal(res.statusCode, 200, `Expected 200, got ${res.statusCode}: ${body}`);
    assert.equal(body, `<h1>ok:http://localhost:${devPort}/home</h1>`);
    assert.equal(res.headers["origin-agent-cluster"], "?1");
    assert.equal(res.headers["x-robots-tag"], "noindex, nofollow");
    assert.equal(res.headers["referrer-policy"], "same-origin");

    // Local app's own /health route must NOT be shadowed by the relay's /health handler.
    const appHealthRes = await httpRequest(relayPort, previewHost, "/health");
    assert.equal(appHealthRes.statusCode, 200);
    assert.equal(JSON.parse((await readBody(appHealthRes)).toString()).appHealth, true);
    const relayHealth = await fetch(`http://127.0.0.1:${relayPort}/health`);
    assert.equal((await relayHealth.json()).service, "deus-preview-relay");

    const cookies = res.headers["set-cookie"];
    assert.ok(Array.isArray(cookies) && cookies.length === 2, `Expected 2 cookies, got ${cookies}`);
    assert.ok(!cookies[0].toLowerCase().includes("domain="), "Domain must be stripped");

    const redir = await httpRequest(relayPort, previewHost, "/redir");
    await readBody(redir);
    assert.equal(redir.statusCode, 302);
    assert.equal(redir.headers.location, `${grant.url}/after?x=1`);
    console.log(
      "PASS 1: Strict Host/Origin/Referer rewrite, multi Set-Cookie, Location redirect, security headers"
    );
  }

  // ---- Test 2: Null-body statuses (304, 204, HEAD) ----
  {
    const r304 = await httpRequest(relayPort, previewHost, "/not-modified");
    assert.equal(r304.statusCode, 304);
    assert.equal((await readBody(r304)).length, 0);

    const r204 = await httpRequest(relayPort, previewHost, "/no-content");
    assert.equal(r204.statusCode, 204);
    assert.equal((await readBody(r204)).length, 0);

    const rHead = await httpRequest(relayPort, previewHost, "/mod/head.js", { method: "HEAD" });
    assert.equal(rHead.statusCode, 200);
    assert.equal((await readBody(rHead)).length, 0);
    console.log(
      "PASS 2: Null-body responses (304, 204, HEAD) handled without workerd TransformStream crash"
    );
  }

  // ---- Test 3: Vite Cold-Reload Burst (150 concurrent ESM requests!) ----
  {
    const count = 150;
    const t0 = performance.now();
    const durations = [];
    const results = await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const s = performance.now();
        const res = await httpRequest(relayPort, previewHost, `/mod/file-${i}.js`);
        const body = (await readBody(res)).toString();
        durations.push(performance.now() - s);
        assert.equal(res.statusCode, 200, `mod ${i} failed with ${res.statusCode}`);
        assert.ok(body.startsWith(`export const id = "file-${i}.js";`), `wrong body for mod ${i}`);
        return body.length;
      })
    );
    const totalMs = Math.round(performance.now() - t0);
    durations.sort((a, b) => a - b);
    const p50 = Math.round(durations[Math.floor(durations.length * 0.5)]);
    const p95 = Math.round(durations[Math.floor(durations.length * 0.95)]);
    assert.equal(results.length, count);
    console.log(
      `PASS 3: Vite burst (${count} concurrent ESM requests) -> 150/150 OK in ${totalMs}ms (p50=${p50}ms, p95=${p95}ms)`
    );
  }

  // ---- Test 4: Live SSE streaming (incremental delivery + abort propagation) ----
  {
    const sseRes = await httpRequest(relayPort, previewHost, "/sse");
    assert.equal(sseRes.statusCode, 200);
    const arrivedAt = [];
    let collected = "";
    for await (const chunk of sseRes) {
      arrivedAt.push(performance.now());
      collected += chunk.toString();
    }
    assert.ok(arrivedAt.length >= 3, `Expected incremental SSE chunks, got ${arrivedAt.length}`);
    assert.ok(
      arrivedAt.at(-1) - arrivedAt[0] >= 200,
      "SSE chunks arrived all buffered instead of streamed"
    );
    assert.ok(collected.includes("tick-1") && collected.includes("tick-4"));

    // Abort propagation: open infinite SSE, read first chunk, destroy client socket, verify local server notices.
    await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: relayPort,
          path: "/sse-infinite",
          headers: { host: previewHost },
        },
        (res) => {
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        }
      );
      req.on("error", (err) => {
        if (err.code !== "ECONNRESET") reject(err);
      });
      req.end();
    });
    const abortDeadline = Date.now() + 2_000;
    while (!sseAbortedOnLocal && Date.now() < abortDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(
      sseAbortedOnLocal,
      true,
      "Local SSE server did not receive abort when client closed"
    );
    console.log(
      `PASS 4: Live SSE streamed incrementally (${arrivedAt.length} chunks) + client abort propagated to local server`
    );
  }

  // ---- Test 5: 3 MiB Streaming Upload + 3 MiB Streaming Download + Gzip passthrough ----
  {
    const uploadBuf = randomBytes(3 * 1024 * 1024);
    const uploadSha = sha256(uploadBuf);
    const tUp = performance.now();
    const upRes = await httpRequest(relayPort, previewHost, "/upload", {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(uploadBuf.length),
      },
      body: uploadBuf,
    });
    const upJson = JSON.parse((await readBody(upRes)).toString());
    const upMs = Math.round(performance.now() - tUp);
    assert.equal(upRes.statusCode, 200);
    assert.equal(upJson.bytes, uploadBuf.length);
    assert.equal(upJson.sha256, uploadSha);

    const tDown = performance.now();
    const downRes = await httpRequest(relayPort, previewHost, "/download");
    const downBuf = await readBody(downRes);
    const downMs = Math.round(performance.now() - tDown);
    assert.equal(downRes.statusCode, 200);
    assert.equal(downBuf.length, downloadPayload.length);
    assert.equal(sha256(downBuf), downloadSha);

    const gzRes = await httpRequest(relayPort, previewHost, "/gzip", {
      headers: { "accept-encoding": "gzip" },
    });
    const gzBuf = await readBody(gzRes);
    assert.equal(gzRes.statusCode, 200);
    assert.equal(gzRes.headers["content-encoding"], "gzip");
    assert.ok(
      gzBuf.equals(gzipCompressed),
      "Gzip bytes must stream untouched without double-decoding"
    );
    console.log(
      `PASS 5: 3 MiB upload (${upMs}ms), 3 MiB download (${downMs}ms), and raw gzip passthrough verified byte-for-byte`
    );
  }

  // ---- Test 6: Real WebSocket HMR Dial-Back Splice (vite-hmr + early frames + binary + raw "ping") ----
  let liveWsForRevoke = null;
  {
    const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/hmr`, ["vite-hmr"], {
      headers: { host: previewHost, origin: grant.url },
    });
    const inbox = [];
    const waiters = [];
    ws.on("message", (data, isBinary) => {
      const msg = { data, isBinary };
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else inbox.push(msg);
    });
    const nextMsg = (label) => {
      if (inbox.length > 0) return Promise.resolve(inbox.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for WS message (${label})`)),
          5_000
        );
        waiters.push((msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    };
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out opening HMR WS")), 10_000);
      ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.equal(ws.protocol, "vite-hmr", `Expected vite-hmr subprotocol, got ${ws.protocol}`);

    // Early frame sent by server immediately on connection:
    const early = await nextMsg("early");
    assert.equal(early.isBinary, false);
    assert.deepEqual(JSON.parse(early.data.toString()), {
      type: "connected",
      host: `localhost:${devPort}`,
    });

    // Raw text "ping" must reach the local app (NOT be swallowed by DO auto-response):
    ws.send("ping");
    const pingReply = await nextMsg("ping");
    assert.equal(pingReply.data.toString(), "app-ping-echo");

    // Normal text JSON + binary ArrayBuffer:
    ws.send("hmr-update");
    assert.equal((await nextMsg("text")).data.toString(), "echo:hmr-update");

    const binPayload = Buffer.from([0, 1, 2, 255, 128, 42]);
    ws.send(binPayload, { binary: true });
    const binReply = await nextMsg("binary");
    assert.equal(binReply.isBinary, true);
    assert.ok(Buffer.from(binReply.data).equals(binPayload));

    liveWsForRevoke = ws;
    console.log(
      "PASS 6: WebSocket HMR dial-back splice (vite-hmr subprotocol, early frame, raw 'ping', text & binary)"
    );
  }

  // ---- Test 7: IPv6-only (::1) local server fallback ----
  {
    const v6Grant = await openLocalPreview(ipv6Port);
    const v6Host = new URL(v6Grant.url).host;
    const res = await httpRequest(relayPort, v6Host, "/");
    const text = (await readBody(res)).toString();
    assert.equal(res.statusCode, 200);
    assert.equal(text, "hello-from-ipv6");
    closeLocalPreview(ipv6Port);
    console.log("PASS 7: IPv6-only (::1) server reached seamlessly via loopback fallback");
  }

  // ---- Test 8: Dead port 503 branded error page (never 502), SSRF block, wrong key 404, live revocation ----
  {
    // SSRF guard: Deus's own backend port refused.
    await assert.rejects(
      () => openLocalPreview(fakeBackendPort),
      /Cannot forward Deus's own backend port/
    );

    // Dead port returns branded 503 HTML for browsers and 503 JSON for API clients (never 502).
    const deadPort = await freePort();
    const deadGrant = await openLocalPreview(deadPort);
    const deadHost = new URL(deadGrant.url).host;
    const htmlErr = await httpRequest(relayPort, deadHost, "/", {
      headers: { accept: "text/html" },
    });
    const htmlErrBody = (await readBody(htmlErr)).toString();
    assert.equal(htmlErr.statusCode, 503);
    assert.ok(htmlErrBody.includes(`Nothing is listening on port ${deadPort}`));
    assert.ok(htmlErrBody.includes("Stress Mac"));

    const jsonErr = await httpRequest(relayPort, deadHost, "/api", {
      headers: { accept: "application/json" },
    });
    assert.equal(jsonErr.statusCode, 503);
    assert.ok(
      (await readBody(jsonErr)).toString().includes(`Nothing is listening on port ${deadPort}`)
    );
    closeLocalPreview(deadPort);

    // Wrong key -> 404.
    const badHost = `${devPort}-${MACHINE_ID}-${"0".repeat(32)}.localhost:${relayPort}`;
    const badRes = await httpRequest(relayPort, badHost, "/strict");
    await readBody(badRes);
    assert.equal(badRes.statusCode, 404);

    // Live revocation closes active HMR WebSocket immediately and returns 404 for subsequent HTTP.
    const wsClosed = new Promise((resolve) => liveWsForRevoke.once("close", resolve));
    assert.deepEqual(closeLocalPreview(devPort), { closed: true });
    await Promise.race([
      wsClosed,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Live WS not closed on revoke")), 3000)
      ),
    ]);
    const afterRevoke = await httpRequest(relayPort, previewHost, "/strict");
    await readBody(afterRevoke);
    assert.ok(afterRevoke.statusCode === 404 || afterRevoke.statusCode === 503);
    console.log(
      "PASS 8: Dead port branded 503 (never 502), SSRF block, wrong-key 404, and live WS revocation"
    );
  }

  console.log("\nALL 8 REAL-WORKERD PREVIEW TUNNEL STRESS CHECKS PASSED!");
} finally {
  closeAllLocalPreviews();
  setPreviewBlockedBackendPort(null);
  _setPreviewTunnelTransportForTest(null);
  wss?.close();
  devServer?.close();
  ipv6Server?.close();
  if (wranglerProc) {
    wranglerProc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
  }
  await rm(workDir, { recursive: true, force: true });
}
