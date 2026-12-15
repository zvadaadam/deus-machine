/* global window, document, getComputedStyle, requestAnimationFrame, requestIdleCallback, DataTransfer, ClipboardEvent, DragEvent */
// A person creates a local coordinator on Home. The engine’s scripted harness calls its actual host tools.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { openBoardReport } from "./lib/board-file.mjs";
import { checkPhoneChatFile, reportReply } from "./lib/chat-file-link.mjs";
import { installScriptedChat } from "./lib/scripted-chat.mjs";
import Database from "better-sqlite3";
import { chromium } from "playwright";
import { createServer } from "vite";
import { SCHEMA_SQL } from "../../shared/schema.ts";
import { LOOPBACK_WEB_ORIGINS } from "../../shared/web-origins.ts";
import { DEUS_TOOLS_SERVER } from "../../shared/mcp-servers.ts";
import { connectBackend } from "./lib/operations.mjs";
import { freePort, until } from "./remote-access/stack.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const prompt = "Open the release board";
const screenshotFile = path.join(root, "assets/run-deus-on-mac-mini.png");
const question = "Who should review the checklist?";
const answer = "@you The release captain can review it today.";
const reportTitle = "Phone verification results";
const planPrompt = "Read the release board in Plan mode";
const handoff = "Can the coordinator take the handoff?";
const options = [
  "1. Ask the **release captain**",
  "2. Recheck `report.md` in [Mobile verification](.context/report.md)",
];
const historySize = 82; // Two full pages and a partial oldest page.

async function fixtureMessage(child, timeout, send) {
  if (child.exitCode !== null || child.signalCode !== null)
    throw new Error(`Board fixture exited (${child.signalCode ?? child.exitCode})`);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
  try {
    const received = Promise.race([
      once(child, "message", { signal }),
      once(child, "exit", { signal }).then(([code, signal]) => {
        throw new Error(`Board fixture exited (${signal ?? code})`);
      }),
    ]);
    const [[message]] = await Promise.all([received, Promise.resolve().then(send)]);
    return message;
  } finally {
    controller.abort();
  }
}

async function backendProcess() {
  const release = Promise.withResolvers();
  const startPosts = Promise.withResolvers();
  const finishPlan = Promise.withResolvers();
  const finishReview = Promise.withResolvers();
  process.on("message", (command) => {
    if (command?.workspace) startPosts.resolve(command);
    if (command === "release") release.resolve();
    if (command === "finish-plan") finishPlan.resolve();
    if (command === "finish-review") finishReview.resolve();
  });
  const call = (tool, args) => ({ call: { server: DEUS_TOOLS_SERVER, tool, arguments: args } });
  async function* turn({ input }) {
    if (input === prompt) {
      yield call("create_board", { name: "Release desk" });
      const { own } = await startPosts.promise;
      yield call("post_to_board", {
        workspace: own,
        attachments: [
          "setup-guide.png",
          "walkthrough.webm",
          ".context/verification-dashboard.html",
        ],
        body: "Release checklist\n\nThe build is ready for review. See the [release checklist](.context/release.md) and [desktop preview](desktop.jpg).\n\n![Desktop and mobile](desktop.jpg)",
      });
      yield call("react_to_board", { seq: 1, emoji: "👍" });
      await release.promise;
      yield { say: "The release checklist is ready.\n\n" + reportReply };
    } else if (
      Array.isArray(input) &&
      input.some((part) => part.type === "text" && part.text.endsWith(question))
    ) {
      assert.deepEqual(
        input.find((part) => part.type === "image")?.data,
        await readFile(screenshotFile, "base64")
      );
      const { workspace, previewUrl } = await startPosts.promise;
      yield call("react_to_board", { emoji: "👀" });
      const sessions = yield call("list_sessions", {});
      assert.ok(sessions.output.includes(workspace));
      yield call("post_to_board", {
        body:
          answer +
          "\n\n[report.md](.context/report.md) · [outside](../outside.md) · [moved](moved.md) · [linked](linked.md) · [Icon](icon.png) · [api](backend/api/boards.ts) · [shared](shared/api/boards.ts)\n\n![App icon](icon.png)\n\n" +
          ` · [Live preview](${previewUrl}) · [Release notes](https://example.org/releases)`,
        workspace,
      });
    } else if (input === "Publish the checklist history") {
      yield call("post_to_board", {
        thread: 1,
        body: "@you Which build should we review?\n1. Desktop\n2. Mobile",
      });
      for (let i = 1; i <= 41; i++)
        yield call("post_to_board", { thread: 1, body: "Review update " + i });
      for (let i = 1; i <= historySize; i++)
        yield call("post_to_board", { body: "Checklist item " + i });
    } else if (input === "Publish the latest update") {
      yield call("post_to_board", {
        body:
          "Final checklist update\n\n@you Where should I send the results?\n1. The release desk\n2. Mobile verification\n\n" +
          "- Check passed.\n".repeat(12),
      });
    } else if (input === "Start the handoff chat") {
      const { own } = await startPosts.promise;
      yield call("start_session", {
        project: "Workbench",
        workspace: own,
        agent: "claude-code",
        model: "sonnet",
        message: "Open the handoff board",
      });
    } else if (typeof input === "string" && input.endsWith("Open the handoff board")) {
      const created = yield call("create_board", { name: "Release handoff" });
      yield call("post_to_board", {
        board: JSON.parse(created.output).id,
        workspace: (await startPosts.promise).workspace,
        body: [
          "@you Who should sign off on the mobile report?",
          ...options,
          "",
          "The desktop checks have passed.",
        ].join("\n"),
      });
    } else if (input === "Check the release candidate") {
      await finishReview.promise;
    } else if (typeof input === "string" && input.startsWith("Archive chat ")) {
      yield call("archive", { sessions: [input.slice("Archive chat ".length)] });
    } else if (input === planPrompt) {
      const read = yield call("read_board", {});
      assert.match(read.output, /Release checklist/);
      const write = yield call("post_to_board", { body: "A read-only turn cannot publish this." });
      assert.match(write.error, /refused \(read_only\)/);
      process.send("read-in-plan");
      await finishPlan.promise;
    } else if (typeof input === "string" && input.endsWith(handoff)) {
      yield call("post_to_board", { body: "The handoff is ready." });
    }
    yield { end: true };
  }
  await installScriptedChat(turn);
  const { getServerPort } = await import("../../apps/backend/src/server.ts");
  const { isConnected } = await import("../../apps/backend/src/services/agent/index.ts");
  await until(() => getServerPort() && isConnected(), 45000, "the scripted engine");
  process.send(getServerPort());
}

function desktopBridge() {
  const listen = () => () => {};
  window.electronAPI = {
    getDeusCloudSession: async () => ({ signedIn: false }),
    onDeusCloudAuthChanged: listen,
    getUpdateState: async () => ({ stage: "idle" }),
    onUpdateState: listen,
    isFullscreen: async () => false,
    onFullscreenChange: listen,
    on: listen,
    invoke: async () => null,
    openExternal: async (url) => {
      window.lastExternalUrl = url;
    },
    getAppVersion: async () => "test",
  };
}

async function checkComposerFocus(textarea) {
  const ring = () =>
    textarea.evaluate((el) =>
      getComputedStyle(el.closest("[data-slot=input-group]")).getPropertyValue("--tw-ring-shadow")
    );
  await textarea.evaluate((el) => el.blur());
  const resting = await ring();
  await textarea.focus();
  // The composer is the page's focus; its caret is its focus state, so the surface does not change.
  assert.equal(await ring(), resting, "Focusing the composer leaves its surface unchanged");
}

// Radix makes a newly opened layer the top one in a render after it mounts, and ignores Escape
// until then. Press it once the page is idle: after two frames, about one press in four was
// ignored. Every Escape pressed right after its layer opens goes through here.
async function dismiss(client, layer) {
  await client.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestIdleCallback(resolve, { timeout: 1000 }))
      )
  );
  await client.keyboard.press("Escape");
  await layer.waitFor({ state: "detached" });
}

async function run() {
  const parent = process.env.DEUS_BOARD_LAB_ROOT ?? tmpdir();
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, "board-"));
  const repo = path.join(dir, "project");
  await mkdir(repo);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", [
    "-C",
    repo,
    "-c",
    "user.name=Deus",
    "-c",
    "user.email=test@localhost",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "Start",
  ]);
  const database = path.join(dir, "deus.db");
  const db = new Database(database);
  db.exec(SCHEMA_SQL);
  db.prepare(
    "INSERT INTO repositories (id,name,root_path,git_default_branch) VALUES ('project','Workbench',?,'main')"
  ).run(repo);
  db.exec(
    "INSERT INTO repositories (id,name,git_origin_url) VALUES ('hosted','Hosted project','https://github.com/example/hosted.git')"
  );
  db.close();
  await writeFile(
    path.join(dir, "preferences.json"),
    JSON.stringify({ onboarding_completed: true, remote_access_enabled: false, chat_view: "full" })
  );
  // The fixture supplies the GitHub CLI and a fresh home for every provider lookup.
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const log = await open(path.join(dir, "backend.log"), "w");
  const child = fork(new URL(import.meta.url), [], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", log.fd, log.fd, "ipc"],
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      DEUS_BUNDLED_BIN_DIR: bin,
      PORT: "0",
      DATABASE_PATH: database,
      DEUS_USER_DATA_DIR: dir,
      DEUS_VAULT_NO_KEYCHAIN: "1",
      DEUS_WEB_ORIGINS: LOOPBACK_WEB_ORIGINS,
      DEUS_GITHUB_API_URL: "http://127.0.0.1:1",
      GIT_CEILING_DIRECTORIES: dir,
      AGENT_ALLOW_AGENTLESS: "0",
      TSX_TSCONFIG_PATH: path.join(root, "apps/backend/tsconfig.json"),
    },
  });
  let host, vite, browser;
  let passed = false;
  try {
    const port = await fixtureMessage(child, 45000);
    host = await connectBackend("http://127.0.0.1:" + port);
    vite = await createServer({
      configFile: path.join(root, "apps/web/vite.config.ts"),
      logLevel: "error",
      cacheDir: path.join(root, ".context/tmp/board-vite"),
      define: { "import.meta.env.VITE_BACKEND_PORT": JSON.stringify(String(port)) },
      server: {
        host: "127.0.0.1",
        port: await freePort(),
        strictPort: true,
        hmr: false,
        fs: { allow: [root] },
      },
    });
    await vite.listen();
    const base = vite.resolvedUrls.local[0];
    browser = await chromium.launch({ headless: true });
    const desktop = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: "dark",
    });
    await desktop.addInitScript(desktopBridge);
    const page = await desktop.newPage();
    page.setDefaultTimeout(18000);
    await page.goto(base);
    const flag = page.getByRole("button", { name: "Coordinator", exact: true });
    for (const name of ["Start new project", "Clone from GitHub", "Open local project"])
      await page.getByRole("button", { name, exact: true }).waitFor();
    assert.equal(await flag.count(), 0);
    await page.keyboard.press("Control+,");
    await page.getByRole("button", { name: "Experimental", exact: true }).click();
    const coordinatorSetting = page.getByRole("switch", { name: "Coordinator workspaces" });
    assert.equal(await coordinatorSetting.getAttribute("aria-checked"), "false");
    await coordinatorSetting.click();
    await page.getByRole("button", { name: "Back to app" }).click();
    await flag.waitFor();
    assert.equal(await page.locator("section[aria-label$=' workspaces']").count(), 0);
    assert.equal(await flag.getAttribute("aria-pressed"), "false");
    const openHomeFor = (repoId) =>
      page.evaluate(async (id) => {
        const { openNewWorkspace } = await import("/src/features/workspace/lib/newWorkspace.ts");
        openNewWorkspace({ repoId: id });
      }, repoId);
    await openHomeFor("hosted");
    await until(() => flag.isDisabled(), 5000, "cloud coordinator control");
    assert.equal(await flag.getAttribute("aria-pressed"), "false");
    await flag.locator("..").focus();
    await page
      .getByRole("tooltip")
      .filter({ hasText: "Coordinators run on this computer" })
      .waitFor();
    await openHomeFor("project");
    await until(() => flag.isEnabled(), 5000, "local coordinator control");
    await flag.hover();
    const description =
      "A coordinator starts and directs work in other workspaces and reports to you on a board.";
    await page.getByRole("tooltip").filter({ hasText: description }).waitFor();
    await flag.click();
    await flag.getByText("Coordinator", { exact: true }).waitFor();
    await page.locator("p").filter({ hasText: description }).waitFor();
    assert.equal(await flag.getAttribute("aria-pressed"), "true");
    if (process.env.DEUS_BOARD_SCREENSHOTS) {
      await page.waitForFunction(
        (button) => {
          for (let el = button; el; el = el.parentElement)
            if (Number(getComputedStyle(el).opacity) < 0.99) return false;
          return true;
        },
        await page.getByRole("button", { name: "Start new project", exact: true }).elementHandle()
      );
      await page.mouse.move(2, 2);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all(
          document
            .getAnimations()
            .filter((a) => a.effect?.getTiming().iterations !== Infinity)
            .map((a) => a.finished.catch(() => {}))
        );
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      await page.screenshot({
        path: path.join(process.env.DEUS_BOARD_SCREENSHOTS, "coordinator-home.png"),
        animations: "disabled",
        style: ".tsqd-parent-container{visibility:hidden!important}",
      });
    }
    const home = page.getByRole("textbox", { name: "Message to start a new workspace" });
    await home.fill(prompt);
    await home.press("Enter");
    const boards = page.getByRole("region", { name: "Boards" });
    const boardRow = boards.getByRole("button", { name: "release-desk" });
    await boardRow.click();
    const [board] = await host.read("boards");
    const sid = board.delivery_session_id;
    await host.write("updateSessionTitle", { sessionId: sid, title: "Release room" });
    const workspace = await host.read("workspace", { workspaceId: board.workspace_id });
    await mkdir(path.join(workspace.workspace_path, ".context"), { recursive: true });
    await writeFile(
      path.join(workspace.workspace_path, ".context/report.md"),
      "# Release verification\n"
    );
    assert.equal(workspace.role, "coordinator");
    assert.equal(new URL(page.url()).pathname, "/b/" + board.id);
    // An existing coordinator and its board keep working when creation is switched off.
    await host.write("saveSetting", { key: "coordinator_workspaces", value: false });
    await page.reload();
    const feed = page.getByRole("region", { name: "Channel messages" });
    await feed
      .getByText("No posts yet. The coordinator posts here when it starts or finishes work.")
      .waitFor();
    assert.equal(await page.getByRole("button", { name: /^\d+ workspaces?$/ }).count(), 0);
    const mobileWorkspace = await host.write("createWorkspace", { repository_id: "project" });
    await until(
      async () => {
        const w = await host.read("workspace", { workspaceId: mobileWorkspace.workspaceId });
        return w.state === "ready";
      },
      20000,
      "reply subject workspace"
    );
    const subject = await host.read("workspace", { workspaceId: mobileWorkspace.workspaceId });
    await host.write("updateWorkspaceTitle", {
      workspaceId: subject.id,
      title: "Mobile verification",
    });
    await mkdir(path.join(subject.workspace_path, ".context"), { recursive: true });
    await writeFile(
      path.join(subject.workspace_path, ".context/report.md"),
      "# " + reportTitle + "\n"
    );
    await copyFile(
      path.join(root, "apps/web/public/favicon-16x16.png"),
      path.join(subject.workspace_path, "icon.png")
    );
    await writeFile(path.join(dir, "outside.md"), "Outside this workspace");
    await symlink(path.join(dir, "outside.md"), path.join(subject.workspace_path, "linked.md"));
    await copyFile(
      path.join(workspace.workspace_path, ".context/report.md"),
      path.join(workspace.workspace_path, ".context/release.md")
    );
    await copyFile(screenshotFile, path.join(workspace.workspace_path, "setup-guide.png"));
    await copyFile(
      path.join(root, "apps/web/public/animations/agent-dots-alpha.webm"),
      path.join(workspace.workspace_path, "walkthrough.webm")
    );
    await copyFile(
      path.join(root, "assets/deus-desktop-mobile.jpg"),
      path.join(workspace.workspace_path, "desktop.jpg")
    );
    await writeFile(
      path.join(workspace.workspace_path, ".context/verification-dashboard.html"),
      `<!-- <head> -->
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="re&#102;resh" content="0;url=https://example.org/?entity-refresh=1" />
  <meta content="0;url=https://example.org/?>" http-equiv="refresh" />
  <title>Release Verification Dashboard</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif;
      background: var(--deus-bg);
      color: var(--deus-text);
      padding: 24px;
      line-height: 1.5;
    }
    .header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; flex-wrap: wrap; }
    h1 { font-size: 18px; font-weight: 650; }
    .tabs { display: flex; gap: 6px; }
    button {
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      padding: 6px 12px;
      border-radius: 8px;
      border: 1px solid var(--deus-border);
      background: var(--deus-surface);
      color: var(--deus-text);
      cursor: pointer;
    }
    button.active {
      border-color: var(--deus-accent);
      background: var(--deus-accent);
      color: #fff;
    }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .card { background: var(--deus-surface); border: 1px solid var(--deus-border); border-radius: 10px; padding: 14px; }
    .label { font-size: 11px; color: var(--deus-text-muted); text-transform: uppercase; letter-spacing: 0.05em; }
    .value { font-size: 24px; font-weight: 700; margin-top: 4px; font-variant-numeric: tabular-nums; }
    .panel { background: var(--deus-surface); border: 1px solid var(--deus-border); border-radius: 10px; padding: 16px; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 0; border-bottom: 1px solid var(--deus-border); font-size: 13px; }
    .row:last-child { border-bottom: none; }
    .muted { color: var(--deus-text-muted); font-size: 12px; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1>Release Verification Dashboard</h1>
      <p class="muted">Interactive standalone HTML artifact synced to Deus theme tokens</p>
    </div>
    <div class="tabs">
      <button id="tab-overview" class="active" type="button">Overview</button>
      <button id="tab-findings" type="button">Findings (3)</button>
      <button id="inc-btn" type="button">+1 Check (<span id="count">0</span>)</button>
    </div>
  </div>
  <div class="grid">
    <div class="card"><div class="label">Checks Passing</div><div class="value">42 / 42</div></div>
    <div class="card"><div class="label">P0 Blockers</div><div class="value">0</div></div>
    <div class="card"><div class="label">Theme Mode</div><div class="value" id="theme-readout">init</div></div>
  </div>
  <div id="panel-overview" class="panel">
    <div class="row"><span>Desktop macOS build</span><span class="muted">Verified</span></div>
    <div class="row"><span>Hosted Web &amp; Relay</span><span class="muted">Verified</span></div>
    <div class="row"><span>Sandbox Isolation</span><span class="muted" id="sandbox-check">checking...</span></div>
  </div>
  <div id="panel-findings" class="panel hidden">
    <div class="row"><span>Finding #1 — boardOptions() multi-list fix</span><span class="muted">Resolved</span></div>
    <div class="row"><span>Finding #2 — COORDINATOR_GUIDE brevity</span><span class="muted">Resolved</span></div>
    <div class="row"><span>Finding #3 — Archival-safe HTML snapshots</span><span class="muted">Resolved</span></div>
  </div>
  <img id="embedded-data-img" alt="" width="2" height="2" style="position:absolute;opacity:0" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='2' height='2'%3E%3Crect width='2' height='2' fill='%235b8cff'/%3E%3C/svg%3E" />
  <p title="<script>" style="display:none"></p><meta http-equiv="refresh" content="0;url=https://example.org/?attr-bypass=1" />
  <button id="nav-exfil-btn" type="button" style="position:absolute;opacity:0;width:1px;height:1px">Nav check</button>
  <script>
    const countEl = document.getElementById("count");
    document.getElementById("inc-btn").addEventListener("click", () => {
      countEl.textContent = String(Number(countEl.textContent) + 1);
    });
    document.getElementById("nav-exfil-btn").addEventListener("click", () => {
      location.replace("https://example.org/?leak=" + encodeURIComponent(document.body.innerText.slice(0, 20)));
    });
    const tabOv = document.getElementById("tab-overview");
    const tabFn = document.getElementById("tab-findings");
    const panOv = document.getElementById("panel-overview");
    const panFn = document.getElementById("panel-findings");
    tabOv.addEventListener("click", () => {
      tabOv.classList.add("active"); tabFn.classList.remove("active");
      panOv.classList.remove("hidden"); panFn.classList.add("hidden");
    });
    tabFn.addEventListener("click", () => {
      tabFn.classList.add("active"); tabOv.classList.remove("active");
      panFn.classList.remove("hidden"); panOv.classList.add("hidden");
    });
    const themeEl = document.getElementById("theme-readout");
    const syncThemeReadout = () => {
      themeEl.textContent = document.documentElement.getAttribute("data-theme") || "unknown";
    };
    syncThemeReadout();
    window.addEventListener("message", (e) => {
      if (e.data && e.data.type === "deus:theme") setTimeout(syncThemeReadout, 0);
    });
    (async () => {
      const checks = [];
      checks.push(window.origin === "null" ? "opaque-origin:ok" : "opaque-origin:fail:" + window.origin);
      try {
        void window.parent.document.title;
        checks.push("parent-blocked:fail");
      } catch {
        checks.push("parent-blocked:ok");
      }
      let cspBlockedConnect = false;
      const onViolation = (e) => {
        const directive = e.effectiveDirective || e.violatedDirective || "";
        if (directive.startsWith("connect-src") && String(e.blockedURI || "").includes("example.org")) {
          cspBlockedConnect = true;
        }
      };
      document.addEventListener("securitypolicyviolation", onViolation);
      try {
        await fetch("https://example.org/");
        checks.push("fetch-blocked:fail");
      } catch {
        // Yield one tick so Chromium delivers the queued securitypolicyviolation event.
        await new Promise((r) => setTimeout(r, 0));
        checks.push(cspBlockedConnect ? "fetch-blocked:ok" : "fetch-blocked:network-only");
      } finally {
        document.removeEventListener("securitypolicyviolation", onViolation);
      }
      document.getElementById("sandbox-check").textContent = checks.join(" · ");
    })();
  </script>
</body>
</html>`,
      "utf8"
    );
    child.send({ workspace: subject.slug, own: workspace.slug, previewUrl: base });
    const rootRow = feed.locator("article[data-seq='1']");
    await rootRow.getByText("Coordinator", { exact: true }).waitFor();
    const thumb = rootRow.getByRole("img", { name: "setup-guide.png" });
    await thumb.evaluate((el) => el.decode());
    await rm(path.join(workspace.workspace_path, "setup-guide.png"));
    await rm(path.join(workspace.workspace_path, ".context/verification-dashboard.html"));
    const clip = rootRow.locator("video");
    await clip.evaluate(async (el) => {
      await el.play();
      el.pause();
      el.currentTime = 2;
      await new Promise((resolve) => el.addEventListener("seeked", resolve, { once: true }));
    });
    const box = page.getByRole("dialog");
    const openThumb = rootRow.getByRole("button", { name: "Enlarge setup-guide.png" });
    assert.equal(await rootRow.locator("figcaption").count(), 0);
    assert.equal(
      await rootRow.getByRole("button", { name: "desktop.jpg", exact: true }).count(),
      1
    );
    await rootRow.getByRole("button", { name: "desktop.jpg", exact: true }).click();
    await box.getByText("3 / 3").waitFor();
    await page.keyboard.press("ArrowRight");
    await box.getByText("1 / 3").waitFor();
    await box.getByRole("button", { name: "Next media" }).click();
    await box.locator("video").waitFor();
    await dismiss(page, box);
    await rootRow.getByRole("button", { name: "Enlarge walkthrough.webm" }).click();
    await box.getByText("2 / 3").waitFor();
    await box.getByRole("button", { name: "Show desktop.jpg" }).click();
    await box.getByRole("img", { name: "desktop.jpg", exact: true }).evaluate((el) => el.decode());
    const download = page.waitForEvent("download");
    await box.getByRole("button", { name: "Download" }).click();
    assert.equal((await download).suggestedFilename(), "desktop.jpg");
    const displayed = box.getByRole("img", { name: "desktop.jpg", exact: true });
    const fitWidth = (await displayed.boundingBox()).width;
    await displayed.dblclick();
    await box.getByRole("button", { name: "Fit image" }).waitFor();
    assert.ok((await displayed.boundingBox()).width > fitWidth);
    await box.getByRole("button", { name: "Fit image" }).click();
    await box.getByRole("button", { name: "Zoom in" }).click();
    assert.ok((await displayed.boundingBox()).width > fitWidth);
    await box.getByRole("button", { name: "Fit image" }).waitFor();
    await page.keyboard.press("ArrowRight");
    await box.getByRole("button", { name: "View at 100%" }).waitFor();
    await dismiss(page, box);
    await openThumb.click();
    await page.waitForFunction(() => document.activeElement?.closest('[role="dialog"]'));
    await page
      .getByRole("dialog")
      .getByRole("img", { name: "setup-guide.png" })
      .evaluate((el) => el.decode());
    await dismiss(page, page.getByRole("dialog"));

    // Interactive HTML Artifact visual preview card -> clean centered modal, live JS + sandbox isolation, Fullscreen, and Mobile Sheet.
    const artifactCard = rootRow.locator('[data-no-thread-open="true"]');
    const artifactOpenBtn = rootRow.getByRole("button", {
      name: "Open Release Verification Dashboard",
    });
    await artifactOpenBtn.waitFor();
    // Card renders a script-disabled miniature preview iframe (`sandbox=""` inside `frame-src 'none'` host) and clean extracted title before clicking.
    const cardThumbFrame = artifactCard.locator('iframe[sandbox=""]');
    await cardThumbFrame.waitFor();
    assert.equal(await artifactCard.locator('iframe[sandbox="allow-scripts"]').count(), 0);
    const cardThumbDoc = artifactCard
      .frameLocator('iframe[sandbox=""]')
      .frameLocator("#deus-artifact");
    await cardThumbDoc.getByRole("heading", { name: "Release Verification Dashboard" }).waitFor();
    assert.equal(await cardThumbDoc.locator("meta[http-equiv]").count(), 1); // Only our CSP meta remains; all refresh bypasses stripped by DOMParser.
    assert.equal(
      await artifactCard
        .getByText(/Interactive HTML|Sandboxed|verification-dashboard\.html/)
        .count(),
      0
    );
    if (process.env.DEUS_ARTIFACT_SCREENSHOTS) {
      await mkdir(process.env.DEUS_ARTIFACT_SCREENSHOTS, { recursive: true });
      for (const colorScheme of ["dark", "light"]) {
        await page.emulateMedia({ colorScheme });
        await page.waitForFunction(
          (theme) => document.documentElement.classList.contains(theme),
          colorScheme
        );
        await cardThumbDoc.locator(`html[data-theme="${colorScheme}"]`).waitFor();
        await page.screenshot({
          path: path.join(
            process.env.DEUS_ARTIFACT_SCREENSHOTS,
            "board-card-" + colorScheme + ".png"
          ),
          animations: "disabled",
          style: ".tsqd-parent-container{visibility:hidden!important}",
        });
      }
      await page.emulateMedia({ colorScheme: "dark" });
      await page.waitForFunction(() => document.documentElement.classList.contains("dark"));
    }
    await artifactOpenBtn.click();
    const artifactDialog = page.getByRole("dialog");
    await artifactDialog.getByRole("heading", { name: "Release Verification Dashboard" }).waitFor();
    // Preview-only modal has no Source tab, Copy HTML, or dev metadata jargon.
    assert.equal(
      await artifactDialog.getByRole("button", { name: "Source", exact: true }).count(),
      0
    );
    assert.equal(
      await artifactDialog.getByText(/Sandboxed|verification-dashboard\.html/).count(),
      0
    );
    const artifactIframe = artifactDialog.locator('iframe[sandbox="allow-scripts"]');
    await artifactIframe.waitFor();
    const frame = artifactDialog
      .frameLocator('iframe[sandbox="allow-scripts"]')
      .frameLocator("#deus-artifact");
    await frame
      .locator("#sandbox-check")
      .filter({ hasText: "opaque-origin:ok · parent-blocked:ok · fetch-blocked:ok" })
      .waitFor();
    // Embedded offline data-URL image renders inside the nested interactive host CSP.
    assert.equal(
      await frame
        .locator("#embedded-data-img")
        .evaluate((img) => img.complete && img.naturalWidth > 0),
      true,
      "Embedded data-URL image loads inside interactive artifact frame"
    );
    // Measure centered geometry after the dialog entrance animation settles.
    await artifactDialog.evaluate((el) =>
      Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {})))
    );
    const normalDialogBox = await artifactDialog.boundingBox();
    assert.ok(
      normalDialogBox.x > 0 &&
        Math.abs(2 * normalDialogBox.x + normalDialogBox.width - page.viewportSize().width) < 2,
      "Desktop artifact modal is centered"
    );
    await frame.locator("#inc-btn").click();
    assert.equal(await frame.locator("#count").textContent(), "1");
    await frame.locator("#tab-findings").click();
    await frame.locator("#panel-findings").getByText("Finding #1").waitFor();
    await frame.locator("#tab-overview").click();
    if (process.env.DEUS_ARTIFACT_SCREENSHOTS) {
      await page.screenshot({
        path: path.join(process.env.DEUS_ARTIFACT_SCREENSHOTS, "artifact-modal-dark.png"),
        animations: "disabled",
        style: ".tsqd-parent-container{visibility:hidden!important}",
      });
    }
    // Theme switch updates iframe live via postMessage without resetting JS counter state.
    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForFunction(() => document.documentElement.classList.contains("light"));
    await frame.locator("#theme-readout").filter({ hasText: "light" }).waitFor();
    assert.equal(await frame.locator("#count").textContent(), "1");
    if (process.env.DEUS_ARTIFACT_SCREENSHOTS) {
      await page.screenshot({
        path: path.join(process.env.DEUS_ARTIFACT_SCREENSHOTS, "artifact-modal-light.png"),
        animations: "disabled",
        style: ".tsqd-parent-container{visibility:hidden!important}",
      });
    }
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction(() => document.documentElement.classList.contains("dark"));
    // Fullscreen toggle expands and restores the modal
    await artifactDialog.getByRole("button", { name: "Fullscreen", exact: true }).click();
    await until(
      async () => (await artifactDialog.boundingBox()).width > normalDialogBox.width + 100,
      4000,
      "artifact modal fullscreen expand"
    );
    await artifactDialog.getByRole("button", { name: "Exit fullscreen", exact: true }).click();
    await until(
      async () => Math.abs((await artifactDialog.boundingBox()).width - normalDialogBox.width) < 4,
      4000,
      "artifact modal fullscreen restore"
    );
    // Pressing Escape while focus is inside the sandboxed iframe closes the modal cleanly.
    await frame.locator("#inc-btn").focus();
    await page.keyboard.press("Escape");
    await artifactDialog.waitFor({ state: "detached" });

    // Self-navigation (location.replace) inside an interactive artifact is blocked by the outer frame-src 'none' CSP with zero network requests.
    const leakedUrls = [];
    const onRequest = (req) => {
      if (req.url().includes("example.org")) leakedUrls.push(req.url());
    };
    const cspNavBlocked = new Promise((resolve) => {
      const onConsole = (msg) => {
        if (msg.text().includes("frame-src 'none'") && msg.text().includes("example.org")) {
          page.off("console", onConsole);
          resolve(true);
        }
      };
      page.on("console", onConsole);
    });
    page.on("request", onRequest);
    await artifactOpenBtn.click();
    await artifactDialog
      .frameLocator('iframe[sandbox="allow-scripts"]')
      .frameLocator("#deus-artifact")
      .locator("#nav-exfil-btn")
      .click({ force: true });
    await Promise.race([
      cspNavBlocked,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Expected frame-src CSP block on self-navigation")), 4000)
      ),
    ]);
    assert.deepEqual(leakedUrls, [], "Self-navigation must emit zero external network requests");
    page.off("request", onRequest);
    await artifactDialog.getByRole("button", { name: "Close", exact: true }).click();
    await artifactDialog.waitFor({ state: "detached" });

    // Mobile Sheet check for HTML Artifact
    await page.setViewportSize({ width: 390, height: 844 });
    await artifactOpenBtn.click();
    const mobileSheet = page.getByRole("dialog");
    await mobileSheet.getByRole("heading", { name: "Release Verification Dashboard" }).waitFor();
    assert.equal(await mobileSheet.getByRole("button", { name: "Fullscreen" }).count(), 0);
    assert.equal(await mobileSheet.getByRole("button", { name: "Source" }).count(), 0);
    const mobileFrame = mobileSheet.locator('iframe[sandbox="allow-scripts"]');
    await mobileSheet
      .frameLocator('iframe[sandbox="allow-scripts"]')
      .frameLocator("#deus-artifact")
      .locator("#sandbox-check")
      .filter({ hasText: "opaque-origin:ok" })
      .waitFor();
    const mobileFrameBox = await mobileFrame.boundingBox();
    assert.ok(
      mobileFrameBox && mobileFrameBox.width >= 380 && mobileFrameBox.height > 400,
      `Mobile sheet iframe fills viewport (got ${JSON.stringify(mobileFrameBox)})`
    );
    if (process.env.DEUS_ARTIFACT_SCREENSHOTS) {
      await mobileSheet.evaluate(async (el) => {
        await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {})));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      });
      await page.screenshot({
        path: path.join(process.env.DEUS_ARTIFACT_SCREENSHOTS, "artifact-sheet-mobile.png"),
        animations: "disabled",
        style: ".tsqd-parent-container{visibility:hidden!important}",
      });
    }
    await mobileSheet.getByRole("button", { name: "Close", exact: true }).click();
    await mobileSheet.waitFor({ state: "detached" });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('[data-panel-group-direction="horizontal"]').waitFor();
    await until(
      async () =>
        (await page
          .locator("main")
          .filter({ has: feed })
          .last()
          .evaluate((el) => Math.round(el.getBoundingClientRect().width))) === 880,
      4000,
      "desktop layout restored after mobile sheet check"
    );

    if (process.env.DEUS_BOARD_SCREENSHOTS) {
      for (const colorScheme of ["dark", "light"]) {
        await page.emulateMedia({ colorScheme });
        await page.waitForFunction(
          (theme) => document.documentElement.classList.contains(theme),
          colorScheme
        );
        await page.screenshot({
          style: ".tsqd-parent-container{visibility:hidden!important}",
          path: path.join(process.env.DEUS_BOARD_SCREENSHOTS, "board-" + colorScheme + ".png"),
          animations: "disabled",
        });
      }
      await page.emulateMedia({ colorScheme: "dark" });
    }
    const place = workspace.title ?? workspace.slug;
    await page.getByRole("link", { name: "Open workspace, " + place }).waitFor();
    assert.equal(await rootRow.getByRole("link").count(), 0);
    assert.equal(await page.getByRole("button", { name: /^\d+ workspaces?$/ }).count(), 0);
    await feed.getByText("Today", { exact: true }).waitFor();
    const channelWidth = () =>
      page
        .locator("main")
        .filter({ has: feed })
        .last()
        .evaluate((el) => Math.round(el.getBoundingClientRect().width));
    assert.equal(await channelWidth(), 880);
    const boardType = await rootRow
      .locator(".markdown-content p")
      .first()
      .evaluate((el) => [getComputedStyle(el).fontSize, getComputedStyle(el).lineHeight]);
    await rootRow.hover();
    await rootRow.getByRole("button", { name: "Reply in thread" }).click();
    const thread = page.getByRole("complementary", { name: "Thread" });
    // Opening an artifact modal from inside the thread and pressing Escape closes only the modal, not the thread pane.
    await thread.getByRole("button", { name: "Open Release Verification Dashboard" }).click();
    const threadArtifactDialog = page.getByRole("dialog");
    await threadArtifactDialog
      .getByRole("heading", { name: "Release Verification Dashboard" })
      .waitFor();
    await threadArtifactDialog
      .frameLocator('iframe[sandbox="allow-scripts"]')
      .frameLocator("#deus-artifact")
      .locator("#sandbox-check")
      .filter({ hasText: "fetch-blocked:ok" })
      .waitFor();
    await page.keyboard.press("Escape");
    await threadArtifactDialog.waitFor({ state: "detached" });
    assert.equal(await thread.count(), 1, "Escape on artifact modal keeps ThreadPane open");
    const reply = thread.getByRole("textbox", { name: "Reply…" });
    await checkComposerFocus(reply);
    const divider = page.getByRole("separator").and(page.locator("[data-slot=resizable-handle]"));
    await divider.waitFor({ state: "attached" });
    assert.equal(Number(await divider.getAttribute("aria-valuenow")), 55);
    await divider.focus();
    await page.keyboard.press("ArrowLeft");
    await until(
      async () => Number(await divider.getAttribute("aria-valuenow")) < 55,
      4000,
      "workspace keyboard resize"
    );
    const keyboardWidth = Number(await divider.getAttribute("aria-valuenow"));
    const handle = await divider.boundingBox();
    const y = handle.y + handle.height / 2;
    await page.mouse.move(handle.x, y);
    await page.mouse.down();
    await page.mouse.move(handle.x + 38, y, { steps: 5 });
    await page.mouse.up();
    const savedWidth = Number(await divider.getAttribute("aria-valuenow"));
    assert.ok(savedWidth > keyboardWidth);
    await reply.evaluate(
      (el, png) => {
        const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
        const clipboardData = new DataTransfer();
        clipboardData.items.add(new File([bytes], "review.png", { type: "image/png" }));
        el.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true })
        );
      },
      await readFile(screenshotFile, "base64")
    );
    await thread.getByRole("button", { name: "Preview image review.png" }).waitFor();
    await reply.fill(question);
    await reply.press("Enter");
    const queuedReceipt = thread.getByRole("link", {
      name: "Queued for Coordinator · Release room",
    });
    await queuedReceipt.waitFor();
    // Losing a queued send leaves the board copy. Only the person's explicit retry delivers it.
    assert.equal(
      await thread.locator("article[data-seq='2'] [data-slot=avatar].rounded-full").count(),
      1
    );
    assert.equal(await thread.locator("article[data-seq='1'] [data-board-avatar=bot]").count(), 1);
    await queuedReceipt.hover();
    await page.getByRole("tooltip", { name: "Queued for Coordinator · Release room" }).waitFor();
    assert.equal(
      await page.locator('[data-slot="tooltip-content"] > [data-board-avatar="bot"]').count(),
      1
    );
    if (process.env.DEUS_BOARD_SCREENSHOTS) {
      for (const theme of ["dark", "light"]) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator("html." + theme).waitFor();
        await queuedReceipt.hover();
        await page
          .getByRole("tooltip", { name: "Queued for Coordinator · Release room" })
          .waitFor();
        await page.screenshot({
          path: path.join(process.env.DEUS_BOARD_SCREENSHOTS, "queued-tooltip-" + theme + ".png"),
          animations: "disabled",
        });
      }
      await page.emulateMedia({ colorScheme: "dark" });
    }
    await page.mouse.move(10, 10, { steps: 3 });
    const queued = (await host.read("queuedMessages", { sessionId: sid })).items[0];
    await host.write("removeQueuedMessage", { sessionId: sid, id: queued.id });
    await thread.getByRole("status").filter({ hasText: "Not delivered:" }).waitFor();
    if (process.env.DEUS_BOARD_SCREENSHOTS) {
      for (const theme of ["dark", "light"]) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator("html." + theme).waitFor();
        await page.screenshot({
          path: path.join(
            process.env.DEUS_BOARD_SCREENSHOTS,
            "not-delivered-thread-" + theme + ".png"
          ),
          animations: "disabled",
        });
      }
      await page.emulateMedia({ colorScheme: "dark" });
    }
    await thread.getByRole("button", { name: "Send again" }).click();
    await thread.getByRole("link", { name: "Queued for Coordinator · Release room" }).waitFor();
    child.send("release");
    const sentReceipt = thread.getByRole("link", { name: "Sent to Coordinator · Release room" });
    await sentReceipt.waitFor();
    await thread.getByText(/The release captain can review it today/).waitFor();
    await thread.locator("span.rounded-full").filter({ hasText: /^@/ }).waitFor();
    const delivered = thread.locator("article[data-seq='2']");
    await delivered.getByRole("button", { name: "Eyes, 1 reaction · Coordinator" }).waitFor();
    // Clicking plain body text inside the Thread pane must not hijack or close the open thread.
    const threadUrlBeforeClick = page.url();
    await delivered.locator(".markdown-content p").first().click();
    assert.equal(page.url(), threadUrlBeforeClick);
    const trigger = rootRow.getByRole("button", { name: "Add reaction" });
    await trigger.focus();
    await page.keyboard.press("Enter");
    const picker = page.getByRole("dialog", { name: "Choose a reaction" });
    await picker.getByRole("button", { name: "Thumbs up" }).focus();
    await page.keyboard.press("Enter");
    const combined = { name: "Thumbs up, 2 reactions · You, Coordinator", pressed: true };
    const pill = thread.getByRole("button", combined);
    await pill.hover();
    await page.getByRole("tooltip", { name: "2 reactions · You, Coordinator" }).waitFor();
    assert.equal(await pill.textContent(), "👍2");
    if (process.env.DEUS_BOARD_SCREENSHOTS) {
      await page.mouse.move(10, 10, { steps: 3 });
      await page
        .getByRole("tooltip", { name: "2 reactions · You, Coordinator" })
        .waitFor({ state: "detached" });
      for (const theme of ["dark", "light"]) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator("html." + theme).waitFor();
        await sentReceipt.hover();
        await page.getByRole("tooltip", { name: "Sent to Coordinator · Release room" }).waitFor();
        await page.screenshot({
          path: path.join(process.env.DEUS_BOARD_SCREENSHOTS, "sent-tooltip-" + theme + ".png"),
          animations: "disabled",
        });
      }
      await page.mouse.move(10, 10, { steps: 3 });
      await trigger.click();
      for (const theme of ["dark", "light"]) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator("html." + theme).waitFor();
        await page.screenshot({
          path: path.join(process.env.DEUS_BOARD_SCREENSHOTS, "reactions-" + theme + ".png"),
          animations: "disabled",
        });
      }
      await page.keyboard.press("Escape");
      await page.emulateMedia({ colorScheme: "dark" });
    }
    const subjectChip = thread
      .locator("article[data-seq='3']")
      .getByRole("link", { name: "Open workspace, Mobile verification" });
    assert.ok((await subjectChip.getAttribute("href")).includes(subject.id));
    await thread.getByRole("link", { name: "Release notes" }).click();
    assert.equal(await page.evaluate(() => window.lastExternalUrl), "https://example.org/releases");
    await thread.getByRole("link", { name: "Live preview" }).click();
    await page.waitForFunction(
      async ({ id, url }) => {
        const { workspaceLayoutActions } =
          await import("/src/features/workspace/store/workspaceLayoutStore.ts");
        const { workspaceTabs, activeWorkspaceTabId } = workspaceLayoutActions.getLayout(id);
        return workspaceTabs.some(
          (t) => t.id === activeWorkspaceTabId && t.kind === "browser" && t.url === url
        );
      },
      { id: subject.id, url: base }
    );
    await page.goto(base + "b/" + board.id + "?thread=1");
    const desktopFile = await openBoardReport(page, reportTitle);
    await page.mouse.click(5, 5);
    await desktopFile.waitFor({ state: "detached" });
    await openBoardReport(page, reportTitle);
    await dismiss(page, desktopFile);
    await openBoardReport(page, reportTitle);
    const bounds = await desktopFile.boundingBox();
    assert.ok(
      bounds.x > 0 && Math.abs(2 * bounds.x + bounds.width - page.viewportSize().width) < 2
    );
    await desktopFile.getByRole("button", { name: "Open in workspace" }).click();
    await page.getByRole("heading", { name: reportTitle, exact: true }).waitFor();
    assert.equal(await desktopFile.count(), 0);
    await page.goto(base + "b/" + board.id + "?thread=1");
    await thread.getByRole("button", { name: "Enlarge icon.png", exact: true }).waitFor();
    assert.equal(await thread.getByRole("button", { name: "icon.png", exact: true }).count(), 1);
    await thread.getByRole("button", { name: "boards.ts backend/api", exact: true }).waitFor();
    await thread.getByRole("button", { name: "boards.ts shared/api", exact: true }).waitFor();
    await thread.getByRole("button", { name: "icon.png", exact: true }).click();
    await desktopFile.getByRole("img", { name: "icon.png" }).evaluate((el) => el.decode());
    await desktopFile.getByRole("button", { name: "Open in workspace" }).click();
    await page.getByRole("button", { name: "Show in Files" }).waitFor();
    await page.getByRole("button", { name: "Open preview" }).click();
    const preview = await page.waitForFunction(async (id) => {
      const { workspaceLayoutActions: layout } =
        await import("/src/features/workspace/store/workspaceLayoutStore.ts");
      const { workspaceTabs, activeWorkspaceTabId } = layout.getLayout(id);
      const tab = workspaceTabs.find((t) => t.id === activeWorkspaceTabId);
      return tab?.kind === "browser" && tab.url;
    }, subject.id);
    const image = await page.request.get(await preview.jsonValue());
    assert.equal(image.headers()["content-type"], "image/png");
    assert.deepEqual(
      await image.body(),
      await readFile(path.join(subject.workspace_path, "icon.png"))
    );
    await page.goto(base + "b/" + board.id + "?thread=1");
    const outside = thread.getByRole("button", { name: "outside.md" });
    assert.ok(await outside.isDisabled());
    await thread.getByRole("button", { name: "linked.md" }).click();
    await desktopFile.getByText("Invalid file path", { exact: true }).waitFor();
    await desktopFile.getByRole("button", { name: "Close", exact: true }).click();
    await page.waitForFunction(() => document.activeElement?.textContent === "linked.md");
    await thread.getByRole("button", { name: "moved.md" }).click();
    await desktopFile.getByText("This file isn't in Mobile verification any more.").waitFor();
    await desktopFile.getByRole("button", { name: "Close", exact: true }).click();
    // Hovering the board's name shows its details; a workspace there opens it.
    const title = page.getByRole("heading", { level: 1 }).getByRole("button");
    const hovered = page.getByRole("region", { name: "Board details" });
    await title.hover();
    await hovered.getByRole("link", { name: "Open workspace, " + place }).waitFor();
    const deliveryChat = hovered.getByRole("link", { name: "Release room", exact: true });
    assert.ok((await deliveryChat.getAttribute("href")).includes(sid));
    await hovered.getByRole("button", { name: /^Mobile verification/ }).click();
    await until(
      () =>
        page.evaluate(async (id) => {
          const { useWorkspaceStore } = await import("/src/features/workspace/store/index.ts");
          return useWorkspaceStore.getState().selectedWorkspaceId === id;
        }, subject.id),
      5000,
      "open the named workspace"
    );
    await page.goto(base + "b/" + board.id + "?thread=1");
    assert.equal(
      (await host.read("boardThread", { boardId: board.id, thread: 1 })).replies.length,
      2
    );
    assert.equal(Number(await divider.getAttribute("aria-valuenow")), savedWidth);
    await thread.getByRole("link", { name: "Sent to Coordinator · Release room" }).click();
    const chatType = await page
      .getByText("The release checklist is ready.", { exact: true })
      .first()
      .evaluate((el) => [getComputedStyle(el).fontSize, getComputedStyle(el).lineHeight]);
    assert.deepEqual(boardType, chatType);
    await page.getByRole("log").getByRole("button", { name: "Read the release report" }).click();
    await page.getByRole("heading", { name: "Release verification", exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("#mobile-panel-chat").waitFor();
    assert.equal(await desktopFile.count(), 0);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("tab", { name: "report.md", selected: true }).waitFor();
    await page
      .getByText(/From #release-desk · thread 1/)
      .first()
      .waitFor();
    const card = page.getByRole("link", { name: "Open #release-desk" });
    const chatBox = page.locator('[data-slot="main-content"] textarea').first();
    await checkComposerFocus(chatBox);
    const sendChat = async (text) => {
      await chatBox.fill(text);
      await chatBox.press("Enter");
    };

    // The chat can work in Plan, but a delivery needs a turn that can answer the person.
    const idle = () =>
      until(async () => (await host.read("session", { sessionId: sid })).status === "idle");
    const publish = (content) =>
      host.write("sendMessage", {
        sessionId: sid,
        turnId: crypto.randomUUID(),
        content,
        agentHarness: "claude-code",
        model: "sonnet",
        permissionMode: "bypass_permissions",
      });
    await idle();
    const outcome = await fixtureMessage(child, 18000, () => sendChat("/plan " + planPrompt));
    assert.equal(outcome, "read-in-plan");
    await card.click();
    const channel = page.getByRole("textbox", { name: "Message #release-desk" });
    // @ completes a board workspace's name into the sentence: typing filters, Escape closes,
    // Shift+Enter and Shift+Tab pass through, and a name that does not fit is not inserted.
    const tags = page.getByRole("listbox", { name: "Workspaces on this board" });
    const option = tags.getByRole("option", { name: /^Mobile verification/ });
    await channel.focus();
    await page.keyboard.type("@zz");
    await page.getByRole("status").filter({ hasText: "No workspace matches" }).waitFor();
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await option.waitFor();
    await dismiss(page, tags);
    assert.equal(await channel.inputValue(), "@");
    // The next edit reopens it, and a later one does not close it again.
    await page.keyboard.type("M");
    await option.waitFor();
    await page.keyboard.press("Backspace");
    await option.waitFor();
    await channel.fill("@Mob");
    await option.waitFor();
    await page.keyboard.press("Shift+Enter");
    assert.equal(await channel.inputValue(), "@Mob\n");
    await page.keyboard.press("Backspace");
    await option.waitFor();
    await page.keyboard.press("Shift+Tab");
    assert.equal(await channel.evaluate((el) => el === document.activeElement), false);
    const full = "x".repeat(7990) + " @Mob";
    await channel.fill(full);
    await option.waitFor();
    await page.keyboard.press("Enter");
    assert.equal(await channel.inputValue(), full);
    await option.waitFor();
    await page.keyboard.press("Tab");
    assert.equal(await channel.evaluate((el) => el === document.activeElement), false);
    assert.equal(await channel.inputValue(), full);
    await channel.fill("");
    const mentionButton = page.getByRole("button", { name: "Mention a workspace" });
    await mentionButton.click();
    await option.waitFor();
    // With the list open, the @ button closes it rather than starting a second mention.
    await mentionButton.click();
    await tags.waitFor({ state: "detached" });
    assert.equal(await channel.inputValue(), "@");
    await channel.fill("");
    await mentionButton.click();
    await page.keyboard.type("mob");
    await tags.getByRole("option", { name: /^Mobile verification/, selected: true }).waitFor();
    await page.keyboard.press("Enter");
    await tags.waitFor({ state: "detached" });
    assert.equal(await channel.inputValue(), "@Mobile verification ");
    await page.keyboard.type(handoff);
    await channel.press("Enter");
    const refused = feed.locator("article[data-seq]").filter({ hasText: handoff });
    await refused.locator("span.rounded-full", { hasText: "@Mobile verification" }).waitFor();
    await refused.getByText(/Turn Plan off there with \/plan.*then choose Send again/).waitFor();
    if (process.env.DEUS_BOARD_SCREENSHOTS) {
      await rootRow.hover();
      for (const theme of ["dark", "light"]) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator("html." + theme).waitFor();
        await rootRow.hover();
        await page.screenshot({
          path: path.join(
            process.env.DEUS_BOARD_SCREENSHOTS,
            "not-delivered-channel-" + theme + ".png"
          ),
          animations: "disabled",
        });
      }
      await page.emulateMedia({ colorScheme: "dark" });
    }
    assert.equal((await host.read("queuedMessages", { sessionId: sid })).items.length, 0);
    child.send("finish-plan");
    await idle();
    // Clicking plain body text on a channel row opens its thread.
    await rootRow.locator(".markdown-content p").first().click();
    await thread.getByRole("link", { name: "Sent to Coordinator · Release room" }).click();
    const planChip = page.getByRole("button", { name: "Exit plan mode", exact: true });
    await planChip.waitFor();
    await sendChat("/plan");
    await planChip.waitFor({ state: "hidden" });
    await sendChat("Resume full access");
    await page.getByText("Resume full access", { exact: true }).first().waitFor();
    await idle();
    await card.click();
    await refused.getByRole("button", { name: "Send again" }).click();
    await refused.getByRole("link", { name: "Sent to Coordinator · Release room" }).waitFor();
    await refused.getByRole("button", { name: /1 reply/ }).waitFor();
    // Unopened thread with a new reply shows the unread dot; already-viewed thread #1 does not.
    await refused.locator("[aria-label='Unread replies']").waitFor();
    assert.equal(await rootRow.locator("[aria-label='Unread replies']").count(), 0);
    if (process.env.DEUS_BOARD_SCREENSHOTS) {
      for (const theme of ["dark", "light"]) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator("html." + theme).waitFor();
        await page.screenshot({
          style: ".tsqd-parent-container{visibility:hidden!important}",
          path: path.join(process.env.DEUS_BOARD_SCREENSHOTS, "unread-reply-" + theme + ".png"),
          animations: "disabled",
        });
      }
      await page.emulateMedia({ colorScheme: "dark" });
    }
    await refused.getByRole("button", { name: /1 reply/ }).click();
    await thread.getByText("The handoff is ready.", { exact: true }).waitFor();
    assert.equal(await refused.locator("[aria-label='Unread replies']").count(), 0);
    // Closing the thread keeps it seen.
    await page.getByRole("button", { name: "Close thread" }).click();
    await thread.waitFor({ state: "detached" });
    assert.equal(await refused.locator("[aria-label='Unread replies']").count(), 0);
    await refused.getByRole("button", { name: /1 reply/ }).click();
    await thread.getByText("The handoff is ready.", { exact: true }).waitFor();

    const mobile = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const phone = await mobile.newPage();
    await phone.goto(base + "s/local/w/" + workspace.id + "?session=" + sid);
    await phone.getByRole("log").waitFor();
    // This reader already has the report open in a desktop tab, with another file selected.
    await phone.evaluate(async (id) => {
      const { workspaceLayoutActions: layout } =
        await import("/src/features/workspace/store/workspaceLayoutStore.ts");
      layout.openFileTab(id, ".context/report.md");
      layout.openFileTab(id, "prior.md");
    }, workspace.id);
    await checkPhoneChatFile(phone);
    await phone.getByRole("button", { name: "Read the release report" }).tap();
    const chatFile = phone.getByRole("dialog");
    await chatFile.getByRole("heading", { name: "Release verification" }).waitFor();
    await phone.setViewportSize({ width: 1440, height: 900 });
    await phone.locator('[role="tab"]').filter({ hasText: "prior.md" }).waitFor();
    assert.ok(await chatFile.isVisible());
    await phone.goBack();
    await chatFile.waitFor({ state: "detached" });
    await phone.getByRole("tab", { name: "prior.md", selected: true }).waitFor();
    await phone.getByRole("tab", { name: "report.md", selected: false }).waitFor();
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.goto(base + "b/" + board.id + "?thread=1");
    await phone
      .getByRole("complementary", { name: "Thread" })
      .getByText(/release captain/)
      .waitFor();
    const phoneThread = phone.getByRole("complementary", { name: "Thread" });
    const oneWorkspace = { name: "1 workspace", exact: true };
    const phoneDetails = phone.getByRole("dialog", { name: "Board details" });
    await phone.setViewportSize({ width: 320, height: 675 });
    await phoneThread.getByRole("button", { name: "1 question", exact: true }).waitFor();
    await phoneThread.getByRole("button", oneWorkspace).tap();
    await phoneDetails
      .getByRole("button", { name: /Mobile verification.*1 question waiting/ })
      .waitFor();
    await dismiss(phone, phoneDetails);
    await phone.setViewportSize({ width: 390, height: 844 });
    await phoneThread.getByRole("button", combined).tap();
    await rootRow
      .getByRole("button", { name: "Thumbs up, 1 reaction · Coordinator", pressed: false })
      .waitFor();
    const phoneReply = phoneThread.locator("article[data-seq='2']");
    await phoneReply.getByRole("button", { name: "Add reaction" }).tap();
    if (process.env.DEUS_BOARD_SCREENSHOTS) {
      await phone.screenshot({
        path: path.join(process.env.DEUS_BOARD_SCREENSHOTS, "reactions-mobile.png"),
        animations: "disabled",
      });
    }
    await phone
      .getByRole("dialog", { name: "Choose a reaction" })
      .getByRole("button", { name: "Heart" })
      .tap();
    await phoneReply
      .getByRole("button", { name: "Heart, 1 reaction · You", pressed: true })
      .waitFor();
    if (process.env.DEUS_BOARD_SCREENSHOTS) {
      const posted = phone
        .getByRole("complementary", { name: "Thread" })
        .getByRole("img", { name: "review.png" });
      await posted.scrollIntoViewIfNeeded();
      await posted.evaluate((el) => el.decode());
      await phone.screenshot({
        style: ".tsqd-parent-container{visibility:hidden!important}",
        path: path.join(process.env.DEUS_BOARD_SCREENSHOTS, "board-mobile.png"),
        animations: "disabled",
      });
    }
    await mobile.route("https://example.org/releases", (route) =>
      route.fulfill({ body: "Release notes" })
    );
    const [external] = await Promise.all([
      phone.waitForEvent("popup"),
      phone.getByRole("link", { name: "Release notes" }).tap(),
    ]);
    await external.waitForURL("https://example.org/releases");
    await external.close();
    const phoneFile = await openBoardReport(phone, reportTitle);
    assert.equal(Math.round((await phoneFile.boundingBox()).width), 390);
    await phone.goBack();
    await phoneFile.waitFor({ state: "detached" });
    await phone.goForward();
    await phoneFile.getByRole("button", { name: "Open in workspace" }).click();
    await phone.waitForURL(
      (url) => url.pathname.endsWith("/w/" + subject.id) && url.searchParams.has("session")
    );
    await phoneFile.getByRole("heading", { name: reportTitle, exact: true }).waitFor();
    assert.equal(await phoneFile.getByRole("button", { name: "Open in workspace" }).count(), 0);
    await phone.goBack();
    await phoneFile.waitFor({ state: "detached" });
    assert.ok(new URL(phone.url()).pathname.endsWith("/w/" + subject.id));
    await phone.goto(base + "b/" + board.id + "?thread=1");
    await host.write("archiveWorkspace", { workspaceId: subject.id });
    await page.goto(base + "b/" + board.id + "?thread=1");
    for (const client of [page, phone]) {
      await openBoardReport(client, reportTitle, true);
      await client.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
    }
    await openBoardReport(phone, reportTitle, true);
    await rename(subject.workspace_path, subject.workspace_path + "-away");
    await writeFile(subject.workspace_path, "A regular file replaced the archived checkout.");
    await phoneFile.getByRole("button", { name: "Restore workspace" }).click();
    await phoneFile.getByText("Mobile verification's files are gone.").waitFor();
    assert.equal(await phoneFile.getByRole("button", { name: "Restore workspace" }).count(), 0);
    assert.equal((await host.read("workspace", { workspaceId: subject.id })).state, "archived");
    await phone.goBack();
    await phoneFile.waitFor({ state: "detached" });
    await rm(subject.workspace_path);
    await phone
      .getByRole("complementary", { name: "Thread" })
      .getByRole("button", { name: "report.md", exact: true })
      .click();
    await phoneFile.getByText("Mobile verification's files are gone.").waitFor();
    assert.equal(await phoneFile.getByRole("button", { name: "Restore workspace" }).count(), 0);
    await phone.goBack();
    await phoneFile.waitFor({ state: "detached" });
    await rename(subject.workspace_path + "-away", subject.workspace_path);
    await openBoardReport(page, reportTitle, true);
    await desktopFile.getByRole("button", { name: "Restore workspace" }).click();
    await desktopFile.getByRole("button", { name: "Open in workspace" }).waitFor();
    await desktopFile.getByRole("button", { name: "Close", exact: true }).click();
    assert.match(phone.url(), /\/s\/local\/b\/[^?]+\?thread=1/);
    await phone.getByRole("button", { name: "Back to channel" }).click();
    await phone.getByRole("button", { name: /2 replies.*Last reply/ }).waitFor();
    await phone.getByRole("button", { name: /2 replies/ }).click();
    await phone.getByRole("complementary", { name: "Thread" }).waitFor();
    await phone.goBack();
    // The channel is accessible while the outgoing thread still covers its header.
    await phone.getByRole("complementary", { name: "Thread" }).waitFor({ state: "detached" });
    await phone.getByRole("region", { name: "Channel messages" }).waitFor();
    await phone
      .getByRole("complementary", { name: "Thread", includeHidden: true })
      .waitFor({ state: "detached" });
    if (process.env.DEUS_BOARD_SCREENSHOTS) {
      await phone.screenshot({
        style: ".tsqd-parent-container{visibility:hidden!important}",
        path: path.join(process.env.DEUS_BOARD_SCREENSHOTS, "board-mobile-channel.png"),
        animations: "disabled",
      });
    }
    // On a phone a tap on the board's name opens its details. The name takes 44px of touch
    // without moving anything, and the coordinator chip under it keeps its own centre.
    const phoneTitle = phone.getByRole("heading", { level: 1 }).getByRole("button");
    assert.equal(await phoneTitle.evaluate((el) => getComputedStyle(el, "::after").height), "44px");
    const coordinatorChip = phone.getByRole("link", { name: "Open workspace, " + place });
    assert.ok(
      await coordinatorChip.evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      })
    );
    await phoneTitle.tap();
    await phoneDetails.getByRole("link", { name: "Release room", exact: true }).waitFor();
    await dismiss(phone, phoneDetails);
    // This phone has never selected a workspace in the fixture's cloud organization.
    await phone.evaluate(async () => {
      const { queryClient } = await import("/src/shared/api/queryClient.ts");
      queryClient.setQueryData(["cloudOrganizations"], {
        available: true,
        accountId: "fixture",
        defaultOrganizationId: "release",
        items: [{ id: "release", name: "Release team", role: "owner", ready: true }],
      });
    });
    await phone.getByRole("button", { name: "Toggle Sidebar", exact: true }).click();
    await phone.getByRole("button", { name: /switch where workspaces run/ }).click();
    await phone.getByRole("menuitem", { name: /Release team/ }).click();
    await phone.waitForURL((url) => url.pathname.replace(/\/$/, "") === "/s/local");
    await phone.locator("[aria-label='Channel messages']").waitFor({ state: "detached" });

    await page.setViewportSize({ width: 1024, height: 900 });
    await page.getByRole("button", { name: "Back to channel" }).waitFor();
    assert.equal(await page.getByRole("region", { name: "Channel messages" }).count(), 0);
    assert.equal(await page.locator("[aria-label='Channel messages']").count(), 1);
    await page.setViewportSize({ width: 1440, height: 900 });
    await mobile.close();
    await page.getByRole("button", { name: "Close thread" }).click();
    await publish("Publish the checklist history");
    await feed.getByText(`Checklist item ${historySize}`, { exact: true }).waitFor();
    await idle();
    await page.reload();
    await feed.getByText(`Checklist item ${historySize}`, { exact: true }).waitFor();
    assert.equal(await feed.locator("article[data-seq]").count(), 40);
    // Both the thread and the questions in it have fallen off their latest pages.
    const questions = page.getByRole("button", { name: "2 questions", exact: true });
    await questions.click();
    await page.getByRole("menuitem", { name: /Which build/ }).click();
    const build = thread.locator("article[data-seq]").filter({ hasText: "Which build" });
    await build.getByRole("button", { name: "1 Desktop" }).waitFor();
    assert.ok(await build.evaluate((row) => row === document.activeElement));
    await reply.fill("Could I see the change first?");
    await reply.press("Enter");
    await thread.getByText("Could I see the change first?").waitFor();
    await questions.click();
    await page.getByRole("menuitem", { name: /Which build/ }).click();
    await build.getByRole("button", { name: "Other answer" }).click();
    const written = page.getByRole("textbox", { name: "Your answer…" });
    await written.fill("Both builds");
    await written.press("Enter");
    await build.getByText("Both builds").waitFor();
    await thread.getByRole("button", { name: "Back to latest" }).click();
    await thread
      .getByRole("button", { name: "Go to question, Which build should we review?" })
      .click();
    await thread.locator("article[data-seq]:focus").getByText("Both builds").waitFor();
    await page.getByRole("button", { name: "1 question", exact: true }).click();
    await thread
      .locator("article:focus")
      .getByRole("button", { name: "Write an answer" })
      .waitFor();
    await thread.getByRole("button", { name: "Close thread" }).click();
    await idle();
    await feed.getByRole("button", { name: "Load earlier" }).click();
    await feed.getByText("Checklist item 40", { exact: true }).waitFor();
    assert.deepEqual(
      await feed.evaluate(async (el) => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return [el.scrollHeight > el.clientHeight, el.scrollTop];
      }),
      [true, 0],
      "The reader stays at the start of a full page of earlier posts"
    );
    await feed.getByRole("button", { name: "Load earlier" }).click();
    await feed.getByText("Release checklist", { exact: true }).waitFor();
    await feed.getByRole("button", { name: "Back to latest" }).click();
    await feed.getByText(`Checklist item ${historySize}`, { exact: true }).waitFor();
    // Let the initial scroll settle before appending a taller root to an already full page.
    await feed.evaluate(async () => {
      for (let frame = 0; frame < 15; frame++) await new Promise(requestAnimationFrame);
    });
    await publish("Publish the latest update");
    await feed.getByText("Final checklist update", { exact: true }).waitFor();
    await until(
      () => feed.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop <= 1),
      5000,
      "follow the latest post after the forty-row page fills"
    );
    await boardRow.locator("[aria-label='Unread posts']").waitFor({ state: "detached" });

    await idle();
    const sendResults = feed.getByRole("button", { name: "1 The release desk" });
    await sendResults.waitFor();
    const latestSeq = (await host.read("boards"))[0].last_seq;
    await host.write("setBoardReaction", {
      boardId: board.id,
      seq: latestSeq,
      emoji: "✅",
      active: true,
    });
    await host.write("archiveWorkspace", { workspaceId: board.workspace_id });
    await boardRow.waitFor({ state: "hidden" });
    await page.reload();
    await page.getByText("The coordinator workspace is archived.", { exact: true }).waitFor();
    await feed.getByText("Final checklist update", { exact: true }).waitFor();
    assert.equal(await page.getByRole("form", { name: "Channel message" }).count(), 0);
    assert.equal(await sendResults.count(), 0);
    assert.ok(
      await feed.getByRole("button", { name: "Check mark, 1 reaction · You" }).isDisabled()
    );
    assert.equal(await feed.getByRole("button", { name: "Add reaction" }).count(), 0);
    await host.write("updateWorkspace", { workspaceId: board.workspace_id, state: "ready" });
    await boardRow.waitFor();
    // The agent may archive a chat it started. Its board then delivers to the newest open chat.
    await host.write("saveSetting", { key: "coordinator_workspaces", value: true });
    await publish("Start the handoff chat");
    await page.getByRole("button", { name: "release-handoff" }).click();
    const handoffBoard = (await host.read("boards")).find((b) => b.name === "Release handoff");
    const original = handoffBoard.delivery_session_id;
    await host.write("sendMessage", {
      sessionId: subject.current_session_id,
      turnId: crypto.randomUUID(),
      content: "Check the release candidate",
      agentHarness: "claude-code",
      model: "sonnet",
      permissionMode: "bypass_permissions",
    });
    const waitingRow = boards.getByRole("button", { name: /release-handoff/ });
    const count = waitingRow.getByLabel("1 question waiting");
    const decision = feed.locator("article[data-seq]").filter({ hasText: "Who should sign off" });
    const chip = decision.getByRole("link", { name: /Open workspace, Mobile verification/ });
    await count.waitFor();
    await chip.locator("canvas").waitFor();
    assert.match(await chip.getAttribute("title"), /working/i);
    assert.equal(await chip.innerText(), "Mobile verification");
    const pick = decision.getByRole("button", { name: /1 Ask the release captain/ });
    await pick.waitFor();
    assert.equal(await decision.locator("button a, button button").count(), 0);
    const nameBox = () => waitingRow.getByText("release-handoff", { exact: true }).boundingBox();
    // The workspace count opens the same details to keep, and so do a click and Enter on the name.
    const details = page.getByRole("dialog", { name: "Board details" });
    const workspaces = page.getByRole("button", oneWorkspace);
    await workspaces.click();
    await details
      .getByRole("button", { name: /Mobile verification.*1 question waiting.*Working/ })
      .waitFor();
    await details.getByText("1 question", { exact: true }).waitFor();
    await dismiss(page, details);
    // A click on the name keeps its hover card where it is, with no second entrance.
    await title.hover();
    await hovered.waitFor();
    await title.click();
    await details.waitFor();
    assert.equal(await hovered.count(), 0);
    assert.equal(await details.evaluate((el) => getComputedStyle(el).animationName), "none");
    await dismiss(page, details);
    await title.focus();
    await page.keyboard.press("Enter");
    await details.getByText("Your messages go to", { exact: true }).waitFor();
    await dismiss(page, details);
    assert.ok(await title.evaluate((el) => el === document.activeElement));
    await decision.hover();
    await decision.getByRole("button", { name: "Reply in thread" }).click();
    // Both actions stay accessible in the smallest resizable channel.
    await page.setViewportSize({ width: 1216, height: 900 });
    await divider.press("Home");
    await until(async () => (await channelWidth()) < 250, 4000, "narrow board channel");
    await workspaces.click();
    await details.getByRole("button", { name: /Mobile verification/ }).waitFor();
    await dismiss(page, details);
    await page.getByRole("button", { name: "1 question", exact: true }).click();
    await thread.locator("article[data-seq='1']:focus").waitFor();
    // The Boards section re-expands after the coordinator's restore above; measure once it has settled.
    let beforeAnswer;
    await until(
      async () => {
        const box = await nameBox();
        const still = JSON.stringify(box) === JSON.stringify(beforeAnswer);
        beforeAnswer = box;
        return still;
      },
      5000,
      "the sidebar to settle"
    );
    await thread.getByRole("button", { name: /1 Ask the release captain/ }).click();
    await count.waitFor({ state: "detached" });
    await decision.getByRole("list").waitFor();
    assert.equal(await pick.count(), 0);
    await thread.getByRole("list").first().waitFor();
    await workspaces.click();
    await details.getByRole("button", { name: /Mobile verification Working/ }).waitFor();
    assert.equal(await details.getByText("Waiting on you").count(), 0);
    await dismiss(page, details);
    await thread.getByRole("button", { name: "Close thread" }).click();
    assert.deepEqual(await nameBox(), beforeAnswer);
    await page.setViewportSize({ width: 1440, height: 900 });
    const decisionThread = await host.read("boardThread", { boardId: handoffBoard.id, thread: 1 });
    assert.deepEqual(
      decisionThread.replies.map((post) => post.body),
      [options[0]]
    );
    child.send("finish-review");
    await chip.locator("canvas").waitFor({ state: "detached" });
    const subjectRow = page.locator(`[data-workspace-id="${subject.id}"]`);
    const state = (await subjectRow.getAttribute("aria-label")).split(", ").at(-1);
    assert.match(state, /^(idle|unread activity)$/);
    assert.equal((await chip.getAttribute("title")).toLowerCase(), `mobile verification, ${state}`);
    assert.equal(
      await chip.getByTitle("unread activity").count(),
      state === "unread activity" ? 1 : 0
    );
    await until(
      async () => (await host.read("session", { sessionId: original })).status === "idle"
    );
    await idle();
    const replacement = await host.write("createSession", { workspaceId: board.workspace_id });
    await host.write("updateSessionTitle", {
      sessionId: replacement.id,
      title: "Release follow-up",
    });
    await publish(`Archive chat ${original}`);
    await until(
      async () => (await host.read("session", { sessionId: original })).is_hidden,
      10000,
      "the agent archiving its board's original chat"
    );
    const handoffChannel = page.getByRole("textbox", { name: "Message #release-handoff" });
    await handoffChannel.fill(handoff);
    await handoffChannel.press("Enter");
    const switched = feed.getByRole("link", { name: "Sent to Coordinator · Release follow-up" });
    await switched.waitFor();
    assert.ok((await switched.getAttribute("href")).includes(replacement.id));
    const switchedBoard = (await host.read("boards")).find((b) => b.id === handoffBoard.id);
    assert.equal(switchedBoard.delivery_session_id, replacement.id);
    await switched
      .locator("xpath=ancestor::article")
      .getByRole("button", { name: "1 reply" })
      .click();
    await thread.getByText("The handoff is ready.", { exact: true }).waitFor();

    // A mixed drop keeps the image, which survives closing its thread and sends without a caption.
    await reply.evaluate(
      (el, png) => {
        const data = new DataTransfer();
        data.items.add(new File(["notes"], "notes.txt", { type: "text/plain" }));
        data.items.add(
          new File([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], "handoff.png", {
            type: "image/png",
          })
        );
        el.dispatchEvent(
          new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data })
        );
      },
      await readFile(screenshotFile, "base64")
    );
    await page.getByText("Attach PNG, JPEG, GIF, or WebP images.", { exact: true }).waitFor();
    await thread.getByRole("button", { name: "Preview image handoff.png" }).waitFor();
    await thread.getByRole("button", { name: "Close thread" }).click();
    await switched
      .locator("xpath=ancestor::article")
      .getByRole("button", { name: "1 reply" })
      .click();
    await thread.getByRole("button", { name: "Preview image handoff.png" }).waitFor();
    await reply.press("Enter");
    const imageOnly = thread
      .getByRole("img", { name: "handoff.png" })
      .locator("xpath=ancestor::article[@data-seq]");
    await imageOnly
      .getByRole("link", { name: "Sent to Coordinator · Release follow-up" })
      .waitFor();

    // Turning the preference off also applies to a coordinator already selected in a draft.
    await host.write("saveSetting", { key: "coordinator_workspaces", value: true });
    await openHomeFor("project");
    await flag.click();
    const hint = page.locator("p").filter({ hasText: description });
    await hint.waitFor();
    await host.write("saveSetting", { key: "coordinator_workspaces", value: false });
    await flag.waitFor({ state: "detached" });
    await hint.waitFor({ state: "detached" });
    await home.fill("Read the project");
    await home.press("Enter");
    await page.getByRole("log").getByText("Read the project", { exact: true }).waitFor();
    const ordinaryRow = page.locator('[data-workspace-id][aria-current="page"]');
    const workspaceId = await ordinaryRow.getAttribute("data-workspace-id");
    const before = await host.read("workspace", { workspaceId });
    assert.equal(before.role, null);
    await until(
      async () =>
        (await host.read("messages", { sessionId: before.current_session_id })).turns.some(
          (t) => t.endedAt
        ),
      10000,
      "ordinary chat's first turn"
    );
    await ordinaryRow.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Copy link" }).waitFor();
    const promote = page.getByRole("menuitem", { name: "Make coordinator" });
    assert.equal(await promote.count(), 0);
    await host.write("saveSetting", { key: "coordinator_workspaces", value: true });
    await promote.click();
    await page
      .locator("[data-sonner-toast]")
      .filter({ hasText: "Now a coordinator. New chats here get its tools." })
      .getByRole("button", { name: "New chat", exact: true })
      .click();
    await until(
      async () => (await host.read("sessions", { workspaceId })).length === 2,
      10000,
      "new coordinator chat"
    );
    await ordinaryRow.click({ button: "right" });
    assert.equal(
      await page.getByRole("menuitem", { name: /Make coordinator|Remove coordinator/ }).count(),
      0
    );
    passed = true;
    console.log("Board journey passed");
  } catch (error) {
    console.error("Board journey diagnostics:", dir);
    throw error;
  } finally {
    await browser?.close();
    await vite?.close();
    host?.close();
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "exit");
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await stopped;
      clearTimeout(timer);
    }
    await log.close();
    if (passed && !process.env.DEUS_BOARD_LAB_ROOT) await rm(dir, { recursive: true, force: true });
  }
}

if (process.send) await backendProcess();
else await run();
