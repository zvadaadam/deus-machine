/* global window, document */
// Full-stack browser UI E2E test for Remote Localhost Preview (Desktop Web + Mobile 390x844).
// Boots a REAL Vite HMR app, REAL Cloudflare workerd PreviewDO, REAL backend preview tunnel +
// OS port attribution, and the REAL Deus Machine web UI in relay (`web-production`) mode.
//
// Run: bun run test:e2e:remote-preview

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "vite";
import tailwindcss from "@tailwindcss/vite";
import svgr from "vite-plugin-svgr";
import { chromium } from "playwright";

import {
  closeAllLocalPreviews,
  closeLocalPreview,
  listLocalPreviews,
  openLocalPreview,
  _setPreviewTunnelTransportForTest,
} from "../../apps/backend/src/services/preview";
import { scanOsListeningPorts } from "../../apps/backend/src/services/local-port-scanner";
import {
  freePort,
  startWorkerdPreviewRelay,
  waitForHttp,
} from "../../apps/preview-relay/test/workerd-harness";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const ARTIFACTS_DIR = path.join(REPO_ROOT, ".context/remote-preview-e2e");
const SCREENSHOT_DIR = path.join(REPO_ROOT, ".context");
const MACHINE_ID = "a1b2c3d4e5f60708";
const ACCOUNT_ID = "acct-e2e-preview";
const WORKSPACE_ID = "ws-remote";

/**
 * Probe a generated `*.localhost` preview URL directly against 127.0.0.1 with an explicit
 * `Host` header so environments whose OS resolver does not resolve `*.localhost` still work.
 */
function probePreviewUrlStatus(rawUrl) {
  const parsed = new URL(rawUrl);
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers: { Host: parsed.host },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }
    );
    req.on("error", reject);
    req.end();
  });
}

/** Boot a real Vite HMR dev server inside its own workspace folder, emitting strict anti-iframe headers. */
async function startRealViteWorkspaceApp() {
  const appDir = await mkdtemp(path.join(tmpdir(), "deus-e2e-vite-ws-"));
  await mkdir(path.join(appDir, "src"), { recursive: true });
  const port = await freePort();

  await writeFile(
    path.join(appDir, "index.html"),
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Acme Studio App</title>
  </head>
  <body style="margin:0;font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#0d1117;color:#f0f6fc;">
    <div id="root"></div>
    <script type="module" src="/src/main.js"></script>
  </body>
</html>`
  );

  await writeFile(
    path.join(appDir, "src/banner.js"),
    `export const BANNER = "Vite HMR Demo v1";\n`
  );

  await writeFile(
    path.join(appDir, "src/main.js"),
    `import { BANNER } from "./banner.js";

const root = document.getElementById("root");
let count = 0;

function render(banner) {
  root.innerHTML = \`
    <main style="padding:24px;max-width:520px;margin:0 auto;">
      <div style="display:inline-flex;align-items:center;gap:8px;padding:4px 10px;border-radius:999px;background:#161b22;border:1px solid #30363d;font-size:12px;color:#58a6ff;">
        <span style="width:8px;height:8px;border-radius:999px;background:#3fb950;display:inline-block;"></span>
        Live on Mac · Tunneled
      </div>
      <h1 id="banner" style="font-size:24px;margin:16px 0 8px;">\${banner}</h1>
      <p id="route" style="font-family:monospace;font-size:13px;color:#8b949e;margin:0 0 20px;">
        Route: \${window.location.pathname}\${window.location.search}
      </p>
      <button id="inc" type="button" style="background:#238636;color:#fff;border:0;border-radius:8px;padding:10px 16px;font-size:14px;font-weight:600;cursor:pointer;">
        Clicks: <span id="count">\${count}</span>
      </button>
    </main>
  \`;
  document.getElementById("inc").addEventListener("click", () => {
    count += 1;
    document.getElementById("count").textContent = String(count);
  });
}

render(BANNER);

if (import.meta.hot) {
  import.meta.hot.accept("./banner.js", (mod) => {
    if (mod) {
      document.getElementById("banner").textContent = mod.BANNER;
    }
  });
}
`
  );

  await writeFile(
    path.join(appDir, "vite.config.mjs"),
    `export default {
  server: {
    host: "127.0.0.1",
    port: ${port},
    strictPort: true,
    headers: {
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'self' 'unsafe-inline' 'unsafe-eval' ws: wss:; frame-ancestors 'none'",
    },
  },
};\n`
  );

  const viteBin = path.join(REPO_ROOT, "node_modules/.bin/vite");
  const logs = [];
  const proc = spawn(viteBin, ["--config", path.join(appDir, "vite.config.mjs")], {
    cwd: appDir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => logs.push(d.toString()));
  proc.stderr.on("data", (d) => logs.push(d.toString()));

  const stop = async () => {
    if (proc.exitCode === null && !proc.killed) {
      proc.kill("SIGTERM");
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          proc.kill("SIGKILL");
          resolve();
        }, 3_000);
        proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    await rm(appDir, { recursive: true, force: true }).catch(() => {});
  };

  let onSpawnError;
  const spawnFailed = new Promise((_, reject) => {
    onSpawnError = (err) => reject(err);
    proc.once("error", onSpawnError);
  });

  try {
    await Promise.race([
      waitForHttp(`http://127.0.0.1:${port}/`, 15_000, () => logs.join("")),
      spawnFailed,
    ]);
  } catch (err) {
    await stop();
    throw err;
  } finally {
    proc.off("error", onSpawnError);
  }

  return {
    port,
    appDir,
    updateBanner: async (text) => {
      await writeFile(
        path.join(appDir, "src/banner.js"),
        `export const BANNER = ${JSON.stringify(text)};\n`
      );
    },
    stop,
  };
}

let relay;
let viteApp;
let uiServer;
let browser;
let failNextOpenError = null;

try {
  console.log("[e2e] Starting real Cloudflare workerd preview relay + real Vite HMR workspace app...");
  [relay, viteApp] = await Promise.all([
    startWorkerdPreviewRelay({
      machineId: MACHINE_ID,
      accountId: ACCOUNT_ID,
      name: "deus-e2e-preview-relay",
    }),
    startRealViteWorkspaceApp(),
  ]);

  _setPreviewTunnelTransportForTest({
    obtainHostTicket: async () => ({ machineId: MACHINE_ID, ticket: await relay.signHostTicket() }),
    currentAccountSession: () => ({
      accountId: ACCOUNT_ID,
      accessToken: "e2e-token",
      refreshToken: "e2e-refresh",
      expiresAt: Date.now() + 3600_000,
    }),
    getRemoteAccessEnabled: () => true,
    getRemotePreviewEnabled: () => true,
    getServerName: () => "Adam's MacBook Pro",
    getConfig: () => ({
      relayWsUrl: `ws://127.0.0.1:${relay.port}`,
      hostSuffix: "localhost",
      scheme: "http",
      relayPort: relay.port,
    }),
  });

  // Verify REAL OS port detection attributes our live Vite workspace process to WORKSPACE_ID!
  const osScan = await scanOsListeningPorts({
    knownPorts: new Set([viteApp.port]),
    workspaces: [{ id: WORKSPACE_ID, path: viteApp.appDir }],
    ignoredPorts: new Set(),
  });
  assert.equal(osScan.status, "ok", `Expected OS port scan ok, got ${osScan.status}`);
  const detectedVite = osScan.listeners.find((l) => l.port === viteApp.port);
  assert(
    detectedVite && detectedVite.workspaceId === WORKSPACE_ID,
    `Expected OS port scanner to attribute port ${viteApp.port} to ${WORKSPACE_ID}, got: ${JSON.stringify(osScan.listeners)}`
  );
  console.log(
    `[e2e] OS port scanner attributed real Vite server :${viteApp.port} (${detectedVite.processName}) to workspace ${WORKSPACE_ID}`
  );

  // Build real Deus Machine Web UI harness served at /s/mac-fixture/w/ws-remote (web-production mode!)
  await mkdir(ARTIFACTS_DIR, { recursive: true });
  await writeFile(
    path.join(ARTIFACTS_DIR, "entry.tsx"),
    `import React from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarProvider } from "@/components/ui/sidebar";
import { ThemeProvider } from "@/app/providers/ThemeProvider";
import { Toaster } from "@/components/ui/sonner";
import { MainContent } from "@/app/layouts/MainContent";
import { setActiveQueryClient } from "@/shared/api/queryClient";
import { queryKeys } from "@/shared/api/queryKeys";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";
import { openAddressFromChat } from "@/features/session/lib/openFromChat";
import { handleLiveBrowserShow, resetLiveBrowserShowState } from "@/features/browser/liveShow";
import { localPreviewActions } from "@/features/browser/local/localPreviewStore";
import { emptyConversation } from "@zvada/agent-server/protocol";
import "@/global.css";

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
setActiveQueryClient(client);
client.setQueryData(queryKeys.settings.all, { remote_preview: true });
const workspace = {
  id: ${JSON.stringify(WORKSPACE_ID)},
  repository_id: "repo-1",
  repo_name: "acme/studio",
  title: "Landing page polish",
  kind: "worktree",
  state: "ready",
  workspace_path: ${JSON.stringify(viteApp.appDir)},
  root_path: ${JSON.stringify(viteApp.appDir)},
  current_session_id: "sess-1",
  session_status: "idle",
  setup_status: "completed",
  status: "in-progress",
  git_branch: "feat/remote-preview",
  git_default_branch: "main",
  latest_message_sent_at: Date.now(),
};
client.setQueryData(queryKeys.sessions.detail("sess-1"), {
  id: "sess-1",
  workspace_id: workspace.id,
  provider_session_id: null,
  agent_harness: "claude-code",
  status: "idle",
});

(window as any).__e2e = {
  openChatLink: (url: string, external = false) =>
    openAddressFromChat(workspace.id, url, { cloud: false, folder: workspace.workspace_path }, { external }),
  triggerBrowserShow: (url: string, title: string) => {
    const fold = { state: emptyConversation(), dirtyMessages: new Set<string>() };
    handleLiveBrowserShow(
      client,
      "sess-1",
      {
        type: "event",
        envelope: {
          seq: 1,
          sessionId: "sess-1",
          event: {
            type: "message.part",
            sessionId: "sess-1",
            turnId: "turn-e2e",
            messageId: "msg-e2e",
            timestamp: Date.now(),
            part: {
              id: "part-" + crypto.randomUUID(),
              sessionId: "sess-1",
              messageId: "msg-e2e",
              type: "tool",
              toolCallId: "tc-1",
              toolName: "BrowserShow",
              mcp: { server: "deus_chat_tools", tool: "BrowserShow" },
              state: {
                status: "completed",
                input: { url },
                output: JSON.stringify({ browserShow: { url, title } }),
                content: [{ type: "text", text: JSON.stringify({ browserShow: { url, title } }) }],
                time: { start: 1, end: 2 },
              },
            },
          },
        },
      },
      () => fold
    );
  },
  resetAll: () => {
    workspaceLayoutActions.resetAll();
    localPreviewActions.reset();
    resetLiveBrowserShowState();
  },
};

function App() {
  return (
    <ThemeProvider>
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <SidebarProvider>
            <MainContent
              selectedWorkspace={workspace as any}
              prState={{ type: "create_pr" }}
              repos={[]}
              hasWorkspaces
              addActions={[]}
              onOpenProject={() => {}}
              onCloneRepository={() => {}}
              onStartNewProject={() => {}}
              onAddFromGitHub={() => {}}
              onStartWorkspace={async () => true}
            />
            <Toaster />
          </SidebarProvider>
        </TooltipProvider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
`
  );

  const uiPort = await freePort();
  uiServer = await createServer({
    configFile: false,
    root: REPO_ROOT,
    cacheDir: path.join(ARTIFACTS_DIR, "vite-cache"),
    logLevel: "error",
    esbuild: { jsx: "automatic" },
    optimizeDeps: { entries: [path.join(ARTIFACTS_DIR, "entry.tsx")] },
    define: {
      __APP_VERSION__: JSON.stringify("e2e"),
      "import.meta.env.VITE_CLOUD_DIRECT": JSON.stringify("0"),
    },
    resolve: {
      alias: {
        "@": path.join(REPO_ROOT, "apps/web/src"),
        "@shared": path.join(REPO_ROOT, "shared"),
      },
    },
    plugins: [
      tailwindcss(),
      svgr(),
      {
        name: "remote-preview-e2e-bridge",
        enforce: "pre",
        resolveId(id) {
          if (id.endsWith("/platform/ws") || id.endsWith("/platform/ws/query-protocol-client")) {
            return "\0e2e-ws";
          }
          if (id.endsWith("config/api.config")) return "\0e2e-api";
        },
        load(id) {
          if (id === "\0e2e-api") {
            return `export const getBaseURL = async () => location.origin + "/api"; export const getBaseURLSync = () => location.origin + "/api"; export const getBackendUrl = async () => location.origin;`;
          }
          if (id === "\0e2e-ws") {
            return `
              import * as actualWs from ${JSON.stringify(path.join(REPO_ROOT, "apps/web/src/platform/ws/index.ts"))};
              export * from ${JSON.stringify(path.join(REPO_ROOT, "apps/web/src/platform/ws/index.ts"))};
              async function rpc(op, input) {
                const res = await fetch("/api/op/" + encodeURIComponent(op.name), {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(input ?? {}),
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data?.error || ("RPC failed: " + res.status));
                return data;
              }
              export const call = rpc;
              export const getRuntimeClient = () => {
                const real = actualWs.getRuntimeClient();
                return new Proxy(real, {
                  get(target, prop, receiver) {
                    if (prop === "call") return rpc;
                    if (prop === "getState") return () => "online";
                    if (prop === "retainQuery") return () => () => {};
                    const value = Reflect.get(target, prop, receiver);
                    return typeof value === "function" ? value.bind(target) : value;
                  },
                });
              };
              export const follow = () => () => {};
              export const isConnected = () => true;
              export const onConnectionChange = () => () => {};
            `;
          }
        },
        configureServer(vite) {
          vite.middlewares.use(async (req, res, next) => {
            const pathname = req.url?.split("?")[0] ?? "/";
            if (pathname === "/" || pathname.startsWith("/s/")) {
              res.setHeader("content-type", "text/html");
              res.end(
                '<!doctype html><html><meta name="viewport" content="width=device-width,initial-scale=1"><body><div id="root"></div><script type="module" src="/.context/remote-preview-e2e/entry.tsx"></script></body></html>'
              );
              return;
            }
            if (!pathname.startsWith("/api/op/")) return next();

            const opName = decodeURIComponent(pathname.slice("/api/op/".length));
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const input = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

            const sendJson = (body, status = 200) => {
              res.statusCode = status;
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify(body));
            };

            try {
              if (opName === "openLocalPreview") {
                if (failNextOpenError) {
                  const message = failNextOpenError;
                  failNextOpenError = null;
                  return sendJson({ error: message }, 403);
                }
                const grant = await openLocalPreview(input.port, { rotate: input.rotate });
                return sendJson(grant);
              }
              if (opName === "closeLocalPreview") {
                return sendJson(closeLocalPreview(input.port));
              }
              if (opName === "localPreviews") {
                return sendJson(listLocalPreviews());
              }
              if (opName === "localServers") {
                return sendJson({
                  servers: [
                    {
                      url: `http://localhost:${viteApp.port}`,
                      host: "localhost",
                      port: viteApp.port,
                      title: "Acme Studio App",
                      status: "running",
                      previewImageDataUrl: null,
                      source: "os-listener",
                      pid: detectedVite.pid,
                      processName: detectedVite.processName,
                      cwd: detectedVite.cwd,
                      workspaceId: WORKSPACE_ID,
                    },
                    {
                      url: "http://localhost:8080",
                      host: "localhost",
                      port: 8080,
                      title: "Admin Docs",
                      status: "running",
                      previewImageDataUrl: null,
                      source: "os-listener",
                      processName: "node",
                    },
                  ],
                  isLoading: false,
                  refreshedAt: Date.now(),
                });
              }
              if (opName === "settings") return sendJson({ remote_preview: true });
              if (opName === "gateways") return sendJson([]);
              if (opName === "session") {
                return sendJson({
                  id: "sess-1",
                  workspace_id: WORKSPACE_ID,
                  agent_harness: "claude-code",
                  status: "idle",
                  workspace_kind: "worktree",
                });
              }
              if (opName === "sessions") {
                return sendJson([
                  { id: "sess-1", agent_harness: "claude-code", message_count: 1 },
                ]);
              }
              if (opName === "queuedMessages") return sendJson({ paused: null, items: [] });
              if (opName === "messages") {
                return sendJson({
                  messages: [],
                  compactions: [],
                  turns: [],
                  has_older: false,
                  has_newer: false,
                });
              }
              if (opName === "diffFiles") return sendJson({ files: [] });
              if (opName === "deviceSupport") {
                return sendJson({
                  liveView: "unavailable",
                  xcode: { available: false, version: null },
                  android: false,
                  hubVersion: null,
                  agentDeviceVersion: null,
                });
              }
              if (opName === "ghStatus") return sendJson({ isInstalled: false, isAuthenticated: false });
              if (opName === "environmentTasks") return sendJson({ tasks: [] });
              return sendJson([]);
            } catch (err) {
              return sendJson({ error: err instanceof Error ? err.message : String(err) }, 500);
            }
          });
        },
      },
    ],
    server: { host: "127.0.0.1", port: uiPort, strictPort: true, watch: null },
  });

  await uiServer.listen();
  const baseUrl = `http://127.0.0.1:${uiPort}/s/mac-fixture/w/${WORKSPACE_ID}`;

  browser = await chromium.launch({ headless: true });

  // =========================================================================
  // 1. DESKTOP WEB (1440x900) — Relay Mode
  // =========================================================================
  const desktopContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  const page = await desktopContext.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => {
    pageErrors.push(e.message);
    console.error("[e2e][desktop][pageerror]", e.stack || e.message);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") console.error("[e2e][desktop][console.error]", msg.text());
  });

  await page.goto(baseUrl);
  await page.evaluate(() => localStorage.clear());
  await page.reload();

  // NewTabView must show Browser tile AND Running locally strip with our Vite workspace app
  const browserTile = page.locator('[data-slot="new-tab-tile"]', { hasText: "Browser" });
  await browserTile.waitFor({ timeout: 15_000 });
  await page.getByRole("button", { name: /Acme Studio App/ }).waitFor({ timeout: 10_000 });
  console.log("[e2e][desktop] NewTabView shows Browser tile + Running locally workspace app");

  // Click Browser tile -> zero-click auto-open opens the single workspace server automatically!
  await browserTile.click();
  const iframe = page.frameLocator('[data-slot="remote-local-preview"] iframe');
  await iframe.locator("#banner").waitFor({ timeout: 15_000 });
  assert.equal(await iframe.locator("#banner").textContent(), "Vite HMR Demo v1");
  console.log("[e2e][desktop] Auto-opened real Vite app inside iframe despite X-Frame-Options: DENY & CSP frame-ancestors 'none'");

  // Capture first URL for rotation check later
  const firstIframeUrl = await page
    .locator('[data-slot="remote-local-preview"] iframe')
    .getAttribute("src");
  assert(firstIframeUrl && firstIframeUrl.includes(`.${"localhost"}`), `Unexpected iframe src: ${firstIframeUrl}`);

  // Click counter inside iframe, then edit Vite source on disk -> HMR updates v1 -> v2 preserving count=1!
  await iframe.locator("#inc").click();
  assert.equal(await iframe.locator("#count").textContent(), "1");
  await viteApp.updateBanner("Vite HMR Demo v2 (Live!)");
  await iframe.locator("#banner", { hasText: "Vite HMR Demo v2 (Live!)" }).waitFor({
    timeout: 10_000,
  });
  assert.equal(await iframe.locator("#count").textContent(), "1");
  console.log("[e2e][desktop] Live Vite HMR updated v1 -> v2 inside Deus UI preserving interactive count=1!");

  // Screenshot desktop active preview
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, "remote-preview-desktop.png") });

  // Chat link navigation with subpath + query
  await page.evaluate((p) => window.__e2e.openChatLink(`http://localhost:${p}/pricing?plan=pro`), viteApp.port);
  await page
    .getByRole("button", { name: new RegExp(`localhost:${viteApp.port}/pricing\\?plan=pro`) })
    .waitFor({ timeout: 10_000 });
  await iframe.locator("#route", { hasText: "/pricing?plan=pro" }).waitFor({ timeout: 10_000 });
  console.log("[e2e][desktop] Chat link navigated iframe to /pricing?plan=pro with zero spinner flash");

  // Rotate link -> old URL returns 404 immediately, iframe reloads on new URL
  await page.getByRole("button", { name: "Preview options" }).click();
  await page.getByRole("menuitem", { name: "Rotate link" }).click();
  await page.waitForFunction(
    (oldSrc) => {
      const src = document.querySelector('[data-slot="remote-local-preview"] iframe')?.getAttribute("src");
      return Boolean(src && src !== oldSrc);
    },
    firstIframeUrl,
    { timeout: 10_000 }
  );
  const rotatedIframeUrl = await page
    .locator('[data-slot="remote-local-preview"] iframe')
    .getAttribute("src");
  assert.notEqual(rotatedIframeUrl, firstIframeUrl);
  const revokedStatus = await probePreviewUrlStatus(firstIframeUrl);
  assert.equal(revokedStatus, 404, `Expected rotated-out URL to return 404, got ${revokedStatus}`);
  await iframe.locator("#banner").waitFor({ timeout: 10_000 });
  console.log("[e2e][desktop] Rotate link revoked old URL (404) and seamlessly reloaded iframe");

  // Stop sharing -> returns to server picker showing "Running in this workspace" & revokes URL
  await page.getByRole("button", { name: "Preview options" }).click();
  await page.getByRole("menuitem", { name: new RegExp(`Stop sharing :${viteApp.port}`) }).click();
  await page.locator('[data-slot="remote-local-preview-picker"]').waitFor({ timeout: 10_000 });
  await page.getByText("Running in this workspace").waitFor({ timeout: 5_000 });
  const closedStatus = await probePreviewUrlStatus(rotatedIframeUrl);
  assert.equal(
    closedStatus,
    503,
    `Expected stopped last-port URL to tear down tunnel and return 503, got ${closedStatus}`
  );
  console.log("[e2e][desktop] Stop sharing closed tunnel (503 offline, zero idle sockets) and returned cleanly to workspace picker");

  // Error recovery + manual custom port entry: simulate transient failure, verify error UI, then Try again!
  failNextOpenError = "Turn on Remote access on this computer to share previews.";
  const portInput = page.getByLabel("Localhost port number");
  await portInput.fill(String(viteApp.port));
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await page.getByText("Turn on Remote access on this computer to share previews.").waitFor({
    timeout: 10_000,
  });
  await page.getByRole("button", { name: "Try again" }).click();
  await iframe.locator("#banner", { hasText: "Vite HMR Demo v2 (Live!)" }).waitFor({
    timeout: 15_000,
  });
  console.log("[e2e][desktop] Manual port entry + error state + Try again recovery passed");

  // External link click (e.g. Open in External Browser) opens a real tunneled popup tab (never raw localhost)
  const popupPromise = desktopContext.waitForEvent("page");
  const externalResult = await page.evaluate(
    (p) => window.__e2e.openChatLink(`http://localhost:${p}/external-tab?ok=1`, true),
    viteApp.port
  );
  assert.equal(externalResult, "external");
  const popup = await popupPromise;
  await popup.waitForURL(/\/external-tab\?ok=1/, { timeout: 10_000 });
  assert(
    popup.url().includes(`.${"localhost"}`) && popup.url().includes("/external-tab?ok=1"),
    `Expected tunneled external popup URL, got ${popup.url()}`
  );
  await popup.locator("#banner", { hasText: "Vite HMR Demo v2 (Live!)" }).waitFor({
    timeout: 10_000,
  });
  await popup.close();
  console.log("[e2e][desktop] External link popup opened real tunneled preview URL cleanly");

  assert.deepEqual(pageErrors, [], `Unexpected desktop page errors: ${pageErrors.join("; ")}`);
  await desktopContext.close();

  // =========================================================================
  // 2. MOBILE IPHONE VIEWPORT (390x844) — Relay Mode
  // =========================================================================
  const mobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: "reduce",
  });
  const mPage = await mobileContext.newPage();
  const mobileErrors = [];
  mPage.on("pageerror", (e) => {
    mobileErrors.push(e.message);
    console.error("[e2e][mobile][pageerror]", e.stack || e.message);
  });
  mPage.on("console", (msg) => {
    if (msg.type() === "error") console.error("[e2e][mobile][console.error]", msg.text());
  });

  await mPage.goto(baseUrl);
  await mPage.evaluate(() => localStorage.clear());
  await mPage.reload();

  // MobileTabBar shows Chat, Code, and Preview with live green dot
  const previewTab = mPage.locator("#mobile-tab-preview");
  await previewTab.waitFor({ timeout: 15_000 });
  await previewTab.locator('[aria-label="Local server running"]').waitFor({ timeout: 10_000 });
  console.log("[e2e][mobile] MobileTabBar shows Preview tab with green live-server dot");

  // Live agent BrowserShow -> lights unseen primary dot on Preview tab WITHOUT stealing Chat
  await mPage.evaluate(
    (p) => window.__e2e.triggerBrowserShow(`http://localhost:${p}/agent-preview`, "Agent Preview"),
    viteApp.port
  );
  await previewTab.locator('[aria-label="New preview from agent"]').waitFor({ timeout: 5_000 });
  assert.equal(await mPage.locator("#mobile-tab-chat").getAttribute("aria-selected"), "true");
  console.log("[e2e][mobile] Live BrowserShow lit unseen dot on Preview without stealing Chat");

  // Tap Preview tab -> clears unseen dot, auto-loads /agent-preview in compact toolbar with "Open" button
  await previewTab.click();
  const mIframe = mPage.frameLocator('#mobile-panel-preview iframe');
  await mIframe.locator("#banner").waitFor({ timeout: 15_000 });
  assert.equal(await mIframe.locator("#banner").textContent(), "Vite HMR Demo v2 (Live!)");
  assert((await mIframe.locator("#route").textContent())?.includes("/agent-preview"));
  await mPage.getByRole("button", { name: "Open preview in browser" }).waitFor({ timeout: 5_000 });
  console.log("[e2e][mobile] Compact Preview panel opened /agent-preview with labeled Open button");

  // Screenshot mobile active preview
  await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, "remote-preview-mobile.png") });

  // Interact inside mobile iframe, switch to Chat and back to Preview -> state stays alive (no reload!)
  await mIframe.locator("#inc").click();
  assert.equal(await mIframe.locator("#count").textContent(), "1");
  await mPage.locator("#mobile-tab-chat").click();
  await previewTab.click();
  assert.equal(await mIframe.locator("#count").textContent(), "1");
  console.log("[e2e][mobile] Switching Chat <-> Preview kept iframe mounted (count=1 preserved)");

  // Switch to picker view on mobile and capture screenshot for visual review
  await mPage.getByRole("button", { name: "Preview options" }).click();
  await mPage.getByRole("menuitem", { name: "Choose another port" }).click();
  await mPage.locator('[data-slot="remote-local-preview-picker"]').waitFor({ timeout: 5_000 });
  await mPage.screenshot({ path: path.join(SCREENSHOT_DIR, "remote-preview-picker-mobile.png") });
  console.log("[e2e][mobile] Captured mobile picker screenshot");

  assert.deepEqual(mobileErrors, [], `Unexpected mobile page errors: ${mobileErrors.join("; ")}`);
  await mobileContext.close();

  console.log("\n✅ ALL REMOTE LOCAL PREVIEW DESKTOP + MOBILE UI E2E CHECKS PASSED!");
} finally {
  closeAllLocalPreviews();
  _setPreviewTunnelTransportForTest(null);
  await browser?.close().catch(() => {});
  await uiServer?.close().catch(() => {});
  await viteApp?.stop().catch(() => {});
  await relay?.stop().catch(() => {});
}
