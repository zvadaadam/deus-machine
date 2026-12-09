#!/usr/bin/env tsx
// Interactive & automated CLI for developing and stress-testing Deus Remote Localhost Preview
// against a real local Cloudflare `workerd` (wrangler dev) instance + real Mac preview tunnel
// + real Playwright Chromium across multiple real app architectures.
//
// Usage:
//   bun run preview:cli dev <port> [--open]      Forward an existing localhost:<port> through local workerd
//   bun run preview:cli dev --demo [--open]      Start a real Vite HMR demo app + forward through local workerd
//   bun run preview:cli matrix                   Run full 5-app real-Chromium + workerd E2E verification matrix

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { chromium } from "playwright";
import {
  _dropPreviewTunnelForTest,
  _resetPreviewKeysForTest,
  _setPreviewTunnelTransportForTest,
  closeAllLocalPreviews,
  closeLocalPreview,
  openLocalPreview,
  setPreviewBlockedBackendPort,
} from "../apps/backend/src/services/preview";
import { scanOsListeningPorts } from "../apps/backend/src/services/local-port-scanner";
import { getRecentRelayEvents } from "../apps/backend/src/services/relay-log";

const MACHINE_ID = "0123456789abcdef";
const ACCOUNT_ID = "user_preview_cli";
const REPO_ROOT = path.resolve(import.meta.dirname, "..");

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not allocate free port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function sha256(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function waitForHttp(url: string, timeoutMs: number, getLogs?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.status < 500) return;
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const extra = getLogs ? `\n${getLogs()}` : "";
  throw new Error(`Timed out waiting for ${url}${extra}`);
}

interface LocalPreviewRelayHandle {
  port: number;
  workDir: string;
  signHostTicket: () => Promise<string>;
  stop: () => Promise<void>;
}

/** Boot a real local Cloudflare workerd instance of apps/preview-relay with ephemeral ES256 keys. */
async function startLocalPreviewRelay(): Promise<LocalPreviewRelayHandle> {
  const workDir = await mkdtemp(path.join(tmpdir(), "deus-preview-cli-"));
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const pubJwk = { ...(await exportJWK(publicKey)), kid: "cli-k1", alg: "ES256", use: "sig" };
  const jwks = JSON.stringify({ keys: [pubJwk] });

  const signHostTicket = async () =>
    new SignJWT({ mid: MACHINE_ID, role: "host" })
      .setProtectedHeader({ alg: "ES256", typ: "deus-relay-ticket+jwt", kid: "cli-k1" })
      .setIssuer("deus-cloud")
      .setAudience("deus-relay")
      .setSubject(ACCOUNT_ID)
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

  const port = await freePort();
  const wranglerConfig = path.join(workDir, "wrangler.toml");
  const entry = path.join(REPO_ROOT, "apps/preview-relay/src/index.ts");
  await writeFile(
    wranglerConfig,
    `name = "deus-preview-cli"
main = ${JSON.stringify(entry)}
compatibility_date = "2025-01-01"
compatibility_flags = ["nodejs_compat", "enable_request_signal"]

[vars]
ENVIRONMENT = "development"
PREVIEW_HOST_SUFFIX = "localhost"
RELAY_TICKET_JWKS = '${jwks}'

[durable_objects]
bindings = [{ name = "PREVIEW", class_name = "PreviewDO" }]

[[migrations]]
tag = "v1"
new_sqlite_classes = ["PreviewDO"]
`
  );

  const wranglerBin = path.join(REPO_ROOT, "apps/preview-relay/node_modules/.bin/wrangler");
  const logs: string[] = [];
  const proc = spawn(
    wranglerBin,
    [
      "dev",
      "--config",
      wranglerConfig,
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      path.join(workDir, "state"),
      "--log-level",
      "error",
    ],
    {
      cwd: path.join(REPO_ROOT, "apps/preview-relay"),
      env: { ...process.env, CLOUDFLARE_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  proc.stdout.on("data", (d) => logs.push(d.toString()));
  proc.stderr.on("data", (d) => logs.push(d.toString()));

  await waitForHttp(`http://127.0.0.1:${port}/health`, 25_000, () => logs.join(""));

  const stop = async () => {
    proc.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        proc.kill("SIGKILL");
        resolve();
      }, 3_000);
      proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  };

  return { port, workDir, signHostTicket, stop };
}

interface ViteDemoHandle {
  port: number;
  dir: string;
  proc: ChildProcess;
  updateApp: (version: number, accentHex: string) => Promise<void>;
  stop: () => Promise<void>;
}

/** Spawn a REAL Vite dev server (`node_modules/.bin/vite`) with true JS/CSS HMR. */
async function startRealViteDemo(preferredPort?: number): Promise<ViteDemoHandle> {
  const dir = await mkdtemp(path.join(tmpdir(), "deus-vite-demo-"));
  const srcDir = path.join(dir, "src");
  await mkdir(srcDir, { recursive: true });
  const port = preferredPort ?? (await freePort());

  await writeFile(
    path.join(dir, "index.html"),
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Deus Vite HMR Demo</title>
</head>
<body>
  <main>
    <h1 id="heading">Loading...</h1>
    <p id="version">v0</p>
    <p id="hmr-count">0</p>
  </main>
  <script type="module" src="/src/main.ts"></script>
</body>
</html>
`
  );

  await writeFile(
    path.join(srcDir, "style.css"),
    `body { background-color: #111827; color: #f9fafb; font-family: system-ui, sans-serif; }
#heading { color: rgb(56, 189, 248); }
`
  );

  await writeFile(
    path.join(srcDir, "content.ts"),
    `export const label = "Vite HMR v1";
export const version = 1;
`
  );

  await writeFile(
    path.join(srcDir, "main.ts"),
    `import "./style.css";
import { label, version } from "./content";

function render(nextLabel: string, nextVersion: number) {
  const h = document.getElementById("heading");
  const v = document.getElementById("version");
  if (h) h.textContent = nextLabel;
  if (v) v.textContent = "v" + nextVersion;
}

render(label, version);

if (import.meta.hot) {
  import.meta.hot.accept("./content", (mod) => {
    if (!mod) return;
    const countEl = document.getElementById("hmr-count");
    const nextCount = Number(countEl?.textContent || "0") + 1;
    if (countEl) countEl.textContent = String(nextCount);
    render(mod.label, mod.version);
  });
}
`
  );

  const viteBin = path.join(REPO_ROOT, "node_modules/.bin/vite");
  const logs: string[] = [];
  const proc = spawn(viteBin, ["--port", String(port), "--strictPort", "--host", "127.0.0.1"], {
    cwd: dir,
    env: { ...process.env, FORCE_COLOR: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => logs.push(d.toString()));
  proc.stderr.on("data", (d) => logs.push(d.toString()));

  await waitForHttp(`http://127.0.0.1:${port}/`, 20_000, () => logs.join(""));

  const updateApp = async (version: number, accentHex: string) => {
    await writeFile(
      path.join(srcDir, "content.ts"),
      `export const label = "Vite HMR v${version}";
export const version = ${version};
`
    );
    await writeFile(
      path.join(srcDir, "style.css"),
      `body { background-color: #111827; color: #f9fafb; font-family: system-ui, sans-serif; }
#heading { color: ${accentHex}; }
`
    );
  };

  const stop = async () => {
    proc.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        proc.kill("SIGKILL");
        resolve();
      }, 3_000);
      proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  };

  return { port, dir, proc, updateApp, stop };
}

function wireTunnelTransport(relay: LocalPreviewRelayHandle, blockedBackendPort: number): void {
  _resetPreviewKeysForTest(null);
  setPreviewBlockedBackendPort(blockedBackendPort);
  _setPreviewTunnelTransportForTest({
    getRemoteAccessEnabled: () => true,
    getServerName: () => "Deus Preview CLI Mac",
    currentAccountSession: () => ({
      accountId: ACCOUNT_ID,
      cloudUrl: "https://cloud.local",
      sessionToken: "cli-session",
    }),
    obtainHostTicket: async () => ({
      machineId: MACHINE_ID,
      ticket: await relay.signHostTicket(),
    }),
    getConfig: () => ({
      relayWsUrl: `ws://127.0.0.1:${relay.port}`,
      hostSuffix: "localhost",
      scheme: "http",
      relayPort: relay.port,
    }),
  });
}

// ---- Command: `dev` ----

async function runDev(args: string[]): Promise<void> {
  const useDemo = args.includes("--demo");
  const autoOpen = args.includes("--open");
  const explicitPortArg = args.find((a) => /^\d+$/.test(a));
  if (!useDemo && !explicitPortArg) {
    console.error(
      "Usage: bun run preview:cli dev <port> [--open]  OR  bun run preview:cli dev --demo [--open]"
    );
    process.exit(1);
  }

  console.log("[preview-cli] Starting local Cloudflare workerd preview relay...");
  const relay = await startLocalPreviewRelay();
  let demo: ViteDemoHandle | null = null;
  let versionCounter = 1;

  const cleanup = async () => {
    console.log("\n[preview-cli] Shutting down...");
    closeAllLocalPreviews();
    _setPreviewTunnelTransportForTest(null);
    await demo?.stop();
    await relay.stop();
  };

  try {
    const blockedPort = await freePort();
    wireTunnelTransport(relay, blockedPort);

    let targetPort: number;
    if (useDemo) {
      console.log("[preview-cli] Starting real Vite HMR demo app...");
      demo = await startRealViteDemo();
      targetPort = demo.port;
    } else {
      targetPort = Number(explicitPortArg);
    }

    let grant = await openLocalPreview(targetPort);
    console.log(`\n  Local app:     http://localhost:${targetPort}`);
    console.log(`  Preview URL:   ${grant.url}`);
    console.log(`  Relay health:  http://127.0.0.1:${relay.port}/health\n`);
    console.log("Interactive keys:");
    if (demo) console.log("  [r] Edit demo source file (triggers live Vite HMR auto-reload)");
    console.log("  [d] Drop preview tunnel socket (test automatic reconnect)");
    console.log("  [k] Rotate capability key live (revokes old URL immediately)");
    console.log("  [l] Print recent structured preview events");
    console.log("  [q] Quit\n");

    if (autoOpen && process.platform === "darwin") {
      spawn("open", [grant.url], { stdio: "ignore" }).unref();
    }

    await new Promise<void>((resolve) => {
      const done = () => {
        if (process.stdin.isTTY) process.stdin.setRawMode(false);
        process.stdin.pause();
        resolve();
      };
      process.once("SIGINT", done);
      process.once("SIGTERM", done);

      if (process.stdin.isTTY) {
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.on("data", async (buf) => {
          const ch = buf.toString("utf8");
          if (ch === "\u0003" || ch === "q") {
            done();
            return;
          }
          if (ch === "r" && demo) {
            versionCounter += 1;
            const colors = [
              "rgb(56, 189, 248)",
              "rgb(74, 222, 128)",
              "rgb(251, 191, 36)",
              "rgb(244, 114, 182)",
            ];
            const accent = colors[versionCounter % colors.length]!;
            await demo.updateApp(versionCounter, accent);
            console.log(`[hmr] Updated src/content.ts -> Vite HMR v${versionCounter} (${accent})`);
          } else if (ch === "d") {
            const dropped = _dropPreviewTunnelForTest();
            console.log(`[fault] Dropped preview tunnel socket=${dropped}; watching reconnect...`);
          } else if (ch === "k") {
            grant = await openLocalPreview(targetPort, { rotate: true });
            console.log(`[rotate] New Preview URL: ${grant.url}`);
          } else if (ch === "l") {
            console.log(JSON.stringify(getRecentRelayEvents().slice(-10), null, 2));
          }
        });
      }
    });
  } finally {
    await cleanup();
  }
}

// ---- Command: `matrix` (Full 5-App Real-Browser + workerd E2E Matrix) ----

async function runMatrix(): Promise<void> {
  const startedAt = Date.now();
  console.log("[matrix] Booting local Cloudflare workerd preview relay...");
  const relay = await startLocalPreviewRelay();

  const serversToClose: http.Server[] = [];
  let viteDemo: ViteDemoHandle | null = null;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

  const trackServer = (srv: http.Server) => {
    serversToClose.push(srv);
    return srv;
  };

  try {
    const blockedPort = await freePort();
    wireTunnelTransport(relay, blockedPort);

    browser = await chromium.launch({ headless: true });

    // =========================================================================
    // APP 1: REAL VITE DEV SERVER (ESM burst + true Vite HMR + tunnel drop recovery)
    // =========================================================================
    {
      console.log("\n[App 1] Real Vite dev server + true HMR + tunnel drop/reconnect...");
      // Choose an unusual non-KNOWN_PORTS port (5199 or freePort) to also verify OS auto-port detection!
      viteDemo = await startRealViteDemo();
      const grant = await openLocalPreview(viteDemo.port);

      const context = await browser.newContext();
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (e) => pageErrors.push(e.message));

      const wsConnected = new Promise<void>((resolve) => {
        page.on("websocket", (ws) => {
          if (ws.url().includes(new URL(grant.url).host)) resolve();
        });
      });

      await page.goto(grant.url, { waitUntil: "networkidle" });
      await page.waitForFunction(
        () => document.getElementById("heading")?.textContent === "Vite HMR v1",
        null,
        { timeout: 10_000 }
      );
      await Promise.race([
        wsConnected,
        new Promise((_, rej) =>
          setTimeout(() => rej(new Error("Vite HMR WS never opened")), 8_000)
        ),
      ]);

      // Plant an in-memory JS sentinel — true Vite HMR updates DOM/CSS WITHOUT reloading the page!
      await page.evaluate(() => {
        (window as unknown as Record<string, string>).__deusHmrSentinel = "alive-no-reload";
      });

      // Edit source file & CSS on disk -> verify automatic live HMR update!
      await viteDemo.updateApp(2, "rgb(74, 222, 128)");
      await page.waitForFunction(
        () =>
          document.getElementById("heading")?.textContent === "Vite HMR v2" &&
          Number(document.getElementById("hmr-count")?.textContent) >= 1 &&
          getComputedStyle(document.getElementById("heading")!).color === "rgb(74, 222, 128)",
        null,
        { timeout: 12_000 }
      );
      const sentinel = await page.evaluate(
        () => (window as unknown as Record<string, string>).__deusHmrSentinel
      );
      assert.equal(
        sentinel,
        "alive-no-reload",
        "Vite HMR should hot-update without full page reload"
      );

      // Simulate a preview tunnel drop -> wait for automatic reconnect -> edit again!
      assert.equal(_dropPreviewTunnelForTest(), true);
      // Wait for Mac backend's backoff reconnect (base ~1s) and Vite client's HMR reconnect.
      await new Promise((r) => setTimeout(r, 2_500));
      await viteDemo.updateApp(3, "rgb(251, 191, 36)");
      await page.waitForFunction(
        () => document.getElementById("heading")?.textContent === "Vite HMR v3",
        null,
        { timeout: 15_000 }
      );
      assert.equal(pageErrors.length, 0, `Unexpected Vite page errors: ${pageErrors.join("; ")}`);

      // Also verify OS automatic port detection finds our live Vite process on its dynamic port
      // AND attributes its cwd directly to viteDemo.dir!
      const osScan = await scanOsListeningPorts({
        knownPorts: new Set([3000, 5173]),
        ignoredPorts: new Set([blockedPort]),
        workspaces: [{ id: "ws-vite-demo", path: viteDemo.dir }],
      });
      if (osScan.status === "ok") {
        const found = osScan.listeners.find((l) => l.port === viteDemo!.port);
        assert.ok(found, `OS port scanner should find Vite on dynamic port :${viteDemo.port}`);
        assert.equal(
          found.workspaceId,
          "ws-vite-demo",
          `Expected Vite cwd attribution to ws-vite-demo (cwd=${found.cwd}, dir=${viteDemo.dir})`
        );
      }

      await context.close();
      console.log(
        `  PASS App 1: Real Vite HMR (v1 -> v2 in-place without reload -> tunnel drop -> v3 auto-updated) + OS auto-port detection (:${viteDemo.port})`
      );
    }

    // =========================================================================
    // APP 2: STRICT SECURITY-HEADER + COOKIE AUTH APP (Rails / Django / Next Server Actions)
    // =========================================================================
    {
      console.log(
        "\n[App 2] Strict auth/CSRF app + X-Frame-Options/CSP iframe + Referrer-Policy..."
      );
      let externalRefererSeen: string | undefined = "__not_called__";
      const externalServer = trackServer(
        http.createServer((req, res) => {
          externalRefererSeen = req.headers.referer;
          res.writeHead(200, { "Content-Type": "image/svg+xml" });
          res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>`);
        })
      );
      await new Promise<void>((r) => externalServer.listen(0, "127.0.0.1", r));
      const externalPort = (externalServer.address() as net.AddressInfo).port;

      let authPort = 0;
      const authServer = trackServer(
        http.createServer((req, res) => {
          const url = new URL(req.url ?? "/", `http://localhost:${authPort}`);
          // Strict Host validation (like Vite 6 / Rails / Django ALLOWED_HOSTS)
          if (req.headers.host !== `localhost:${authPort}`) {
            res.writeHead(403, { "Content-Type": "text/plain" });
            res.end(`Forbidden Host: ${req.headers.host}`);
            return;
          }
          // App's own /health endpoint (must NOT be shadowed by relay's /health!)
          if (url.pathname === "/health") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ app: "strict-auth", ok: true }));
            return;
          }
          if (url.pathname === "/login" && req.method === "POST") {
            // Strict Origin check (like Next.js Server Actions / Rails CSRF)
            if (req.headers.origin !== `http://localhost:${authPort}`) {
              res.writeHead(403, { "Content-Type": "text/plain" });
              res.end(`CSRF Origin mismatch: ${req.headers.origin}`);
              return;
            }
            res.writeHead(302, {
              "Set-Cookie": [
                "sid=secret-session-42; Domain=localhost; Path=/; HttpOnly; SameSite=Lax",
                "theme=dark; Path=/; SameSite=Lax",
              ],
              Location: `http://localhost:${authPort}/dashboard`,
            });
            res.end();
            return;
          }
          if (url.pathname === "/dashboard") {
            const cookie = req.headers.cookie ?? "";
            const authed =
              cookie.includes("sid=secret-session-42") && cookie.includes("theme=dark");
            res.writeHead(200, {
              "Content-Type": "text/html; charset=utf-8",
              "X-Frame-Options": "DENY",
              "Content-Security-Policy":
                "default-src 'self' http://127.0.0.1:*; script-src 'self' 'unsafe-inline'; img-src * data:; frame-ancestors 'self'",
            });
            res.end(
              `<!doctype html><html><body><h1 id="status">${authed ? "AUTHED_DASHBOARD" : "ANON"}</h1><img src="http://127.0.0.1:${externalPort}/pixel.svg" /></body></html>`
            );
            return;
          }
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "X-Frame-Options": "DENY",
            "Content-Security-Policy":
              "default-src 'self'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
          });
          res.end(`<!doctype html><html><body>
            <h1 id="title">Strict Login</h1>
            <form method="POST" action="/login"><button id="submit" type="submit">Sign In</button></form>
          </body></html>`);
        })
      );
      await new Promise<void>((r) => authServer.listen(0, "127.0.0.1", r));
      authPort = (authServer.address() as net.AddressInfo).port;

      // Cross-origin frame host simulating Deus web app embedding the preview in an <iframe>.
      const frameHost = trackServer(
        http.createServer((req, res) => {
          const target = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("src") ?? "";
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            `<!doctype html><html><body><iframe id="preview-frame" src="${target}" style="width:600px;height:400px"></iframe></body></html>`
          );
        })
      );
      await new Promise<void>((r) => frameHost.listen(0, "127.0.0.1", r));
      const frameHostPort = (frameHost.address() as net.AddressInfo).port;

      const grant = await openLocalPreview(authPort);
      const context = await browser.newContext();
      const page = await context.newPage();

      // Verify app's /health isn't shadowed by relay /health
      const healthRes = await page.request.get(`${grant.url}/health`);
      assert.equal(healthRes.status(), 200);
      assert.deepEqual(await healthRes.json(), { app: "strict-auth", ok: true });

      // Top-level login + 302 redirect + cookie persistence across reload + Referrer-Policy protection
      await page.goto(grant.url, { waitUntil: "networkidle" });
      await page.click("#submit");
      await page.waitForFunction(
        () => document.getElementById("status")?.textContent === "AUTHED_DASHBOARD",
        null,
        { timeout: 10_000 }
      );
      await page.reload({ waitUntil: "networkidle" });
      assert.equal(await page.textContent("#status"), "AUTHED_DASHBOARD");
      // External asset MUST NOT receive Referer containing the preview capability origin!
      assert.equal(
        externalRefererSeen,
        undefined,
        `External image leaked preview Referer: ${externalRefererSeen}`
      );

      // Cross-origin <iframe> test: even though the app sent X-Frame-Options: DENY AND
      // CSP frame-ancestors 'none', Deus's header rewriter lets it render inside Deus's frame!
      const framePage = await context.newPage();
      await framePage.goto(
        `http://127.0.0.1:${frameHostPort}/?src=${encodeURIComponent(grant.url)}`,
        { waitUntil: "networkidle" }
      );
      const frameEl = framePage.frameLocator("#preview-frame");
      await frameEl.locator("#title").waitFor({ timeout: 10_000 });
      assert.equal(await frameEl.locator("#title").textContent(), "Strict Login");

      await context.close();
      closeLocalPreview(authPort);
      console.log(
        "  PASS App 2: Strict Host/Origin CSRF login, multi Set-Cookie, /health passthrough, zero Referer leak, X-Frame-Options/CSP iframe render"
      );
    }

    // =========================================================================
    // APP 3: STREAMING SSE + 3 MiB UPLOAD/DOWNLOAD + GZIP + NULL-BODY APP
    // =========================================================================
    {
      console.log("\n[App 3] Streaming SSE + 3 MiB upload/download + gzip + null-body...");
      const downloadBytes = randomBytes(3 * 1024 * 1024);
      const downloadSha = sha256(downloadBytes);
      const gzipText = "Deus streaming preview gzip verification payload! ".repeat(200);
      const gzipBuf = gzipSync(Buffer.from(gzipText));
      let sseClosedOnLocal = false;

      const streamServer = trackServer(
        http.createServer(async (req, res) => {
          const url = new URL(req.url ?? "/", "http://localhost");
          if (url.pathname === "/sse") {
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
            });
            for (let i = 1; i <= 4; i++) {
              res.write(`data: event-${i}\n\n`);
              await new Promise((r) => setTimeout(r, 100));
            }
            res.end();
            return;
          }
          if (url.pathname === "/sse-open") {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write("data: hello\n\n");
            const t = setInterval(() => {
              if (!res.destroyed) res.write("data: tick\n\n");
            }, 150);
            res.on("close", () => {
              clearInterval(t);
              sseClosedOnLocal = true;
            });
            return;
          }
          if (url.pathname === "/upload" && req.method === "POST") {
            const chunks: Buffer[] = [];
            for await (const c of req) chunks.push(Buffer.from(c));
            const full = Buffer.concat(chunks);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ bytes: full.length, sha256: sha256(full) }));
            return;
          }
          if (url.pathname === "/download") {
            res.writeHead(200, { "Content-Type": "application/octet-stream" });
            for (let off = 0; off < downloadBytes.length; off += 192 * 1024) {
              res.write(downloadBytes.subarray(off, off + 192 * 1024));
            }
            res.end();
            return;
          }
          if (url.pathname === "/gzip") {
            res.writeHead(200, {
              "Content-Type": "text/plain; charset=utf-8",
              "Content-Encoding": "gzip",
              "Content-Length": String(gzipBuf.length),
            });
            res.end(gzipBuf);
            return;
          }
          if (url.pathname === "/204") {
            res.writeHead(204);
            res.end();
            return;
          }
          if (url.pathname === "/304") {
            res.writeHead(304, { ETag: '"etag-1"' });
            res.end();
            return;
          }
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body><ul id="events"></ul></body></html>`);
        })
      );
      await new Promise<void>((r) => streamServer.listen(0, "127.0.0.1", r));
      const streamPort = (streamServer.address() as net.AddressInfo).port;

      const grant = await openLocalPreview(streamPort);
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(grant.url, { waitUntil: "networkidle" });

      // Live EventSource in Chromium + abort propagation
      const sseEvents = await page.evaluate(
        () =>
          new Promise<string[]>((resolve, reject) => {
            const seen: string[] = [];
            const es = new EventSource("/sse");
            es.onmessage = (e) => {
              seen.push(e.data);
              if (seen.length === 4) {
                es.close();
                resolve(seen);
              }
            };
            es.onerror = () => {
              if (seen.length < 4) reject(new Error("SSE failed early"));
            };
          })
      );
      assert.deepEqual(sseEvents, ["event-1", "event-2", "event-3", "event-4"]);

      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            const es = new EventSource("/sse-open");
            es.onmessage = () => {
              es.close();
              resolve();
            };
          })
      );
      for (let i = 0; i < 30 && !sseClosedOnLocal; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(sseClosedOnLocal, true, "Closing EventSource must abort local SSE handler");

      // 3 MiB browser upload + 3 MiB download + gzip + 204/304/HEAD
      const uploadBytes = randomBytes(3 * 1024 * 1024);
      const expectedUploadSha = sha256(uploadBytes);
      const uploadRes = await page.request.post(`${grant.url}/upload`, {
        data: uploadBytes,
        headers: { "Content-Type": "application/octet-stream" },
      });
      assert.deepEqual(await uploadRes.json(), {
        bytes: uploadBytes.length,
        sha256: expectedUploadSha,
      });

      const dlRes = await page.request.get(`${grant.url}/download`);
      const dlBody = await dlRes.body();
      assert.equal(sha256(dlBody), downloadSha);

      const gzipResult = await page.evaluate(async () => (await fetch("/gzip")).text());
      assert.equal(gzipResult, gzipText);

      assert.equal((await page.request.get(`${grant.url}/204`)).status(), 204);
      assert.equal((await page.request.get(`${grant.url}/304`)).status(), 304);
      assert.equal((await page.request.head(`${grant.url}/`)).status(), 200);

      await context.close();
      closeLocalPreview(streamPort);
      console.log(
        "  PASS App 3: Chromium EventSource SSE + abort, 3 MiB upload/download SHA-256, raw gzip, 204/304/HEAD"
      );
    }

    // =========================================================================
    // APP 4: IPv6-ONLY (::1) APP
    // =========================================================================
    {
      console.log("\n[App 4] IPv6-only (::1) local server...");
      const ipv6Server = trackServer(
        http.createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body><h1 id="v6">HELLO_IPV6_ONLY</h1></body></html>`);
        })
      );
      await new Promise<void>((r) => ipv6Server.listen(0, "::1", r));
      const ipv6Port = (ipv6Server.address() as net.AddressInfo).port;

      const grant = await openLocalPreview(ipv6Port);
      const page = await browser.newPage();
      await page.goto(grant.url, { waitUntil: "networkidle" });
      assert.equal(await page.textContent("#v6"), "HELLO_IPV6_ONLY");
      await page.close();
      closeLocalPreview(ipv6Port);
      console.log("  PASS App 4: IPv6-only (::1) app loaded cleanly in Chromium");
    }

    // =========================================================================
    // APP 5: MULTI-PORT, STABLE KEYS (localStorage SURVIVES!), LIVE ROTATION & BRANDED 503
    // =========================================================================
    {
      console.log(
        "\n[App 5] Multi-port + stable key localStorage persistence + live rotation + 503..."
      );
      const mkSimpleServer = async (label: string) => {
        const srv = trackServer(
          http.createServer((_req, res) => {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(`<!doctype html><html><body><h1 id="lbl">${label}</h1></body></html>`);
          })
        );
        await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
        return { srv, port: (srv.address() as net.AddressInfo).port };
      };

      const appA = await mkSimpleServer("APP_A");
      const appB = await mkSimpleServer("APP_B");

      const grantA = await openLocalPreview(appA.port);
      const grantB1 = await openLocalPreview(appB.port);
      assert.notEqual(grantA.url, grantB1.url);

      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(grantB1.url, { waitUntil: "networkidle" });
      assert.equal(await page.textContent("#lbl"), "APP_B");
      await page.evaluate(() => localStorage.setItem("deus_dev_token", "persisted-123"));

      // Close A -> B keeps working!
      closeLocalPreview(appA.port);
      assert.equal((await page.request.get(grantA.url)).status(), 404);
      assert.equal((await page.request.get(grantB1.url)).status(), 200);

      // Close B & reopen B -> SAME stable origin -> localStorage survives!
      closeLocalPreview(appB.port);
      const grantB2 = await openLocalPreview(appB.port);
      assert.equal(
        grantB2.url,
        grantB1.url,
        "Stable HMAC key should keep origin identical on reopen"
      );
      await page.goto(grantB2.url, { waitUntil: "networkidle" });
      assert.equal(
        await page.evaluate(() => localStorage.getItem("deus_dev_token")),
        "persisted-123",
        "localStorage must survive close & reopen"
      );

      // Explicit rotation -> new origin immediately works, old origin returns 404!
      const grantBRotated = await openLocalPreview(appB.port, { rotate: true });
      assert.notEqual(grantBRotated.url, grantB2.url);
      assert.equal((await page.request.get(grantB2.url)).status(), 404);
      assert.equal((await page.request.get(grantBRotated.url)).status(), 200);

      // Stop local server -> Deus branded 503 HTML page (never 502)
      await new Promise<void>((r) => appB.srv.close(() => r()));
      const deadRes = await page.request.get(grantBRotated.url, {
        headers: { Accept: "text/html" },
      });
      assert.equal(deadRes.status(), 503);
      const deadHtml = await deadRes.text();
      assert.ok(deadHtml.includes("Nothing is listening"), "Should render Deus branded 503 HTML");

      await context.close();
      console.log(
        "  PASS App 5: Multi-port isolation, stable localStorage across reopen, live key rotation, branded 503"
      );
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(`\nALL 5 REAL-APP CHROMIUM + WORKERD PREVIEW TESTS PASSED in ${elapsedSec}s!`);
  } finally {
    closeAllLocalPreviews();
    _setPreviewTunnelTransportForTest(null);
    await browser?.close().catch(() => {});
    await viteDemo?.stop().catch(() => {});
    await Promise.all(serversToClose.map((s) => new Promise<void>((r) => s.close(() => r()))));
    await relay.stop();
  }
}

// ---- CLI entrypoint ----

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "dev") {
  await runDev(rest);
} else if (cmd === "matrix") {
  await runMatrix();
} else {
  console.log(`Deus Preview CLI — test local apps through real Cloudflare workerd

Usage:
  bun run preview:cli dev <port> [--open]    Forward localhost:<port> through local workerd
  bun run preview:cli dev --demo [--open]    Run a real Vite HMR demo app through local workerd
  bun run preview:cli matrix                 Run 5-app real-Chromium + workerd E2E test matrix
`);
  process.exit(cmd ? 1 : 0);
}
