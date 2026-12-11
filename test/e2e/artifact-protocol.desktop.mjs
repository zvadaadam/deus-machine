// Node 22: node --import tsx test/e2e/artifact-protocol.desktop.mjs
// Real Electron regression test for the process-isolated `deus-artifact://` protocol:
//   1. Packaged `app://deus` origin — single inline artifact (chat/board) with `import { artifact } from "deus"`
//   2. Packaged `app://deus` origin — 8 simultaneous built-in templates (Settings -> Artifacts)
//   3. Dev `http://127.0.0.1:<port>` origin — 8 simultaneous artifacts
//   4. Security boundaries: separate OS renderer processes, opaque origin ("null"),
//      preload isolation (host sees `electronAPI`, artifact does not), blocked direct `/page` skip,
//      blocked external & cross-artifact navigations, and blocked parent DOM / localStorage / fetch access.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BUILTIN_ARTIFACT_TEMPLATES } from "../../apps/backend/src/services/artifacts/builtin-templates/manifest.generated.ts";
import { buildPreparedArtifactHtml } from "../../shared/artifacts/srcdoc.ts";
import { spawnElectronInBackground } from "./lib/launch-in-background.mjs";

const root = path.resolve(import.meta.dirname, "../..");

const THEME = {
  colorScheme: "dark",
  variables: [
    { name: "background", value: "#0e0e10" },
    { name: "foreground", value: "#fafafa" },
    { name: "card", value: "#18181b" },
    { name: "border", value: "#27272a" },
    { name: "muted-foreground", value: "#a1a1aa" },
    { name: "primary", value: "#6366f1" },
  ],
};

const SINGLE_ARTIFACT_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Single Artifact</title>
  <script type="application/json" id="deus-artifact-snapshot">{"artifact_data":{"data":{"status":"ready","count":42}}}</script>
</head>
<body>
  <h1 id="title">Single Artifact</h1>
  <script type="module">
    import { artifact } from "deus";
    const { data } = await artifact.data();
    const probe = { origin: window.origin, data };
    try { void window.parent.document.title; probe.parentDom = "leaked"; } catch { probe.parentDom = "blocked"; }
    probe.electronAPI = typeof window.electronAPI === "undefined" ? "blocked" : "leaked";
    try { localStorage.setItem("k", "v"); probe.localStorage = "leaked"; } catch { probe.localStorage = "blocked"; }
    try { await fetch("http://127.0.0.1:1/"); probe.fetch = "leaked"; } catch { probe.fetch = "blocked"; }
    window.parent.postMessage({ type: "test:single-ready", probe }, "*");
    setTimeout(() => { location.href = "https://example.com/"; }, 40);
    setTimeout(() => { location.href = "deus-artifact://other/1/page"; }, 80);
  </script>
</body>
</html>`;

// Inert preload matching the production window's contextBridge exposure so the test genuinely
// proves the host sees `window.electronAPI` while sandboxed `deus-artifact://` frames do not.
const ELECTRON_PRELOAD_SOURCE = `
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("electronAPI", {
  sentinel: "host-only",
  invoke: (channel, args) => ipcRenderer.invoke(channel, args),
});
`;

const ELECTRON_MAIN_SOURCE = `
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { app, BrowserWindow, protocol, session, webFrameMain } = require("electron");
const {
  ARTIFACT_PRIVILEGED_SCHEME,
  ArtifactPages,
  guardArtifactFrames,
  guardArtifactRequests,
  registerArtifactIpcHandlers,
  registerArtifactProtocol,
} = require("./artifact-protocol.cjs");

const config = JSON.parse(fs.readFileSync(process.env.DEUS_TEST_CONFIG, "utf8"));
app.setPath("userData", process.env.DEUS_TEST_USER_DATA);

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ARTIFACT_PRIVILEGED_SCHEME,
]);

app.enableSandbox();

app.whenReady().then(async () => {
  const pages = new ArtifactPages();
  const registered = [];
  for (const entry of config.entries) {
    const url = pages.set(entry.pageId, entry.version, entry.html);
    registered.push({ key: entry.pageId, url });
  }

  const hostHtml = () => {
    if (config.frameTestHtml) {
      return \`<!doctype html><html><body style="margin:0;width:640px;height:400px"><div id="root" style="width:640px;height:400px"></div><script>
        console.log("TEST_HOST_BRIDGE:" + JSON.stringify(window.electronAPI?.sentinel ?? null));
        window.__TEST_ARTIFACT_HTML__ = \${JSON.stringify(config.frameTestHtml)};
        window.addEventListener("message", (e) => {
          console.log("TEST_HOST_MSG:" + JSON.stringify(e.data));
        });
      </script><script type="module" src="/frame-bundle.js"></script></body></html>\`;
    }
    const iframes = registered
      .map(
        ({ key, url }) =>
          \`<iframe data-key="\${key}" sandbox="allow-scripts" referrerpolicy="no-referrer" src="\${url}" style="width:320px;height:200px"></iframe>\`
      )
      .join("\\n");
    const extraIframes = (config.forbiddenUrls || [])
      .map(
        (url, i) =>
          \`<iframe data-key="forbidden-\${i}" sandbox="allow-scripts" referrerpolicy="no-referrer" src="\${url}" style="width:100px;height:100px"></iframe>\`
      )
      .join("\\n");
    return \`<!doctype html><html><body>\${iframes}\${extraIframes}<script>
      console.log("TEST_HOST_BRIDGE:" + JSON.stringify(window.electronAPI?.sentinel ?? null));
      window.addEventListener("message", (e) => {
        console.log("TEST_HOST_MSG:" + JSON.stringify(e.data));
      });
    </script></body></html>\`;
  };

  let appOrigin = "app://deus";
  let startUrl = "app://deus/";
  let server = null;

  if (config.hostMode === "http") {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(hostHtml());
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    appOrigin = \`http://127.0.0.1:\${port}\`;
    startUrl = \`\${appOrigin}/\`;
  } else {
    protocol.handle("app", (req) => {
      if (new URL(req.url).pathname === "/frame-bundle.js") {
        return new Response(fs.readFileSync(path.join(__dirname, "frame-bundle.js"), "utf8"), {
          status: 200,
          headers: { "Content-Type": "text/javascript; charset=utf-8" },
        });
      }
      return new Response(hostHtml(), {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    });
  }

  const rejections = [];
  registerArtifactProtocol(pages);
  if (config.frameTestHtml) {
    registerArtifactIpcHandlers(pages);
  }
  if (config.blockPageRequests) {
    session.defaultSession.webRequest.onBeforeRequest(
      { urls: ["deus-artifact://*/*"] },
      (details, callback) => {
        if (details.url.endsWith("/page")) {
          rejections.push({ url: details.url, reason: "simulated-block" });
          callback({ cancel: true });
          return;
        }
        callback({ cancel: false });
      }
    );
  } else {
    guardArtifactRequests(appOrigin, (info) => rejections.push(info));
  }

  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  guardArtifactFrames(win.webContents);

  const loadedKeys = new Set();
  const messages = [];
  const pageErrors = [];
  const failedLoads = [];
  const blockedNavs = [];
  const consoleLogs = [];
  const frameStates = [];
  let hostBridge = null;

  win.webContents.on("did-frame-finish-load", (_event, isMainFrame, frameProcessId, frameRoutingId) => {
    if (isMainFrame) return;
    const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
    const url = frame?.url ?? "";
    const match = registered.find((entry) => url === \`\${entry.url}/page\`);
    if (match) {
      loadedKeys.add(match.key);
    }
  });

  win.webContents.on("will-frame-navigate", (details) => {
    if (details.defaultPrevented) {
      blockedNavs.push({ from: details.frame?.url ?? "", to: details.url });
    }
  });

  win.webContents.on("did-fail-load", (_event, code, desc, url, isMainFrame) => {
    failedLoads.push({ code, desc, url, isMainFrame });
  });

  win.webContents.on("console-message", (event) => {
    const text = event.message;
    consoleLogs.push(text);
    if (text.startsWith("TEST_HOST_BRIDGE:")) {
      hostBridge = JSON.parse(text.slice("TEST_HOST_BRIDGE:".length));
    } else if (text.startsWith("TEST_FRAME_STATE:")) {
      frameStates.push(JSON.parse(text.slice("TEST_FRAME_STATE:".length)));
    } else if (text.startsWith("TEST_HOST_MSG:")) {
      const parsed = JSON.parse(text.slice("TEST_HOST_MSG:".length));
      if (parsed.type === "deus:artifact-error") {
        pageErrors.push(parsed.message);
      } else {
        messages.push(parsed);
      }
    }
  });

  const finish = (timedOut) => {
    const mainFrame = win.webContents.mainFrame;
    const mainPid = mainFrame.processId;
    const childFrames = mainFrame.frames.map((frame) => ({
      url: frame.url,
      processId: frame.processId,
    }));
    const missingKeys = registered
      .filter(({ key }) => !loadedKeys.has(key))
      .map(({ key }) => key);
    const result = {
      appOrigin,
      hostBridge,
      mainPid,
      childFrames,
      loadedKeys: [...loadedKeys],
      missingKeys,
      timedOut,
      messages,
      pageErrors,
      failedLoads,
      blockedNavs,
      rejections,
      consoleLogs,
      frameStates,
    };
    fs.writeFileSync(process.env.DEUS_TEST_RESULT, JSON.stringify(result, null, 2));
    if (server) server.close();
    app.quit();
  };

  win.loadURL(startUrl);

  const deadline = Date.now() + 8000;
  const poll = setInterval(() => {
    const allRegisteredLoaded = registered.every(({ key }) => loadedKeys.has(key));
    const singleReady =
      !config.waitForMessageType ||
      messages.some((m) => m.type === config.waitForMessageType);
    const navChecked =
      !config.waitForBlockedNavCount || blockedNavs.length >= config.waitForBlockedNavCount;
    const frameFallbackDone =
      !config.waitForSrcDocFallback ||
      frameStates.some((s) => s.hasSrcDoc && !s.spinnerVisible) &&
        messages.some((m) => m.type === "deus:artifact-ready");
    const ready = allRegisteredLoaded && singleReady && navChecked && frameFallbackDone;
    if (ready || Date.now() >= deadline) {
      clearInterval(poll);
      // Give any trailing async script errors a brief window to surface.
      setTimeout(() => finish(!ready), 150);
    }
  }, 50);
});
`;

async function runScenario(bundleDir, name, scenarioConfig) {
  const scenarioDir = await mkdtemp(path.join(bundleDir, `run-${name}-`));
  const userDataDir = path.join(scenarioDir, "user-data");
  const configPath = path.join(scenarioDir, "config.json");
  const resultPath = path.join(scenarioDir, "result.json");
  await writeFile(configPath, JSON.stringify(scenarioConfig), "utf8");

  const args = [path.join(bundleDir, "main.cjs"), `--user-data-dir=${userDataDir}`];
  if (process.platform === "darwin") {
    args.push("-ApplePersistenceIgnoreState", "YES");
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawnElectronInBackground(args, {
      env: {
        ...process.env,
        DEUS_TEST_USER_DATA: userDataDir,
        DEUS_TEST_CONFIG: configPath,
        DEUS_TEST_RESULT: resultPath,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`Scenario "${name}" timed out after 15s.\n${stderr}`));
    }, 15_000);

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Scenario "${name}" failed to launch Electron: ${err.message}\n${stderr}`));
    });

    child.on("exit", async (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal || code !== 0) {
        reject(
          new Error(
            `Scenario "${name}" crashed or failed (code=${code}, signal=${signal}).\n${stderr}`
          )
        );
        return;
      }
      try {
        const raw = await readFile(resultPath, "utf8");
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Scenario "${name}" produced no result file: ${err}\n${stderr}`));
      }
    });
  });
}

async function run() {
  const workDir = await mkdtemp(path.join(tmpdir(), "deus-artifact-protocol-desktop-"));
  try {
    // Bundle the REAL production `apps/desktop/main/artifact-protocol.ts` with Bun so this
    // regression test exercises the exact headers, guards, and protocol handlers shipped in Deus
    // without depending on an unlisted bundler package.
    execFileSync(
      "bun",
      [
        "build",
        path.join(root, "apps/desktop/main/artifact-protocol.ts"),
        "--outfile",
        path.join(workDir, "artifact-protocol.cjs"),
        "--target=node",
        "--format=cjs",
        "--external=electron",
      ],
      { cwd: root, stdio: "pipe" }
    );
    await writeFile(path.join(workDir, "preload.cjs"), ELECTRON_PRELOAD_SOURCE, "utf8");
    await writeFile(path.join(workDir, "main.cjs"), ELECTRON_MAIN_SOURCE, "utf8");

    // 1. Packaged app://deus origin — single inline artifact + security probes + forbidden direct /page skip.
    // `offlineOnly: true` with `forSrcDoc: false` omits the public Google Fonts stylesheet while keeping
    // Electron's real `deus-artifact://` response CSP and intentional `connect-src` probe active.
    const singlePrepared = buildPreparedArtifactHtml({
      html: SINGLE_ARTIFACT_HTML,
      title: "Single Artifact",
      theme: THEME,
      interactive: true,
      thumbnail: false,
      disableScripts: false,
      offlineOnly: true,
      forSrcDoc: false,
    });
    const single = await runScenario(workDir, "single-app", {
      hostMode: "app",
      entries: [{ pageId: "embed-single", version: 1, html: singlePrepared }],
      forbiddenUrls: ["deus-artifact://embed-single/1/page"],
      waitForMessageType: "test:single-ready",
      waitForBlockedNavCount: 2,
    });
    assert.equal(
      single.timedOut,
      false,
      `Single scenario timed out waiting for readiness; missing=${JSON.stringify(single.missingKeys)}`
    );
    assert.equal(
      single.hostBridge,
      "host-only",
      "Expected host window to expose preload electronAPI bridge"
    );
    assert.deepEqual(single.loadedKeys, ["embed-single"]);
    assert.deepEqual(
      single.pageErrors,
      ["Blocked by the sandbox (connect-src): http://127.0.0.1:1/"],
      `Expected only the intentional connect-src probe violation, got: ${JSON.stringify(single.pageErrors)}`
    );
    const singleMsg = single.messages.find((m) => m.type === "test:single-ready");
    assert.ok(singleMsg, "Expected single artifact to load and post test:single-ready");
    assert.ok(
      single.messages.some((m) => m.type === "deus:artifact-ready"),
      `Expected /page to emit deus:artifact-ready, got ${JSON.stringify(single.messages)}`
    );
    assert.equal(singleMsg.probe.origin, "null", "Sandboxed artifact must have opaque origin");
    assert.deepEqual(singleMsg.probe.data, { status: "ready", count: 42 });
    assert.equal(singleMsg.probe.parentDom, "blocked");
    assert.equal(singleMsg.probe.electronAPI, "blocked");
    assert.equal(singleMsg.probe.localStorage, "blocked");
    assert.equal(singleMsg.probe.fetch, "blocked");
    const singleFrame = single.childFrames.find(
      (f) => f.url === "deus-artifact://embed-single/1/page"
    );
    assert.ok(singleFrame, `Expected /page child frame, got ${JSON.stringify(single.childFrames)}`);
    assert.notEqual(
      singleFrame.processId,
      single.mainPid,
      "Artifact frame must run in a separate OS renderer process from the app window"
    );
    assert.ok(
      single.failedLoads.some(
        (f) => f.url === "deus-artifact://embed-single/1/page" && f.desc === "ERR_BLOCKED_BY_CLIENT"
      ),
      `Expected direct /page skip to be blocked, got ${JSON.stringify(single.failedLoads)}`
    );
    assert.ok(
      single.rejections.some(
        (r) => r.url === "deus-artifact://embed-single/1/page" && r.reason === "stub-url"
      ),
      `Expected onReject to report stub-url for direct /page skip, got ${JSON.stringify(single.rejections)}`
    );
    assert.ok(
      single.blockedNavs.some(
        (n) => n.from === "deus-artifact://embed-single/1/page" && n.to === "https://example.com/"
      ),
      `Expected external navigation to be blocked, got ${JSON.stringify(single.blockedNavs)}`
    );
    assert.ok(
      single.blockedNavs.some(
        (n) =>
          n.from === "deus-artifact://embed-single/1/page" &&
          n.to === "deus-artifact://other/1/page"
      ),
      `Expected cross-artifact navigation to be blocked, got ${JSON.stringify(single.blockedNavs)}`
    );

    // 2. Packaged app://deus + dev http://127.0.0.1 origins — 8 simultaneous built-in templates (Settings -> Artifacts)
    const templateEntries = BUILTIN_ARTIFACT_TEMPLATES.map((tpl) => ({
      pageId: `tpl-${tpl.id}`,
      version: 1,
      html: buildPreparedArtifactHtml({
        html: tpl.html,
        title: tpl.id,
        theme: THEME,
        interactive: false,
        thumbnail: true,
        disableScripts: false,
        offlineOnly: true,
        forSrcDoc: false,
      }),
    }));
    assert.equal(templateEntries.length, 8, "Expected 8 built-in artifact templates");
    const expectedTemplateKeys = templateEntries.map((entry) => entry.pageId).sort();

    for (const hostMode of ["app", "http"]) {
      const multi = await runScenario(workDir, `templates-${hostMode}`, {
        hostMode,
        entries: templateEntries,
      });
      assert.equal(
        multi.timedOut,
        false,
        `Templates (${hostMode}) timed out waiting for /page loads; missing=${JSON.stringify(multi.missingKeys)}`
      );
      assert.equal(
        multi.hostBridge,
        "host-only",
        `Expected host window in ${hostMode} to expose preload electronAPI bridge`
      );
      assert.deepEqual(
        [...multi.loadedKeys].sort(),
        expectedTemplateKeys,
        `Expected every template /page document to finish loading in ${hostMode}`
      );
      assert.deepEqual(
        multi.pageErrors,
        [],
        `Templates (${hostMode}) reported page errors: ${JSON.stringify(multi.pageErrors)}`
      );
      assert.equal(
        multi.failedLoads.length,
        0,
        `Templates (${hostMode}) had failed loads: ${JSON.stringify(multi.failedLoads)}`
      );
      assert.deepEqual(
        multi.rejections,
        [],
        `Templates (${hostMode}) had guard rejections: ${JSON.stringify(multi.rejections)}`
      );
      const readyCount = multi.messages.filter((m) => m.type === "deus:artifact-ready").length;
      assert.equal(
        readyCount,
        8,
        `Expected 8 deus:artifact-ready events in ${hostMode}, got ${readyCount}`
      );
      const loadedPages = multi.childFrames.filter((f) => f.url.endsWith("/page"));
      assert.equal(
        loadedPages.length,
        8,
        `Expected all 8 template /page frames in ${hostMode}, got ${loadedPages.length}`
      );
      for (const frame of loadedPages) {
        assert.notEqual(
          frame.processId,
          multi.mainPid,
          `Frame ${frame.url} in ${hostMode} shared main process ${multi.mainPid}`
        );
      }
      assert.equal(
        new Set(loadedPages.map((f) => f.processId)).size,
        8,
        `Expected 8 distinct isolated processes in ${hostMode}`
      );
    }

    // 3. Real ArtifactFrame automatic srcDoc fallback when `/page` is blocked in Electron
    const frameEntryPath = path.join(workDir, "frame-entry.tsx");
    await writeFile(
      frameEntryPath,
      `import React from ${JSON.stringify(path.join(root, "node_modules/react/index.js"))};
import { createRoot } from ${JSON.stringify(path.join(root, "node_modules/react-dom/client.js"))};
import { ThemeProvider } from ${JSON.stringify(path.join(root, "apps/web/src/shared/theme/ThemeProvider.tsx"))};
import { ArtifactFrame } from ${JSON.stringify(path.join(root, "apps/web/src/features/artifacts/ui/ArtifactFrame.tsx"))};

const html = (window as unknown as { __TEST_ARTIFACT_HTML__: string }).__TEST_ARTIFACT_HTML__;
const rootEl = document.getElementById("root")!;
createRoot(rootEl).render(
  React.createElement(
    ThemeProvider,
    null,
    React.createElement(ArtifactFrame, {
      html,
      title: "Fallback Proof",
      pageKey: "fallback-proof",
      version: 1,
      interactive: false,
    })
  )
);

setInterval(() => {
  const iframe = document.querySelector("iframe");
  const spinner = document.querySelector('[role="status"]');
  console.log("TEST_FRAME_STATE:" + JSON.stringify({
    src: iframe?.getAttribute("src") ?? null,
    hasSrcDoc: Boolean(iframe?.getAttribute("srcdoc")),
    spinnerVisible: Boolean(spinner),
  }));
}, 150);
`,
      "utf8"
    );
    execFileSync(
      "bun",
      [
        "build",
        frameEntryPath,
        "--outfile",
        path.join(workDir, "frame-bundle.js"),
        "--target=browser",
        "--define",
        "import.meta.env={}",
        "--tsconfig-override",
        path.join(root, "tsconfig.web.json"),
      ],
      { cwd: root, stdio: "pipe" }
    );

    const fallback = await runScenario(workDir, "fallback-app", {
      hostMode: "app",
      entries: [],
      frameTestHtml:
        "<!doctype html><html><head><title>Fallback Proof</title></head><body><h1>Fallback OK</h1></body></html>",
      blockPageRequests: true,
      waitForSrcDocFallback: true,
    });
    assert.equal(
      fallback.timedOut,
      false,
      `Fallback scenario timed out; states=${JSON.stringify(fallback.frameStates.slice(-5))}, logs=${JSON.stringify(fallback.consoleLogs.slice(-5))}`
    );
    assert.ok(
      fallback.rejections.some((r) => r.url.endsWith("/page") && r.reason === "simulated-block"),
      `Expected simulated /page rejection, got ${JSON.stringify(fallback.rejections)}`
    );
    assert.ok(
      fallback.frameStates.some(
        (s) => typeof s.src === "string" && s.src.startsWith("deus-artifact://") && s.spinnerVisible
      ),
      `Expected loading spinner to remain visible while protocol /page was blocked, got ${JSON.stringify(fallback.frameStates)}`
    );
    assert.ok(
      fallback.consoleLogs.some((line) => line.includes("falling back to sandboxed srcDoc")),
      `Expected srcDoc fallback warning log, got ${JSON.stringify(fallback.consoleLogs)}`
    );
    const lastState = fallback.frameStates[fallback.frameStates.length - 1];
    assert.equal(lastState?.hasSrcDoc, true, "Expected ArtifactFrame to switch to srcDoc");
    assert.equal(lastState?.spinnerVisible, false, "Expected spinner to clear after srcDoc load");
    assert.ok(
      fallback.messages.some((m) => m.type === "deus:artifact-ready"),
      `Expected deus:artifact-ready from srcDoc fallback, got ${JSON.stringify(fallback.messages)}`
    );

    console.log(
      "Electron artifact-protocol regression test passed (app://deus + http dev, 1 + 8 templates, security checks, srcDoc fallback)"
    );
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

await run();
