// Node 22: node --import tsx test/e2e/artifact-protocol.desktop.mjs
// Real Electron regression test for the process-isolated `deus-artifact://` protocol:
//   1. Packaged `app://deus` origin — single inline artifact (chat/board) with `import { artifact } from "deus"`
//   2. Packaged `app://deus` origin — 8 simultaneous built-in templates (Settings -> Artifacts)
//   3. Dev `http://127.0.0.1:<port>` origin — 8 simultaneous artifacts
//   4. Security boundaries: separate OS renderer processes, opaque origin ("null"),
//      blocked direct `/page` skip, blocked external & cross-artifact navigations,
//      and blocked parent DOM / electronAPI / localStorage / fetch access.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { BUILTIN_ARTIFACT_TEMPLATES } from "../../apps/backend/src/services/artifacts/builtin-templates/manifest.generated.ts";
import { buildPreparedArtifactHtml } from "../../shared/artifacts/srcdoc.ts";

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "../..");
const electronBinary = require("electron");
const backgroundShim = fileURLToPath(new URL("./lib/background-shim.cjs", import.meta.url));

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

const ELECTRON_MAIN_SOURCE = `
const fs = require("node:fs");
const http = require("node:http");
const { app, BrowserWindow, protocol } = require("electron");
const {
  ARTIFACT_PRIVILEGED_SCHEME,
  ArtifactPages,
  guardArtifactFrames,
  guardArtifactRequests,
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
      for (const frame of document.querySelectorAll("iframe")) {
        frame.addEventListener("load", () => {
          console.log("TEST_IFRAME_LOAD:" + frame.dataset.key);
        });
      }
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
    protocol.handle("app", () =>
      new Response(hostHtml(), {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      })
    );
  }

  registerArtifactProtocol(pages);
  guardArtifactRequests(appOrigin);

  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  guardArtifactFrames(win.webContents);

  const loadedKeys = new Set();
  const messages = [];
  const pageErrors = [];
  const failedLoads = [];
  const blockedNavs = [];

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
    if (text.startsWith("TEST_IFRAME_LOAD:")) {
      loadedKeys.add(text.slice("TEST_IFRAME_LOAD:".length));
    } else if (text.startsWith("TEST_HOST_MSG:")) {
      const parsed = JSON.parse(text.slice("TEST_HOST_MSG:".length));
      if (parsed.type === "deus:artifact-error") {
        pageErrors.push(parsed.message);
      } else {
        messages.push(parsed);
      }
    }
  });

  const finish = () => {
    const mainFrame = win.webContents.mainFrame;
    const mainPid = mainFrame.processId;
    const childFrames = mainFrame.frames.map((frame) => ({
      url: frame.url,
      processId: frame.processId,
    }));
    const result = {
      appOrigin,
      mainPid,
      childFrames,
      loadedKeys: [...loadedKeys],
      messages,
      pageErrors,
      failedLoads,
      blockedNavs,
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
    const navChecked = !config.waitForBlockedNavCount || blockedNavs.length >= config.waitForBlockedNavCount;
    if ((allRegisteredLoaded && singleReady && navChecked) || Date.now() >= deadline) {
      clearInterval(poll);
      // Give any trailing async script errors a brief window to surface.
      setTimeout(finish, 150);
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

  const args = [
    "--require",
    backgroundShim,
    path.join(bundleDir, "main.cjs"),
    `--user-data-dir=${userDataDir}`,
  ];
  if (process.platform === "darwin") {
    args.push("-ApplePersistenceIgnoreState", "YES");
  }

  return new Promise((resolve, reject) => {
    const child = spawn(electronBinary, args, {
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
      child.kill("SIGKILL");
      reject(new Error(`Scenario "${name}" timed out after 15s.\n${stderr}`));
    }, 15_000);

    child.on("exit", async (code, signal) => {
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
        const raw = await import("node:fs/promises").then((fs) => fs.readFile(resultPath, "utf8"));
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
    // Bundle the REAL production `apps/desktop/main/artifact-protocol.ts` so this
    // regression test exercises the exact headers, guards, and protocol handlers shipped in Deus.
    await build({
      entryPoints: [path.join(root, "apps/desktop/main/artifact-protocol.ts")],
      outfile: path.join(workDir, "artifact-protocol.cjs"),
      bundle: true,
      platform: "node",
      format: "cjs",
      external: ["electron"],
    });
    await writeFile(path.join(workDir, "main.cjs"), ELECTRON_MAIN_SOURCE, "utf8");

    // 1. Packaged app://deus origin — single inline artifact + security probes + forbidden direct /page skip
    const singlePrepared = buildPreparedArtifactHtml({
      html: SINGLE_ARTIFACT_HTML,
      title: "Single Artifact",
      theme: THEME,
      interactive: true,
      thumbnail: false,
      disableScripts: false,
      offlineOnly: false,
      forSrcDoc: false,
    });
    const single = await runScenario(workDir, "single-app", {
      hostMode: "app",
      entries: [{ pageId: "embed-single", version: 1, html: singlePrepared }],
      forbiddenUrls: ["deus-artifact://embed-single/1/page"],
      waitForMessageType: "test:single-ready",
      waitForBlockedNavCount: 2,
    });
    assert.deepEqual(
      single.pageErrors,
      ["Blocked by the sandbox (connect-src): http://127.0.0.1:1/"],
      `Expected only the intentional connect-src probe violation, got: ${JSON.stringify(single.pageErrors)}`
    );
    const singleMsg = single.messages.find((m) => m.type === "test:single-ready");
    assert.ok(singleMsg, "Expected single artifact to load and post test:single-ready");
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

    // 2. Packaged app://deus origin — 8 simultaneous built-in templates (Settings -> Artifacts)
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
        offlineOnly: false,
        forSrcDoc: false,
      }),
    }));
    assert.equal(templateEntries.length, 8, "Expected 8 built-in artifact templates");

    for (const hostMode of ["app", "http"]) {
      const multi = await runScenario(workDir, `templates-${hostMode}`, {
        hostMode,
        entries: templateEntries,
      });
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

    console.log(
      "Electron artifact-protocol regression test passed (app://deus + http dev, 1 + 8 templates, security checks)"
    );
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

await run();
