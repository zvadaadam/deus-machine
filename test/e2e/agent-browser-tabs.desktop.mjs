// Drive the built app's agent tabs with its pinned CLI, from first open to restart.
// A model-free Claude CLI fixture calls BrowserShow through the real SDK and backend.
/* global window, document, requestAnimationFrame, getComputedStyle */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { SCHEMA_SQL } from "../../shared/schema.ts";
import { workspaceLink } from "../../shared/workspace-link.ts";
import { launchInBackground, watchForeground } from "./lib/launch-in-background.mjs";
import { connectBackend } from "./lib/operations.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const backendCwd = path.join(root, "apps/backend");
const pictures = path.join(root, ".context/one-browser/journey");
const require = createRequire(import.meta.url);
const manifest = require.resolve("agent-browser/package.json");
const { findNativeBinary, nativeTarget } = createRequire(manifest)("./scripts/native.js");
const binary = findNativeBinary(path.dirname(manifest), nativeTarget());
assert(binary, "The pinned agent-browser binary is missing");
const run = promisify(execFile);
const sessionId = crypto.randomUUID();
const workspaceId = crypto.randomUUID();
const timeout = 15_000;
const scratch = path.join(root, ".context/tmp");
await mkdir(scratch, { recursive: true });
const directory = await mkdtemp(path.join(scratch, "tabs-"));
const data = path.join(directory, "data");
const tmp = path.join(directory, "tmp");
const database = path.join(data, "deus.db");
const claude = path.join(directory, "fixture.mjs");
const hidden = path.join(directory, "hidden.cjs");
// Let the SDK initialize normally. Once a user message starts the turn, each
// marker asks the fixture to send a real MCP request over the SDK control stream.
// Save the corresponding response verbatim before the journey checks the outcome.
const fixtureCli = `#!/usr/bin/env node
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
let next = 0;
let active = false;
let hasTools = false;
const file = id => join(import.meta.dirname, id);
function emit(role, block) {
  console.log(JSON.stringify({
    type: role, uuid: crypto.randomUUID(), parent_tool_use_id: null,
    message: { role, content: [block] },
  }));
}
setInterval(() => {
  const id = "tool-" + next;
  if (!active || !hasTools || !existsSync(file(id))) return;
  const { name, input } = JSON.parse(readFileSync(file(id), "utf8"));
  next++;
  // BrowserShow reaches the window via the completed tool part in the live transcript.
  emit("assistant", { type: "tool_use", id, name: "mcp__deus_chat_tools__" + name, input });
  console.log(JSON.stringify({
    type: "control_request", request_id: id,
    request: {
      subtype: "mcp_message", server_name: "deus_chat_tools",
      message: { jsonrpc: "2.0", id, method: "tools/call",
        params: { name, arguments: input } },
    },
  }));
}, 50).unref();
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.type === "user") active = true;
  if (request.type === "control_request") {
    if (request.request.subtype === "initialize") {
      hasTools = request.request.sdkMcpServers?.includes("deus_chat_tools");
    }
    console.log(JSON.stringify({ type: "control_response", response: {
      subtype: "success", request_id: request.request_id, response: { models: [] },
    }}));
  }
  if (request.type === "control_response" && request.response.request_id === "tool-" + (next - 1)) {
    const rpc = request.response.response?.mcp_response;
    if (rpc?.result) emit("user", { type: "tool_result", tool_use_id: rpc.id,
      content: rpc.result.content, is_error: !!rpc.result.isError });
    const result = file(request.response.request_id);
    writeFileSync(result + ".tmp", line);
    renameSync(result + ".tmp", result + ".json");
  }
}
`;

let toolIndex = 0;
async function showPage(url) {
  const name = "BrowserShow";
  const id = "tool-" + toolIndex++;
  const marker = path.join(directory, id);
  const reply = marker + ".json";
  await writeFile(marker + ".tmp", JSON.stringify({ name, input: { url } }));
  await rename(marker + ".tmp", marker);
  await until(name + " reply at the fixture CLI", () => existsSync(reply));
  const { response } = JSON.parse(await readFile(reply, "utf8"));
  assert.equal(response.subtype, "success", response.error);
  const rpc = response.response.mcp_response;
  assert.equal(rpc.id, id);
  assert(!rpc.error, rpc.error?.message);
  const text = rpc.result.content[0].text;
  assert(!rpc.result.isError, text);
  assert.equal(JSON.parse(text).browserShow.url, url);
}

// The shared background shim keeps Electron inactive. Keep this window entirely
// hidden too, including the app's delayed show, and suppress startup error sheets.
const hiddenMain = `
for (const name of ["uncaughtException", "unhandledRejection"]) {
  process.on(name, error => { console.error(name, error); process.exit(1); });
}
const { app, BrowserWindow, dialog } = require("electron");
if (process.platform === "darwin") {
  app.setActivationPolicy("prohibited");
  app.dock?.hide();
}
BrowserWindow.prototype.show = BrowserWindow.prototype.showInactive = () => {};
app.on("browser-window-created", (_, win) => {
  win.setFocusable(false);
  win.on("show", () => { console.error("Unexpected visible window"); process.exit(1); });
});
dialog.showErrorBox = () => { console.error("Unexpected Electron error box"); process.exit(1); };
dialog.showMessageBox = dialog.showMessageBoxSync = dialog.showErrorBox;
dialog.showOpenDialog = dialog.showSaveDialog = () => {
  console.error("Unexpected Electron file dialog");
  process.exit(1);
};
dialog.showOpenDialogSync = dialog.showSaveDialogSync = dialog.showOpenDialog;
// Protect the screen and system clipboard. Let the app decide first, then
// record and veto any grant so the permission step fails safely.
app.unexpectedGrants = [];
app.fullscreenDenied = false;
app.on("session-created", (session) => {
  function checked(contents, permission, allowed) {
    if (permission === "fullscreen" && contents?.getType() === "webview" && !allowed)
      app.fullscreenDenied = true;
    if (allowed && contents?.getType() === "webview" &&
        ["fullscreen", "pointerLock", "clipboard-sanitized-write"].includes(permission)) {
      app.unexpectedGrants.push(permission);
      return false;
    }
    return allowed;
  }
  const check = session.setPermissionCheckHandler.bind(session);
  session.setPermissionCheckHandler = handler => check(handler && ((wc, name, ...args) =>
    checked(wc, name, handler(wc, name, ...args))));
  const request = session.setPermissionRequestHandler.bind(session);
  session.setPermissionRequestHandler = handler => request(handler && ((wc, name, reply, details) =>
    handler(wc, name, allowed => reply(checked(wc, name, allowed)), details)));
});
`;

async function seed() {
  const project = path.join(directory, "project");
  await mkdir(path.join(project, ".deus", "local"), { recursive: true });
  await mkdir(data);
  await mkdir(tmp);
  await writeFile(claude, fixtureCli, { mode: 0o700 });
  await writeFile(hidden, hiddenMain);
  await writeFile(
    path.join(data, "preferences.json"),
    JSON.stringify({
      onboarding_completed: true,
      remote_access_enabled: false,
    })
  );
  const db = new Database(database);
  try {
    db.exec(SCHEMA_SQL);
    const repo = crypto.randomUUID();
    db.prepare("INSERT INTO repositories (id, name, root_path) VALUES (?, 'Agent tabs', ?)").run(
      repo,
      project
    );
    db.prepare(
      `INSERT INTO workspaces (id, repository_id, slug, title, state, setup_status, current_session_id, first_session_id)
       VALUES (?, ?, 'local', 'Local fixture', 'ready', 'completed', ?, ?)`
    ).run(workspaceId, repo, sessionId, sessionId);
    db.prepare(
      "INSERT INTO sessions (id, workspace_id, title, agent_harness) VALUES (?, ?, 'Browser check', 'claude-code')"
    ).run(sessionId, workspaceId);
  } finally {
    db.close();
  }
}

const visits = { "/saved-a": 0, "/saved-b": 0, "/opened-now": 0 };
const frameVisits = { "/cookies": 0, "/frame": 0 };
const reportBytes = Buffer.from("item,total\nalpha,42\nbeta,99\n");
const evilBytes = Buffer.from("contained inside downloads\n");
const slow = Promise.withResolvers();
const outside = "http://outside.test/left";
const site = createServer((request, response) => {
  if (request.url === "/download/report.csv") {
    response.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="report.csv"',
      "Cache-Control": "no-store",
    });
    return response.end(reportBytes);
  }
  if (request.url === "/download/evil") {
    response.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": 'attachment; filename="../../evil.txt"',
      "Cache-Control": "no-store",
    });
    return response.end(evilBytes);
  }
  if (request.url === "/download/person.csv") {
    response.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="person.csv"',
      "Cache-Control": "no-store",
    });
    return response.end("person,only\n1,yes\n");
  }
  if (request.url === "/show") {
    response.writeHead(302, { Location: "/landing" });
    return response.end();
  }
  if (request.url === "/exit") {
    // Playwright routes only the first URL in a redirect chain. Have the
    // page start a new navigation so the test serves the outside origin.
    response.writeHead(200, { "Content-Type": "text/html" });
    return response.end(`<script>location.replace("${outside}")</script>`);
  }
  if (Object.hasOwn(visits, request.url)) visits[request.url]++;
  if (Object.hasOwn(frameVisits, request.url)) frameVisits[request.url]++;
  if (request.url === "/slow") {
    response.setHeader("Content-Type", "text/html");
    return void slow.promise.then(() => response.end("<title>Finished</title>"));
  }
  if (request.url === "/worker.js") {
    response.writeHead(200, { "Content-Type": "text/javascript" });
    response.end("postMessage(navigator.userAgent)");
    return;
  }
  if (request.url === "/frame") {
    response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    response.end(`<!doctype html>
      <style>body{margin:8px;font:16px system-ui}input{font:inherit;padding:4px 8px;width:220px}</style>
      <form id="frameForm"><label>Frame input <input id="frameInput"></label></form>
      <script>
        window.frameState = { value: "", submitted: null, keys: [] };
        frameInput.oninput = () => { frameState.value = frameInput.value; };
        frameInput.onkeydown = e => frameState.keys.push(e.key);
        frameForm.onsubmit = e => { e.preventDefault(); frameState.submitted = frameInput.value; };
        parent.postMessage("frame ready", "*");
      </script>`);
    return;
  }
  const title =
    {
      "/": "Notebook",
      "/own": "Personal tab",
      "/agent": "Agent popup",
      "/person": "Person popup",
      "/landing": "Shown here",
      "/again": "Another show",
      "/unload": "Unload guard",
      "/after-unload": "After unload",
      "/saved-a": "Saved A",
      "/saved-b": "Saved B",
      "/opened-now": "Opened now",
    }[request.url] ?? "Extra";
  response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
  response.end(`<!doctype html><title>${title}</title>
    <style>
      body { margin: 24px; font: 18px system-ui }
      button, input { font: inherit; padding: 6px 10px }
      input {width: 46vw}
      button {margin-bottom: 6px}
      form { margin-bottom: 16px }
      .tools { position: absolute; left: 24px; top: 410px; right: 24px; display: flex; flex-wrap: wrap; gap: 8px; align-items: center }
    </style>
    <h1>${title}</h1>
    ${request.url === "/saved-b" ? '<a href="/opened-now">Open another page</a>' : ""}
    <form><label>Name <input id="nameField"></label></form>
    <button id="hit" style="position:absolute;left:24px;top:270px;width:120px;height:48px">Count</button>
    <button id="agentPopup">Open in background</button>
    <button id="popup" style="position:absolute;left:164px;top:270px;width:120px;height:48px">Popup</button>
    <div style="position:absolute;left:24px;top:350px">
      <button id="lock">Lock pointer</button>
      <button id="expand">Fullscreen</button>
      <button id="copy">Copy</button>
    </div>
    ${
      request.url === "/"
        ? `<div class="tools">
      <button id="alertBtn">Alert</button>
      <button id="confirmBtn">Confirm</button>
      <a id="downloadReport" href="/download/report.csv">Download report</a>
      <a id="downloadEvil" href="/download/evil">Download evil</a>
      <a id="downloadPerson" href="/download/person.csv">Download person</a>
      <input id="uploadField" type="file">
      <span id="uploadStatus"></span>
    </div>`
        : ""
    }
    ${
      request.url === "/unload"
        ? '<div class="tools"><button id="armUnload">Arm beforeunload</button></div>'
        : ""
    }
    <script>
      window.state = { frames: 0, presses: [], clicks: 0, keys: [], alerted: 0, confirms: [], uploads: [], loadId: crypto.randomUUID() };
      if (location.pathname === "/") {
        document.cookie = "notebook=kept; Path=/";
        const worker = new Worker("/worker.js");
        worker.onmessage = event => {
          state.workerAgent = event.data;
          worker.terminate();
        };
      }
      if (location.pathname === "/cookies") {
        document.cookie = "local=clear; Path=/";
        const frame = document.createElement("iframe");
        frame.id = "foreignFrame";
        frame.style.cssText = "position:absolute;left:24px;top:410px;width:360px;height:120px;border:1px solid #999";
        frame.src = "http://127.0.0.1:" + location.port + "/frame";
        addEventListener("message", event => {
          if (event.source === frame.contentWindow && event.data === "frame ready") state.frame = event.origin;
        });
        document.body.append(frame);
      }
      state.resizes = 0;
      addEventListener("resize", () => state.resizes++);
      function tick() { state.frames++; requestAnimationFrame(tick); }
      requestAnimationFrame(tick);
      addEventListener("keydown", e => state.keys.push(e.key), true);
      document.onpointerdown = e => state.presses.push([e.target.id, e.isTrusted]);
      hit.onclick = () => state.clicks++;
      for (const [id, request] of Object.entries({
        lock: () => document.body.requestPointerLock(),
        expand: () => document.body.requestFullscreen(),
        copy: () => navigator.clipboard.writeText("Notebook"),
      })) {
        document.getElementById(id).onclick = async () => {
          state[id] = "pending";
          try {
            await request();
            state[id] = "granted";
          } catch (error) {
            state[id] = error.name;
          }
        };
      }
      document.querySelector("form").onsubmit = e => {
        e.preventDefault();
        state.submitted = nameField.value;
      };
      const alertBtn = document.getElementById("alertBtn");
      if (alertBtn) {
        alertBtn.onclick = () => {
          alert("Notebook alert");
          state.alerted++;
        };
      }
      const confirmBtn = document.getElementById("confirmBtn");
      if (confirmBtn) {
        confirmBtn.onclick = () => {
          state.confirms.push(confirm("Proceed?"));
        };
      }
      const uploadField = document.getElementById("uploadField");
      if (uploadField) {
        uploadField.onchange = async () => {
          const files = [];
          for (const file of uploadField.files) {
            files.push({ name: file.name, text: await file.text() });
          }
          state.uploads = files;
          document.getElementById("uploadStatus").textContent = files
            .map(file => file.name + ": " + file.text)
            .join("; ");
        };
      }
      const armUnload = document.getElementById("armUnload");
      if (armUnload) {
        armUnload.onclick = () => {
          addEventListener("beforeunload", event => {
            event.preventDefault();
            event.returnValue = "";
          });
          state.unloadArmed = true;
        };
      }
      agentPopup.onclick = () => window.open("/agent", "_blank");
      popup.onclick = () => window.open("/person", "_blank");
    </script>`);
});

// Collect independent failures so later interactions can still be checked.
const failures = [];
let stepNumber = 0;
async function step(description, check) {
  const name = `${++stepNumber}. ${description}`;
  const before = failures.length;
  try {
    await check();
    if (failures.length === before) console.log("PASS", name);
    else console.error("FAIL", name, failures.slice(before));
  } catch (error) {
    throw new Error(`FAIL ${name}: ${error.message}`, { cause: error });
  }
}

async function until(description, check) {
  const end = Date.now() + timeout;
  do {
    if (await check()) return;
    await sleep(50);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${description}`);
}

// Only the CLI reads the config. Ignore the instance-wide config.json and the
// temporary files the backend atomically renames when a setting changes.
async function chatBrowser() {
  const paths = [];
  for (const dir of await readdir(tmp)) {
    if (!dir.startsWith("deus-agent-browser-cfg-")) continue;
    for (const name of await readdir(path.join(tmp, dir))) {
      if (/^deus-[a-f0-9]+-[a-f0-9]+\.json$/.test(name)) paths.push(path.join(tmp, dir, name));
    }
  }
  assert.equal(paths.length, 1, "Expected one chat config after turn admission");
  const [config] = paths;
  assert.equal((await stat(config)).mode & 0o777, 0o600, "Chat config must be private");
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    TMPDIR: tmp,
    AGENT_BROWSER_SESSION: path.basename(config, ".json"),
    AGENT_BROWSER_CONFIG: config,
    AGENT_BROWSER_NO_VERSION_CHECK: "1",
    AGENT_BROWSER_IDLE_TIMEOUT_MS: "30000",
    // The backend strips AGENT_BROWSER_SOCKET_DIR. Both callers need the same
    // short runtime path to reach this daemon on macOS.
    XDG_RUNTIME_DIR: "./tmp",
  };

  async function command(...args) {
    try {
      const result = await run(binary, args, {
        cwd: directory,
        env,
        timeout,
        killSignal: "SIGKILL",
      });
      return result.stdout.trim();
    } catch (error) {
      // Never print a signed endpoint from a CLI connection error.
      const detail = (error.stderr || error.message).replace(/wss?:\/\/\S+/g, "[browser link]");
      throw new Error(`agent-browser ${args[0]} failed: ${detail}`);
    }
  }
  return command;
}

let desktop;
let backend;
let cli;
let daemonOpen = false;
let guard;
let pid;

async function startDesktop() {
  guard = watchForeground();
  desktop = await launchInBackground({
    cwd: backendCwd,
    args: [
      "--require",
      hidden,
      root,
      `--user-data-dir=${data}`,
      workspaceLink({ workspaceId, sessionId }),
    ],
    timeout: 45_000,
    env: {
      PATH: process.env.PATH,
      HOME: directory,
      SHELL: "/bin/sh",
      TMPDIR: tmp,
      XDG_RUNTIME_DIR: path.relative(backendCwd, tmp),
      DISPLAY: process.env.DISPLAY,
      XAUTHORITY: process.env.XAUTHORITY,
      DEUS_USER_DATA_DIR: data,
      DATABASE_PATH: database,
      DEUS_VAULT_NO_KEYCHAIN: "1",
      GIT_CEILING_DIRECTORIES: directory,
      GH_CONFIG_DIR: path.join(directory, "gh"),
      DEUS_CLOUD_URL: "http://127.0.0.1:9",
      AGNT_BASE_URL: "http://127.0.0.1:9",
      CLAUDE_CLI_PATH: claude,
    },
  });
  pid = desktop.process().pid;
  desktop.process().stderr.on("data", (chunk) => {
    for (const line of String(chunk).split("\n")) {
      if (/^(uncaughtException|unhandledRejection)/.test(line)) {
        console.error(line.replace(/wss?:\/\/\S+/g, "[browser link]"));
      }
    }
  });
  const page = await desktop.firstWindow({ timeout: 45_000 });
  page.setDefaultTimeout(timeout);
  const native = await desktop.evaluate(({ app, BrowserWindow }) => ({
    data: app.getPath("userData"),
    visible: BrowserWindow.getAllWindows().some((win) => win.isVisible() || win.isFocusable()),
  }));
  assert.deepEqual(native, { data, visible: false });
  return page;
}

async function closeDesktop() {
  backend?.close();
  backend = undefined;
  try {
    await desktop?.close();
  } finally {
    desktop = undefined;
    await guard?.assertNeverFrontmost(pid);
  }
}

async function journey() {
  await seed();
  await new Promise((resolve, reject) => {
    site.once("error", reject);
    site.listen(0, "127.0.0.1", resolve);
  });
  const url = `http://127.0.0.1:${site.address().port}`;
  const page = await startDesktop();
  // Electron closes these before Playwright's automatic dismissal arrives.
  // Subscribe so Playwright does not race the native handler with a second reply.
  const notices = [];
  page.context().on("dialog", (notice) => notices.push(notice));
  const picture = async (name) => {
    try {
      await page.screenshot({ path: path.join(pictures, name + ".png"), timeout: 5000 });
    } catch (error) {
      console.warn(`Skipped ${name} screenshot: ${error.message}`);
    }
  };
  // Keep native sheets and Save panels off the screen. Count and optionally hold
  // message boxes here, and cancel any download the app left for the person after
  // the app's own will-download listener has decided.
  await desktop.evaluate(({ dialog, session }) => {
    const dialogState = { calls: [], holdNext: false, pending: null };
    globalThis.__deusDialogTest = dialogState;
    dialog.showMessageBox = (...args) => {
      const options =
        args.length >= 2 && args[1] && typeof args[1] === "object" ? args[1] : args[0];
      dialogState.calls.push({
        method: "showMessageBox",
        message: options?.message ?? "",
        buttons: options?.buttons ?? [],
      });
      const okIndex = Array.isArray(options?.buttons)
        ? options.buttons.findIndex((label) => /^ok$/i.test(String(label)))
        : -1;
      const acceptResponse = okIndex >= 0 ? okIndex : (options?.defaultId ?? 0);
      const cancelResponse = options?.cancelId ?? 1;
      if (!dialogState.holdNext) {
        return Promise.resolve({ response: cancelResponse, checkboxChecked: false });
      }
      dialogState.holdNext = false;
      return new Promise((resolve) => {
        let settled = false;
        const finish = (response) => {
          if (settled) return;
          settled = true;
          if (dialogState.pending?.finish === finish) dialogState.pending = null;
          resolve({ response, checkboxChecked: false });
        };
        dialogState.pending = { finish, acceptResponse, cancelResponse };
        options?.signal?.addEventListener("abort", () => finish(cancelResponse), { once: true });
      });
    };
    dialog.showMessageBoxSync = () => {
      dialogState.calls.push({ method: "showMessageBoxSync", message: "", buttons: [] });
      return 1;
    };

    const downloads = [];
    globalThis.__deusDownloadTest = downloads;
    session.fromPartition("persist:browser").on("will-download", (event, item, webContents) => {
      const preventedByApp = event.defaultPrevented;
      const savePathByApp = item.getSavePath();
      const stateBeforeGuard = item.getState();
      let guardedByTest = false;
      if (!preventedByApp && !savePathByApp && stateBeforeGuard !== "cancelled") {
        guardedByTest = true;
        event.preventDefault();
        item.cancel();
      }
      downloads.push({
        url: item.getURL(),
        filename: item.getFilename(),
        webContentsId: webContents?.id ?? null,
        preventedByApp,
        savePathByApp,
        stateBeforeGuard,
        guardedByTest,
      });
    });
  });
  const messageBoxes = () => desktop.evaluate(() => globalThis.__deusDialogTest.calls);
  const downloadEvents = () => desktop.evaluate(() => globalThis.__deusDownloadTest);
  const downloadsDir = path.join(directory, "project", ".deus", "local", ".context", "downloads");
  const downloadPath = (stdout) => {
    const match = stdout.match(/Download saved to (.+)$/m);
    assert(match, `Expected saved download path, got: ${stdout}`);
    return match[1].trim();
  };
  const strip = page.getByRole("tablist", { name: "Workspace tabs" });
  const tab = (title, selected) =>
    strip.getByRole("tab", {
      name: `${title}, Claude Code's tab`,
      exact: true,
      selected,
    });
  const owned = strip.getByRole("tab", { name: /, Claude Code's tab$/ });
  const selectedTab = () => strip.getByRole("tab", { selected: true }).getAttribute("aria-label");
  const field = page.locator('[data-slot="main-content"] textarea:visible').first();
  const pointer = page.locator("[data-agent-pointer]");
  const pages = page.locator("[data-browser-tab-id]");
  const count = (n) =>
    until(
      `${n} agent tabs and guests`,
      async () => (await owned.count()) === n && (await pages.count()) === n
    );
  await field.waitFor();
  const linkEvents = await page.evaluateHandle(() => {
    const events = [];
    for (const name of ["open-tab", "link-closed", "tab-used"]) {
      window.electronAPI.on("agent-browser:" + name, ({ sessionId, workspaceId }) => {
        events.push({ name, sessionId, workspaceId });
      });
    }
    return events;
  });

  await step("Local turn creates a private browser config without a model", async () => {
    const port = await page.evaluate(() => window.electronAPI.getBackendPort());
    backend = await connectBackend(`http://127.0.0.1:${port}`, { timeoutMs: timeout });
    await backend.write("sendMessage", {
      sessionId,
      content: "Check the local notebook.",
      agentHarness: "claude-code",
      model: "sonnet",
    });
    cli = await chatBrowser();
    await page.getByRole("button", { name: "Stop execution" }).waitFor();
  });

  const previous = await selectedTab();
  assert.equal(previous, "New tab", "Expected the launcher in front");
  const draft = "Unsent draft";
  await field.fill(draft);
  const focus = await field.evaluateHandle((input) => {
    const observations = { keys: [], lost: null, done: false };
    input.addEventListener("keydown", (event) => observations.keys.push(event.key));
    function observe() {
      if (observations.done) return;
      if (document.activeElement !== input) observations.lost ??= document.activeElement?.tagName;
      requestAnimationFrame(observe);
    }
    observe();
    return observations;
  });
  async function checkField(command) {
    assert.equal(await selectedTab(), previous, "The agent switched the front pane");
    assert.equal(await field.inputValue(), draft, "The draft changed");
    const { keys, lost } = await focus.jsonValue();
    assert.deepEqual(keys, [], "The composer received an agent key");
    const active = await field.evaluate((input) =>
      document.activeElement === input ? null : document.activeElement?.tagName
    );
    if ((lost || active) && !failures.length) {
      const problem = `Composer lost focus to ${lost || active} at ${command}`;
      if (command === "open") assert.fail(problem);
      failures.push(problem);
    }
  }
  async function parked(...args) {
    const answer = await cli(...args);
    await checkField(args[0]);
    return answer;
  }

  async function checkParkedAccess(container) {
    const access = await container.locator("webview").evaluate((view) => ({
      tabIndex: view.getAttribute("tabindex"),
      hidden: !!view.closest('[aria-hidden="true"]'),
    }));
    assert.deepEqual(access, { tabIndex: "-1", hidden: true }, "Parked page is still accessible");
  }

  await step(
    "First open adds a marked tab behind the current pane and keeps the draft focused",
    async () => {
      daemonOpen = true;
      await parked("open", url + "/");
      await count(1);
      const notebook = tab("Notebook", false);
      await notebook.locator('[data-slot="browser-tab-unseen"]').waitFor();
      await notebook.locator('svg[viewBox="29 29 42 42"]').waitFor();
      const style = await pages.evaluate((el) => {
        const css = getComputedStyle(el);
        return [css.maskImage, css.pointerEvents, el.clientWidth, el.clientHeight];
      });
      assert.match(style[0], /linear-gradient/);
      assert.equal(style[1], "none");
      assert(style[2] > 0 && style[3] > 0);
      await checkParkedAccess(pages);
      await checkField("open");
    }
  );

  const original = await pages.getAttribute("data-browser-tab-id");
  const notebook = page.locator(`[data-browser-tab-id="${original}"]`);
  const notebookId = await notebook.locator("webview").evaluate((view) => view.getWebContentsId());
  const debuggerAttached = () =>
    desktop.evaluate(
      ({ webContents }, id) => webContents.fromId(id)?.debugger.isAttached(),
      notebookId
    );
  // Playwright emulates focus on every page, even a parked guest. Undo that
  // for Notebook so Electron delivers the guest's real focus event on click.
  const guest = page
    .context()
    .pages()
    .find((p) => p.url() === url + "/");
  assert(guest, "Notebook did not attach as an Electron guest");
  const cdp = await page.context().newCDPSession(guest);
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
  // Read the fixture directly so that a CLI success alone can never pass the test.
  const read = (container = notebook) =>
    container.locator("webview").evaluate((view) =>
      view.executeJavaScript(`({
        ...state, now:performance.now(), width:innerWidth, height:innerHeight, dpr:devicePixelRatio,
        agent:navigator.userAgent, cookie:document.cookie, value:nameField.value, locked:!!document.pointerLockElement,
        active:document.activeElement.id, fullscreen:!!document.fullscreenElement,
        uploadText:document.getElementById("uploadStatus")?.textContent ?? ""
      })`)
    );
  await step(
    "Parked snapshot, trusted click, fill, Enter, full PNG and at least 30 fps",
    async () => {
      const snapshot = await parked("snapshot", "-i");
      assert.match(snapshot, /textbox "Name"/);
      assert.match(snapshot, /button "Count"/);
      await parked("click", "#hit");
      await parked("fill", "#nameField", "Alice");
      await parked("press", "Enter");
      const png = path.join(directory, "notebook.png");
      const started = performance.now();
      await cli("screenshot", png);
      const captureMs = Math.round(performance.now() - started);
      await checkField("screenshot");
      const image = await readFile(png);
      assert.equal(image.toString("hex", 0, 8), "89504e470d0a1a0a");
      const start = await read();
      assert.equal(start.clicks, 1);
      assert.deepEqual(start.presses[0], ["hit", true]);
      assert.equal(start.submitted, "Alice", "Enter did not submit the filled value");
      assert.deepEqual(
        [start.width, start.height],
        await notebook.evaluate((el) => [el.clientWidth, el.clientHeight])
      );
      assert.deepEqual(
        [image.readUInt32BE(16), image.readUInt32BE(20)],
        [start.width * start.dpr, start.height * start.dpr]
      );
      await sleep(1000);
      const end = await read();
      const fps = (1000 * (end.frames - start.frames)) / (end.now - start.now);
      assert(fps >= 30, `Parked guest ran at ${fps.toFixed(1)} fps`);
      console.log(`Parked guest: ${fps.toFixed(1)} fps, screenshot ${captureMs} ms`);
      await checkField("animation");
    }
  );

  await step(
    "A full screenshot refuses a tall page and shows the bottom of one that fits",
    async () => {
      const png = path.join(directory, "full.png");
      const marker = await guest.evaluateHandle(() => {
        const bar = document.createElement("div");
        bar.style.cssText = "position:absolute;inset:auto 0 -100vh;height:32px;background:lime";
        document.body.append(bar);
        return bar;
      });
      await assert.rejects(cli("screenshot", "--full", png), /larger than one screen/);
      assert(!existsSync(png), "Refused screenshot still wrote a file");
      await marker.evaluate((bar) => (bar.style.bottom = "0"));
      await parked("screenshot", "--full", png);
      await marker.evaluate((bar) => bar.remove());
      assert.equal((await readFile(png)).toString("hex", 0, 8), "89504e470d0a1a0a");
      const [b, g, r] = await desktop.evaluate(({ nativeImage }, file) => {
        const image = nativeImage.createFromPath(file);
        const { width, height } = image.getSize();
        const offset = 4 * (width * (height - 16) + Math.floor(width / 2));
        return [...image.toBitmap().subarray(offset, offset + 3)];
      }, png);
      assert(g > 200 && r < 150 && b < 150, `Missing green marker at the bottom: ${[r, g, b]}`);
    }
  );

  await step("Repainting the parked guest changes no window pixels", async () => {
    // The working chat animates even with CSS animations paused. Give the
    // parked guest a static backdrop by fading only its host siblings out.
    assert.equal(await page.locator("body > [data-browser-tab-id]").count(), 1);
    const freeze = await page.addStyleTag({
      content: "body > :not([data-browser-tab-id]) {opacity:0!important;transition:none!important}",
    });
    try {
      const changed = await desktop.evaluate(async ({ BrowserWindow, webContents }, id) => {
        const guest = webContents.fromId(id);
        const host = BrowserWindow.getAllWindows()[0].webContents;
        const capture = async (color) => {
          await guest.executeJavaScript(`new Promise(resolve=>{
            document.documentElement.style.backgroundColor = "${color}";
            requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)));
          })`);
          const image = await host.capturePage();
          if (image.isEmpty()) throw new Error("Empty window capture");
          return image.toBitmap();
        };
        try {
          const first = await capture("#f00");
          const second = await capture("#0ff");
          let diff = 0;
          for (let i = 0; i < first.length; i += 4)
            if (first.readUInt32LE(i) !== second.readUInt32LE(i)) diff++;
          return diff;
        } finally {
          await guest.executeJavaScript('document.documentElement.style.backgroundColor=""');
        }
      }, notebookId);
      console.log("Window pixels changed:", changed);
      assert.equal(changed, 0);
    } finally {
      await freeze.evaluate((el) => el.remove());
    }
  });

  await step("An alert on a parked agent tab finishes without a native sheet", async () => {
    await parked("click", "#alertBtn");
    assert.match(await parked("dialog", "status"), /No dialog is currently open/);
    const result = await read();
    assert.equal(result.alerted, 1);
    assert.deepEqual(await messageBoxes(), [], "Electron attempted a message box for alert");
  });

  await step(
    "A parked confirm waits for dialog accept and dialog dismiss without a native sheet",
    async () => {
      await parked("click", "#confirmBtn");
      const firstStatus = await parked("dialog", "status");
      assert.match(firstStatus, /confirm/i);
      assert.match(firstStatus, /Proceed\?/);
      assert.deepEqual(await messageBoxes(), [], "Electron attempted a message box before accept");
      await parked("dialog", "accept");
      await until("accepted confirm result", async () => (await read()).confirms.length === 1);
      assert.deepEqual((await read()).confirms, [true]);
      assert.match(await parked("dialog", "status"), /No dialog is currently open/);

      await parked("click", "#confirmBtn");
      const secondStatus = await parked("dialog", "status");
      assert.match(secondStatus, /confirm/i);
      assert.match(secondStatus, /Proceed\?/);
      assert.deepEqual(await messageBoxes(), [], "Electron attempted a message box before dismiss");
      await parked("dialog", "dismiss");
      await until("dismissed confirm result", async () => (await read()).confirms.length === 2);
      assert.deepEqual((await read()).confirms, [true, false]);
      assert.match(await parked("dialog", "status"), /No dialog is currently open/);
      assert.deepEqual(await messageBoxes(), [], "Electron attempted a message box for confirm");
    }
  );

  await step("A parked agent tab writes a PDF without stealing focus", async () => {
    const parkedPdf = path.join(directory, "parked.pdf");
    await parked("pdf", parkedPdf);
    const pdf = await readFile(parkedPdf);
    assert.equal(pdf.subarray(0, 4).toString("ascii"), "%PDF");
    assert(pdf.length > 1024, `Expected parked PDF over 1 KB, got ${pdf.length} bytes`);
    await focus.evaluate((state) => {
      state.done = true;
    });
  });

  async function composerKeys(placement) {
    // Exercise Electron's input path immediately. CDP bypasses before-input-event,
    // so use it separately to check Chromium's routing after focus restoration.
    const host = await page.context().newCDPSession(page);
    const before = await read();
    const letters = "abcdefghijklmnopqrst";
    try {
      for (let i = 0; i < letters.length; i += 2) {
        await cli("click", "#nameField");
        await desktop.evaluate(({ BrowserWindow }, keyCode) => {
          const window = BrowserWindow.getAllWindows()[0];
          for (const type of ["keyDown", "char", "keyUp"])
            window.webContents.sendInputEvent({ type, keyCode });
        }, letters[i]);
        await page.evaluate(
          () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
        );
        const key = letters[i + 1];
        await host.send("Input.dispatchKeyEvent", { type: "keyDown", key, text: key });
        await host.send("Input.dispatchKeyEvent", { type: "keyUp", key });
      }
    } finally {
      await host.detach();
    }
    const after = await read();
    const guestKeys = after.keys.slice(before.keys.length);
    const composer = await field.inputValue();
    const typed = composer.slice(draft.length);
    const astray = [...letters].filter((letter) => !typed.includes(letter)).length;
    console.log(
      `Window keys after ${letters.length / 2} ${placement} clicks: ${astray}/${letters.length} astray, ${guestKeys.length} in Notebook`
    );
    const presses = after.presses.slice(before.presses.length);
    assert.equal(presses.length, letters.length / 2, "An agent click did not arrive");
    assert(presses.every(([id, trusted]) => id === "nameField" && trusted));
    if (after.value !== before.value) failures.push("The agent's field received window text");
    if (guestKeys.length || composer !== draft + letters) {
      failures.push(
        `Expected ${letters} in the composer, got ${JSON.stringify(typed)} there and ${JSON.stringify(guestKeys)} in Notebook`
      );
    }
    assert(
      await field.evaluate((input) => document.activeElement === input),
      "Composer lost focus"
    );
    await field.fill(draft);
  }

  await step("Window keys reach the composer after repeated clicks in the parked page", () =>
    composerKeys("parked")
  );

  await step(
    "Address bar draft keeps every character across agent clicks in a parked tab",
    async () => {
      const launcher = page.getByPlaceholder("Search files or enter a URL");
      await launcher.fill(url + "/own");
      await launcher.press("Enter");
      const ownTab = strip.getByRole("tab", { name: "Personal tab", exact: true });
      await strip.getByRole("tab", { name: "Personal tab", exact: true, selected: true }).waitFor();
      const addressBar = page.getByPlaceholder("Enter URL");
      await addressBar.waitFor();
      const before = await read();
      const chunks = ["http://", "example", ".test/", "draft"];
      const expected = chunks.join("");
      const host = await page.context().newCDPSession(page);
      const typeChunk = async (chunk) => {
        for (const key of chunk) {
          await host.send("Input.dispatchKeyEvent", { type: "keyDown", key, text: key });
          await host.send("Input.dispatchKeyEvent", { type: "keyUp", key });
        }
      };
      try {
        await addressBar.click();
        await typeChunk(chunks[0]);
        for (const chunk of chunks.slice(1)) {
          await cli("click", "#nameField");
          await page.evaluate(
            () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
          );
          await typeChunk(chunk);
        }
        const state = await addressBar.evaluate((input) => ({
          value: input.value,
          active: document.activeElement === input,
          selectionStart: input.selectionStart,
          selectionEnd: input.selectionEnd,
        }));
        const after = await read();
        const guestKeys = after.keys.slice(before.keys.length);
        console.log("Address bar after parked clicks:", JSON.stringify(state));
        assert.equal(
          state.value,
          expected,
          `Address bar draft was replaced across parked clicks (got ${JSON.stringify(state.value)})`
        );
        assert.equal(state.active, true, "Address bar lost focus");
        assert.deepEqual(
          [state.selectionStart, state.selectionEnd],
          [expected.length, expected.length],
          "Address bar caret moved or selected the draft"
        );
        assert.deepEqual(guestKeys, [], "Parked guest received address bar keys");
        assert.equal(after.value, before.value, "Parked guest input changed");
      } finally {
        await host.detach();
        await page.getByRole("button", { name: "New tab", exact: true }).click();
        await ownTab.hover();
        await page.getByRole("button", { name: "Close Personal tab", exact: true }).click();
        await ownTab.waitFor({ state: "detached" });
        await tab("Notebook", false).waitFor();
        await field.click();
        await field.fill(draft);
      }
    }
  );

  await step("The guest guard blocks a key sent outside the agent link", async () => {
    const before = await read();
    const blocked = await desktop.evaluate(({ webContents }, id) => {
      const view = webContents.fromId(id);
      let prevented = false;
      view.once("before-input-event", (event) => {
        prevented = event.defaultPrevented;
      });
      for (const type of ["keyDown", "char", "keyUp"]) view.sendInputEvent({ type, keyCode: "z" });
      return prevented;
    }, notebookId);
    assert(blocked, "The agent-driven guest accepted a non-link key");
    const after = await read();
    assert.deepEqual(after.keys, before.keys);
    assert.equal(after.value, before.value);
  });

  await step("Notebook and its worker report Electron's own user agent", async () => {
    await until("Notebook's worker to start", async () => (await read()).workerAgent);
    const { agent, workerAgent } = await read();
    assert.match(agent, /Electron\//);
    assert.equal(workerAgent, agent, "The worker reported a different user agent");
  });

  // The pane is the area below the toolbar, with six pixels reserved on
  // each side for resizing the split. Compare with the real box in the host.
  async function fitted(container) {
    await until("the unscaled page filling the pane", () =>
      container.evaluate((el) => {
        const pane = document
          .querySelector('[aria-label="Go back"]')
          .parentElement.nextElementSibling.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        const css = getComputedStyle(el);
        return (
          css.maskImage === "none" &&
          css.pointerEvents === "auto" &&
          css.transform === "none" &&
          box.width === el.clientWidth &&
          box.height === el.clientHeight &&
          box.width === Math.round(pane.width) - 12 &&
          box.height === Math.round(pane.height) &&
          box.left === Math.round(pane.left) + 6 &&
          box.top === Math.round(pane.top)
        );
      })
    );
  }
  async function point(x, y) {
    await fitted(notebook);
    const box = await notebook.boundingBox();
    await page.mouse.click(box.x + x, box.y + y);
  }

  await step(
    "BrowserShow selects the existing Notebook tab without a reload or resize",
    async () => {
      assert.equal(await pointer.count(), 0, "A parked tab left a pointer in the window");
      const before = await read();
      const tabs = await strip.getByRole("tab").count();
      await tab("Notebook", false).waitFor();
      await showPage(url + "/");
      await tab("Notebook", true).waitFor();
      await fitted(notebook);
      await count(1);
      assert.equal(await strip.getByRole("tab").count(), tabs, "BrowserShow added a duplicate");
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
      );
      const front = await read();
      const box = await notebook.boundingBox();
      assert.deepEqual([front.width, front.height], [box.width, box.height]);
      assert.deepEqual(
        [front.width, front.height, front.resizes],
        [before.width, before.height, before.resizes]
      );
      console.log(
        `Parked and front: ${front.width}×${front.height}, ${front.resizes - before.resizes} resizes`
      );
      assert.equal((await read()).loadId, before.loadId, "BrowserShow reloaded Notebook");
      assert.equal(
        await notebook.locator("webview").evaluate((v) => v.getWebContentsId()),
        notebookId
      );
    }
  );

  await step("The agent's pointer and press mark land on the unscaled Count button", async () => {
    assert.equal(await pointer.count(), 0, "The window replayed a parked pointer");
    const before = await read();
    await cli("click", "#hit");
    assert.equal((await read()).clicks, before.clicks + 1);
    // The pointer glides to its destination. Its tip is the top left of its
    // box, whereas the press mark is centred on the same point.
    await until("the pointer and press mark at the unscaled click", () =>
      notebook.evaluate((container) => {
        const tip = document.querySelector("[data-agent-pointer]");
        const mark = document.querySelector("[data-agent-press]");
        if (!tip || !mark || !tip.checkVisibility({ opacityProperty: true })) return false;
        const rect = container.getBoundingClientRect();
        const x = rect.left + 84;
        const y = rect.top + 294;
        const p = tip.getBoundingClientRect();
        const m = mark.getBoundingClientRect();
        return (
          Math.abs(p.left - x) <= 1 &&
          Math.abs(p.top - y) <= 1 &&
          Math.abs(m.left + m.width / 2 - x) <= 1 &&
          Math.abs(m.top + m.height / 2 - y) <= 1
        );
      })
    );
    await picture("watching");
  });

  await step("Agent clicks cannot lock the pointer, enter fullscreen or copy", async () => {
    assert(
      await notebook.locator("webview").evaluate((view) =>
        view.executeJavaScript(`typeof document.body.requestPointerLock === "function" &&
          typeof document.body.requestFullscreen === "function" &&
          typeof navigator.clipboard?.writeText === "function"`)
      ),
      "A permission API is missing in the fixture"
    );
    const before = (await read()).presses.length;
    for (const id of ["lock", "expand", "copy"]) {
      await cli("click", "#" + id);
      await until(`the ${id} permission decision`, async () => {
        const status = (await read())[id];
        // Electron can leave requestFullscreen() pending after denying it.
        if (id === "expand" && status === "pending")
          return desktop.evaluate(({ app }) => app.fullscreenDenied);
        return status && status !== "pending";
      });
    }
    const { lock, expand, copy, presses, locked, fullscreen } = await read();
    const native = await desktop.evaluate(({ app, BrowserWindow }) => ({
      grants: app.unexpectedGrants,
      fullscreen: BrowserWindow.getAllWindows().some(
        (win) => win.isFullScreen() || win.isSimpleFullScreen?.()
      ),
    }));
    assert.deepEqual(presses.slice(before), [
      ["lock", true],
      ["expand", true],
      ["copy", true],
    ]);
    assert.deepEqual(
      native,
      { grants: [], fullscreen: false },
      "Electron granted a web permission"
    );
    assert.equal(locked, false);
    assert.equal(fullscreen, false);
    assert.notEqual(lock, "granted");
    assert.notEqual(expand, "granted");
    assert.equal(copy, "NotAllowedError", "Clipboard write was not refused");
  });

  // Use the guest's own Electron mouse events for a person's press. Unlike
  // a DOM click this goes through before-mouse-event and the page sees isTrusted.
  async function pressName(container) {
    await fitted(container);
    const view = container.locator("webview");
    const position = await view.evaluate(async (v) => {
      const [x, y] = await v.executeJavaScript(`(() => {
        const rect = nameField.getBoundingClientRect();
        return [Math.round(rect.right-24), Math.round(rect.top+rect.height/2)];
      })()`);
      return { id: v.getWebContentsId(), x, y };
    });
    const presses = (await read(container)).presses.length;
    await desktop.evaluate(({ webContents }, { id, x, y }) => {
      const guest = webContents.fromId(id);
      for (const type of ["mouseDown", "mouseUp"])
        guest.sendInputEvent({ type, x, y, button: "left", clickCount: 1 });
    }, position);
    await until(
      "the person's press in the Name field",
      async () => (await read(container)).presses.length > presses
    );
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
    );
    assert(await view.evaluate((v) => document.activeElement === v), "Focus left the guest");
    const after = await read(container);
    assert.equal(after.active, "nameField", "Focus left the guest's Name field");
    assert.deepEqual(after.presses.at(-1), ["nameField", true]);
  }

  await step("A person's press focuses the guest and their keys arrive there", async () => {
    const before = await read();
    await pressName(notebook);
    // One key through the guest guard, two through the window's focused frame.
    await desktop.evaluate(({ webContents }, id) => {
      for (const type of ["keyDown", "char", "keyUp"])
        webContents.fromId(id).sendInputEvent({ type, keyCode: "x" });
    }, notebookId);
    await page.keyboard.type("yz");
    const after = await read();
    assert.deepEqual(after.keys.slice(before.keys.length), ["x", "y", "z"]);
    assert.equal(after.value, before.value + "xyz");
    assert.equal(after.active, "nameField");
    assert.equal(await field.inputValue(), draft);
    await picture("person");
  });

  await step("After the person acts, only the next agent input is refused", async () => {
    const before = await read();
    await cli("mouse", "up", "left");
    await assert.rejects(
      cli("click", "#hit"),
      /The person just used this tab, so nothing was sent\. Take a fresh snapshot, then try again\./
    );
    assert.deepEqual((await read()).presses, before.presses, "A refused press reached Notebook");
    assert.match(await cli("snapshot", "-i"), /button "Count"/);
    await cli("click", "#hit");
    assert.equal((await read()).clicks, before.clicks + 1, "The second agent click failed");
  });

  await step(
    "Back in the composer, keys stay there through agent clicks in the visible page",
    async () => {
      await field.click();
      await field.fill(draft);
      await composerKeys("visible");
    }
  );

  await step("A visible agent tab writes a PDF", async () => {
    const visiblePdf = path.join(directory, "visible.pdf");
    await cli("pdf", visiblePdf);
    const pdf = await readFile(visiblePdf);
    assert.equal(pdf.subarray(0, 4).toString("ascii"), "%PDF");
    assert(pdf.length > 1024, `Expected visible PDF over 1 KB, got ${pdf.length} bytes`);
  });

  await step("Upload populates a file input without opening a native picker", async () => {
    const uploadFile = path.join(directory, "upload-note.txt");
    const uploadBody = "Uploaded by agent-browser";
    await writeFile(uploadFile, uploadBody);
    await cli("upload", "#uploadField", uploadFile);
    await until(
      "the page to read the uploaded file",
      async () => (await read()).uploads.length === 1
    );
    const result = await read();
    assert.deepEqual(result.uploads, [{ name: "upload-note.txt", text: uploadBody }]);
    assert(result.uploadText.includes("upload-note.txt"), "Page did not show uploaded file name");
    assert(result.uploadText.includes(uploadBody), "Page did not show uploaded file text");
  });

  await step(
    "Agent downloads save to the workspace downloads folder without overwriting or escaping",
    async () => {
      await cli("click", "#downloadReport");
      const firstPath = downloadPath(await cli("wait", "--download"));
      assert.equal(firstPath, path.join(downloadsDir, "report.csv"));
      assert.deepEqual(await readFile(firstPath), reportBytes);

      await cli("click", "#downloadReport");
      const secondPath = downloadPath(await cli("wait", "--download"));
      assert.equal(secondPath, path.join(downloadsDir, "report (1).csv"));
      assert.deepEqual(await readFile(secondPath), reportBytes);
      assert.deepEqual(await readFile(firstPath), reportBytes);

      await cli("click", "#downloadEvil");
      const evilPath = downloadPath(await cli("wait", "--download"));
      assert.equal(path.dirname(evilPath), downloadsDir, "Traversal download escaped folder");
      assert.match(path.basename(evilPath), /evil\.txt$/);
      assert(!existsSync(path.resolve(downloadsDir, "../../evil.txt")));
      assert.deepEqual(await readFile(evilPath), evilBytes);
    }
  );

  await step(
    "Pressing into the page hands a waiting confirm to the person and refuses the agent",
    async () => {
      await fitted(notebook);
      const target = await notebook.locator("webview").evaluate(async (v) => {
        const [x, y] = await v.executeJavaScript(`(() => {
          const rect = nameField.getBoundingClientRect();
          return [Math.round(rect.right - 24), Math.round(rect.top + rect.height / 2)];
        })()`);
        return { id: v.getWebContentsId(), x, y };
      });
      const beforeConfirms = (await read()).confirms.length;
      const beforeBoxes = (await messageBoxes()).length;
      await desktop.evaluate(() => {
        globalThis.__deusDialogTest.holdNext = true;
      });
      try {
        await cli("click", "#confirmBtn");
        assert.match(await cli("dialog", "status"), /confirm/i);
        assert.equal(
          (await messageBoxes()).length,
          beforeBoxes,
          "Message box opened before person pressed"
        );
        await desktop.evaluate(({ webContents }, { id, x, y }) => {
          const guest = webContents.fromId(id);
          for (const type of ["mouseDown", "mouseUp"])
            guest.sendInputEvent({ type, x, y, button: "left", clickCount: 1 });
        }, target);
        await until("the waiting confirm to open a message box for the person", () =>
          desktop.evaluate(
            (_, expected) =>
              globalThis.__deusDialogTest.calls.length === expected &&
              !!globalThis.__deusDialogTest.pending,
            beforeBoxes + 1
          )
        );
        const boxes = await messageBoxes();
        assert.equal(boxes.length, beforeBoxes + 1);
        assert.equal(boxes.at(-1).method, "showMessageBox");
        assert.equal(boxes.at(-1).message, "Proceed?");
        await assert.rejects(
          cli("dialog", "accept"),
          /The person is in this tab, so the dialog is theirs to answer\./
        );
        await desktop.evaluate(() => {
          const pending = globalThis.__deusDialogTest.pending;
          pending?.finish(pending.acceptResponse);
        });
      } finally {
        await desktop.evaluate(() => {
          globalThis.__deusDialogTest.holdNext = false;
          const pending = globalThis.__deusDialogTest.pending;
          pending?.finish(pending.cancelResponse);
        });
      }
      await until(
        "the confirm result after the person answered",
        async () => (await read()).confirms.length === beforeConfirms + 1
      );
      assert.equal((await read()).confirms.at(-1), true);
      assert.equal((await messageBoxes()).length, beforeBoxes + 1);
    }
  );

  await step(
    "A download started while the person is in the page is not saved for the agent",
    async () => {
      await fitted(notebook);
      const beforeFiles = (await readdir(downloadsDir)).sort();
      const beforeEvents = (await downloadEvents()).length;
      const target = await notebook.locator("webview").evaluate(async (v) => {
        const [x, y] = await v.executeJavaScript(`(() => {
          const rect = document.getElementById("downloadPerson").getBoundingClientRect();
          return [Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2)];
        })()`);
        return { id: v.getWebContentsId(), x, y };
      });
      await desktop.evaluate(({ webContents }, { id, x, y }) => {
        const guest = webContents.fromId(id);
        for (const type of ["mouseDown", "mouseUp"])
          guest.sendInputEvent({ type, x, y, button: "left", clickCount: 1 });
      }, target);
      await until(
        "the person's download event in main",
        async () => (await downloadEvents()).length > beforeEvents
      );
      const record = (await downloadEvents()).at(-1);
      assert.equal(record.filename, "person.csv");
      assert.equal(record.preventedByApp, false, "App cancelled the person's download");
      assert.equal(record.savePathByApp, "", "App saved the person's download for the agent");
      assert.equal(record.guardedByTest, true, "Test guard did not stop the native save panel");
      assert.deepEqual(
        (await readdir(downloadsDir)).sort(),
        beforeFiles,
        "Person's download wrote into the agent's downloads folder"
      );
      // Leave the page and return focus to the composer before inspection.
      await field.click();
      await field.fill(draft);
    }
  );

  const refusedInput =
    /The person's inspector is on in this tab, so nothing was sent\. Wait for them to turn it off, then take a fresh snapshot\./;
  const buttonNamed = (name) => page.getByRole("button", { name, exact: true });
  await step("Inspecting holds agent input until the inspector exits", async () => {
    const before = await read();
    await buttonNamed("Inspect an element").click();
    await buttonNamed("Exit inspect mode").waitFor();
    await assert.rejects(cli("click", "#hit"), refusedInput);
    await assert.rejects(cli("click", "#hit"), refusedInput);
    assert.deepEqual((await read()).presses, before.presses, "Inspector received an agent press");
    await buttonNamed("Exit inspect mode").click();
    await buttonNamed("Inspect an element").waitFor();
    await cli("click", "#hit");
    assert.equal((await read()).clicks, before.clicks + 1);
  });

  await step(
    "After agent-browser back, both toolbar buttons follow the guest history",
    async () => {
      const back = buttonNamed("Go back");
      const forward = buttonNamed("Go forward");
      const view = notebook.locator("webview");
      async function historyMatches(address, hasNext) {
        await until("guest and toolbar history at " + address, async () => {
          const [current, canBack, canForward] = await view.evaluate((v) => [
            v.getURL(),
            v.canGoBack(),
            v.canGoForward(),
          ]);
          return (
            current === address &&
            canForward === hasNext &&
            (await back.isEnabled()) === canBack &&
            (await forward.isEnabled()) === canForward
          );
        });
        assert.equal(await cli("get", "url"), address);
      }
      await cli("eval", "history.pushState(null,'','#next')");
      await historyMatches(url + "/#next", false);
      assert(await back.isEnabled(), "No Back after adding a history entry");
      await cli("back");
      await historyMatches(url + "/", true);
    }
  );

  const disconnects = () =>
    linkEvents.evaluate((events) => events.filter((e) => e.name === "link-closed").length);
  const local = `http://localhost:${site.address().port}/cookies`;
  const other = page.locator(`[data-browser-tab-id]:not([data-browser-tab-id="${original}"])`);
  await step("An agent tab navigates away from a page with a beforeunload handler", async () => {
    const beforeBoxes = (await messageBoxes()).length;
    await cli("tab", "new", url + "/unload");
    await count(2);
    const unloadView = other.locator("webview");
    await until("Unload guard to finish loading", () => unloadView.evaluate((v) => !v.isLoading()));
    const unloadId = await unloadView.evaluate((v) => v.getWebContentsId());
    await desktop.evaluate(({ webContents }, id) => {
      const state = { count: 0, prevented: [] };
      globalThis.__deusUnloadTest = state;
      webContents.fromId(id).on("will-prevent-unload", (event) => {
        state.count++;
        state.prevented.push(event.defaultPrevented);
      });
    }, unloadId);
    await cli("click", "#armUnload");
    await until("beforeunload handler to be armed", async () => (await read(other)).unloadArmed);
    await cli("open", url + "/after-unload");
    assert.equal(await cli("get", "url"), url + "/after-unload");
    await until("After unload title", async () => (await cli("get", "title")) === "After unload");
    const unload = await desktop.evaluate(() => globalThis.__deusUnloadTest);
    assert.deepEqual(unload, { count: 1, prevented: [true] });
    assert.equal((await messageBoxes()).length, beforeBoxes);
    await cli("tab", "close");
    await count(1);
    await tab("Notebook", true).waitFor();
  });
  await step(
    "CLI reload replaces only its guest document and keeps the link and Notebook alive",
    async () => {
      // Playwright pauses new cross-site frames for its debugger. If the link starts
      // watching frames during that pause, Chromium can detach Playwright before it
      // resumes the frame. Let the CLI finish attaching before this first response.
      const attached = Promise.withResolvers();
      await page
        .context()
        .route(url + "/frame", (route) => attached.promise.then(() => route.continue()), {
          times: 1,
        });
      await cli("tab", "new", local).finally(attached.resolve);
      await count(2);
      assert.equal(await cli("get", "url"), local);
      const hostDocument = await page.evaluateHandle(() => document);
      const before = await disconnects();
      const originalLoad = (await read()).loadId;
      const view = other.locator("webview");
      try {
        await until("Extra's initial load", () => view.evaluate((v) => !v.isLoading()));
      } catch (error) {
        console.log("Requests", frameVisits);
        console.log(
          "Desktop guests",
          await desktop.evaluate(({ webContents }) =>
            webContents
              .getAllWebContents()
              .filter((w) => w.getType() === "webview")
              .map((w) => ({
                id: w.id,
                title: w.getTitle(),
                url: w.getURL(),
                loading: w.isLoading(),
                mainFrame: w.isLoadingMainFrame(),
                crashed: w.isCrashed(),
                frames: w.mainFrame.framesInSubtree.map((f) => f.url),
              }))
          )
        );
        throw error;
      }
      const previousLoad = (await read(other)).loadId;
      const otherId = await other.getAttribute("data-browser-tab-id");
      await tab("Extra", false).waitFor();
      // The CLI can return as soon as Electron starts the reload. Avoid
      // executing fixture code in a document that is being torn down.
      const reload = await view.evaluateHandle((v) => {
        const state = { loaded: false };
        v.addEventListener(
          "did-finish-load",
          () => {
            state.loaded = true;
          },
          { once: true }
        );
        return state;
      });
      await cli("reload");
      await until("Extra to finish reloading", () => reload.evaluate((s) => s.loaded));
      await reload.dispose();
      const { loadId } = await read(other);
      assert(loadId && loadId !== previousLoad, "Extra did not get a fresh document");
      assert(await hostDocument.evaluate((previous) => previous === document), "Deus reloaded");
      await hostDocument.dispose();
      await count(2);
      assert.equal(await other.getAttribute("data-browser-tab-id"), otherId);
      assert.equal((await read()).loadId, originalLoad, "Notebook reloaded too");
      await tab("Notebook", true).waitFor();
      assert.equal(await cli("get", "url"), local, "CLI lost its active tab");
      assert.equal(await disconnects(), before, "Reload disconnected the CLI");
      const label = strip.locator(`[id="workspace-tab-${otherId}"]`);
      await until(
        "the reloaded guest's title in the strip",
        async () => (await label.getAttribute("aria-label")) === "Extra, Claude Code's tab"
      );
    }
  );

  await step(
    "CLI fills and presses inside a cross-site frame (parked and visible) without stealing composer keys",
    async () => {
      await until("the embedded 127.0.0.1 frame", async () => (await read(other)).frame === url);
      const otherWcId = await other.locator("webview").evaluate((v) => v.getWebContentsId());
      const readFrame = () =>
        desktop.evaluate(
          async ({ webContents }, { id, frameUrl }) => {
            const guest = webContents.fromId(id);
            const child = guest?.mainFrame.framesInSubtree.find((f) => f.url === frameUrl);
            if (!child) return null;
            return child.executeJavaScript(
              "({ value: frameInput.value, submitted: frameState.submitted, keys: frameState.keys })"
            );
          },
          { id: otherWcId, frameUrl: url + "/frame" }
        );

      async function typeInForeignFrame(placement, text, extraKey, pageSessionKey) {
        await field.click();
        await field.fill(draft);
        const letters = "abcdefgh";
        const host = await page.context().newCDPSession(page);
        const actions = [
          ["click", "#frameInput"],
          ["fill", "#frameInput", text],
          ["press", extraKey],
          ["press", "Enter"],
        ];
        try {
          await cli("frame", "#foreignFrame");
          for (let i = 0; i < actions.length; i++) {
            await cli(...actions[i]);
            await desktop.evaluate(
              ({ BrowserWindow }, keyCode) => {
                const win = BrowserWindow.getAllWindows()[0];
                for (const type of ["keyDown", "char", "keyUp"])
                  win.webContents.sendInputEvent({ type, keyCode });
              },
              letters[i * 2]
            );
            await page.evaluate(
              () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
            );
            const key = letters[i * 2 + 1];
            await host.send("Input.dispatchKeyEvent", { type: "keyDown", key, text: key });
            await host.send("Input.dispatchKeyEvent", { type: "keyUp", key });
          }
          await cli("frame", "main");
          if (pageSessionKey) await cli("press", pageSessionKey);
        } finally {
          await cli("frame", "main").catch(() => {});
          await host.detach();
        }
        const frame = await readFrame();
        assert(frame, "Could not read cross-site frame state");
        const expected = text + extraKey + (pageSessionKey ?? "");
        assert.equal(frame.value, expected, `Wrong ${placement} cross-site frame value`);
        assert.equal(
          frame.submitted,
          text + extraKey,
          `Wrong ${placement} cross-site frame submit`
        );
        const composer = await field.inputValue();
        const typed = composer.slice(draft.length);
        const astray = [...letters].filter((letter) => !typed.includes(letter)).length;
        console.log(
          `Window keys during ${placement} cross-site frame typing: ${astray}/${letters.length} astray`
        );
        if (composer !== draft + letters) {
          failures.push(
            `Expected ${letters} in composer during ${placement} frame typing, got ${JSON.stringify(typed)}`
          );
        }
        assert(
          await field.evaluate((input) => document.activeElement === input),
          `Composer lost focus during ${placement} cross-site frame typing`
        );
        await field.fill(draft);
      }

      // Extra is currently parked behind Notebook; verify parked typing (frame session + page session).
      await tab("Notebook", true).waitFor();
      await typeInForeignFrame("parked", "park", "1", "2");

      // Bring Extra to front and repeat with the composer focused.
      await tab("Extra").click();
      await tab("Extra", true).waitFor();
      await fitted(other);
      await typeInForeignFrame("visible", "front", "9");

      await tab("Notebook").click();
      await tab("Notebook", true).waitFor();
    }
  );

  await step("BrowserShow marks Notebook unseen when the person is in another page", async () => {
    const before = await read();
    await tab("Extra").click();
    await tab("Extra", true).waitFor();
    await pressName(other);
    const unseen = tab("Notebook", false).locator('[data-slot="browser-tab-unseen"]');
    assert.equal(await unseen.count(), 0, "Notebook was already unseen");
    await showPage(url + "/");
    await unseen.waitFor();
    await tab("Extra", true).waitFor();
    assert(
      await other.locator("webview").evaluate((v) => document.activeElement === v),
      "BrowserShow took focus from Extra"
    );
    await count(2);
    assert.equal((await read()).loadId, before.loadId);
    await tab("Notebook").click();
    await tab("Notebook", true).waitFor();
  });

  await step("PDF refuses a page that embeds a frame from another site", async () => {
    await until("the embedded 127.0.0.1 frame", async () => (await read(other)).frame === url);
    const crossOriginPdf = path.join(directory, "cross-origin.pdf");
    await assert.rejects(
      cli("pdf", crossOriginPdf),
      /Deus's browser cannot save this page as a PDF yet: it embeds a frame from another site\./
    );
    assert(!existsSync(crossOriginPdf), "Refused PDF still wrote a file");
  });

  await step("Cookie reads and clears on localhost exclude its 127.0.0.1 frame", async () => {
    try {
      await until("the embedded 127.0.0.1 frame", async () => (await read(other)).frame === url);
      // Check the framed host through its own top-level tab, independently of
      // whether Chromium lets a third-party frame read document.cookie.
      assert.equal((await read()).cookie, "notebook=kept");
      assert.equal((await read(other)).cookie, "local=clear");
      const { cookies } = JSON.parse(await cli("cookies", "--json")).data;
      if (cookies.length !== 1 || cookies[0].name !== "local" || cookies[0].value !== "clear") {
        failures.push(
          `Expected only local=clear from the CLI, got cookie names: ${cookies.map((c) => c.name).join(", ")}`
        );
      }
      await cli("cookies", "clear");
      assert.equal((await read(other)).cookie, "", "localhost cookie survived clear");
      assert.equal((await read()).cookie, "notebook=kept", "Clear affected the framed host");
    } catch (error) {
      failures.push(`Cookie isolation failed: ${error.message}`);
    } finally {
      await cli("tab", "close");
      await count(1);
    }
  });

  await step("An agent tab refuses to record a performance trace", async () => {
    await assert.rejects(cli("profiler", "start"), /cannot record a performance trace/);
  });

  await step("The chat can open six tabs and gets a clear refusal for the seventh", async () => {
    for (let i = 1; i < 6; i++) await cli("tab", "new", url + "/extra-" + i);
    await count(6);
    await assert.rejects(cli("tab", "new", url + "/seventh"), /six browser tabs/);
    await count(6);
    await tab("Notebook", true).waitFor();
    for (let i = 5; i > 0; i--) await cli("tab", "close");
    await count(1);
    await tab("Notebook", true).waitFor();
  });

  await step(
    "Agent popup stays behind, person's popup takes the front and both belong to this chat",
    async () => {
      const before = await linkEvents.evaluate((events) => events.length);
      await cli("click", "#agentPopup");
      await tab("Agent popup", false).waitFor();
      await tab("Notebook", true).waitFor();
      await point(224, 294);
      await tab("Person popup", true).waitFor();
      await count(3);
      await checkParkedAccess(notebook);
      // Let the strip finish animating before inspecting the selected tab.
      await sleep(900);
      const inStrip = await tab("Person popup", true).evaluate((el) => {
        const area = el.closest('[role="tablist"]').getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return box.left < area.right && box.right > area.left;
      });
      if (!inStrip) failures.push("The selected popup is outside the visible tab strip");
      const { tabs } = JSON.parse(await cli("tab", "--json")).data;
      const popups = tabs.filter((t) => t.targetId !== original);
      assert.equal(popups.length, 2, "Both popups must belong to this CLI");
      const routes = [];
      for (const popup of popups) {
        await cli("tab", popup.tabId);
        routes.push(await cli("get", "url"));
      }
      assert.deepEqual(routes.sort(), [url + "/agent", url + "/person"]);
      if (popups.some((p) => !routes.includes(p.url))) {
        const problem = `CLI tab list reported ${popups.map((p) => p.url).join(", ")} for loaded popups`;
        failures.push(problem);
      }
      await picture("popup");
      const opened = await linkEvents.evaluate(
        (events, start) => events.slice(start).filter((e) => e.name === "open-tab"),
        before
      );
      assert.equal(opened.length, 2, "Expected one request for each popup");
      assert(
        opened.every((e) => e.sessionId === sessionId && e.workspaceId === workspaceId),
        "Wrong popup owner"
      );
    }
  );

  await step("At six tabs only the person can open another popup", async () => {
    await tab("Notebook").click();
    await tab("Notebook", true).waitFor();
    for (let i = 0; i < 3; i++) await cli("tab", "new", url + "/after-popup-" + i);
    await count(6);
    await assert.rejects(cli("tab", "new", url + "/seventh"), /six browser tabs/);
    await point(224, 294);
    await count(7);
    await tab("Person popup", true).waitFor();
    await tab("Notebook").click();
    await tab("Notebook", true).waitFor();
  });

  await step(
    "Closing the daemon leaves only the page on screen and detaches its debugger",
    async () => {
      const before = await disconnects();
      const clicks = (await read()).clicks;
      assert.equal(await debuggerAttached(), true, "Notebook had no debugger before close");
      await cli("close");
      daemonOpen = false;
      await until("the CLI disconnect", async () => (await disconnects()) > before);
      await count(1);
      await tab("Notebook", true).waitFor();
      await until(
        "the debugger to detach from the kept guest",
        async () => (await debuggerAttached()) === false
      );
      assert.equal((await read()).clicks, clicks, "The original page was replaced");
      await picture("kept");
    }
  );

  await step("A bare page is white and its loading bar spans the pane", async () => {
    const box = await notebook.boundingBox();
    const white = await desktop.evaluate(async ({ BrowserWindow }, box) => {
      const pic = await BrowserWindow.getAllWindows()[0].webContents.capturePage({
        x: Math.round(box.x + 10),
        y: Math.round(box.y + 80),
        width: 2,
        height: 2,
      });
      return pic.toBitmap().subarray(0, 4).toString("hex");
    }, box);
    assert.equal(white, "ffffffff", "Bare margin is not opaque white");
    // Hold the response until we have checked the full track. The visible
    // fill grows with scaleX, so measure its layout width before transform.
    try {
      await notebook.locator("webview").evaluate((v, address) => {
        void v.loadURL(address);
      }, url + "/slow");
      const bar = page.locator('body > [data-slot="browser-loading"]');
      await bar.waitFor();
      const track = await bar.evaluate((el) => [
        el.offsetLeft,
        el.offsetTop,
        el.offsetWidth,
        Number(getComputedStyle(el).zIndex),
      ]);
      assert.deepEqual(track.slice(0, 3), [box.x, box.y, box.width]);
      assert(track[3] > (await notebook.evaluate((el) => Number(getComputedStyle(el).zIndex))));
    } finally {
      slow.resolve();
    }
    await tab("Finished", true).waitFor();
  });

  await step(
    "BrowserShow reuses a same-origin tab and leaves it alone after an external redirect",
    async () => {
      // A non-loopback origin served entirely by the test. No external traffic.
      await page
        .context()
        .route(outside, (route) =>
          route.fulfill({ contentType: "text/html", body: "<title>Left loopback</title>" })
        );
      const shown = (name) => strip.getByRole("tab", { name, exact: true, selected: false });
      await showPage(url + "/show");
      await shown("Shown here").waitFor();
      const firstId = await shown("Shown here").getAttribute("id");
      assert.equal(await pages.count(), 2);
      await showPage(url + "/exit");
      await shown("Left loopback").waitFor();
      assert.equal(await shown("Left loopback").getAttribute("id"), firstId);
      assert.equal(await pages.count(), 2);
      await showPage(url + "/again");
      await shown("Another show").waitFor();
      assert.notEqual(await shown("Another show").getAttribute("id"), firstId);
      assert.equal(await shown("Left loopback").getAttribute("id"), firstId);
      assert.equal(await pages.count(), 3);
      await tab("Finished", true).waitFor();
      for (const name of ["Another show", "Left loopback"]) {
        await shown(name).hover();
        await buttonNamed("Close " + name).click();
        await shown(name).waitFor({ state: "detached" });
      }
    }
  );

  const boxes = await messageBoxes();
  assert.equal(boxes.length, 1, "Expected only the one confirm handed to the person");
  assert.equal(boxes[0].method, "showMessageBox");
  await rememberedTabs(page, url);
  assert.deepEqual(failures, [], "Independent checks failed during the journey");
}

async function rememberedTabs(page, url) {
  const tab = (name, selected) =>
    page
      .getByRole("tablist", { name: "Workspace tabs" })
      .getByRole("tab", { name, selected, exact: true });
  const guest = async (name, route, selected = true) => {
    const pill = tab(name, selected);
    await pill.waitFor();
    const id = (await pill.getAttribute("id")).slice("workspace-tab-".length);
    const view = page.locator(`[data-browser-tab-id="${id}"] webview`);
    await view.waitFor({ state: "attached" });
    await until(`${name} to load ${route}`, () =>
      view.evaluate((v, address) => {
        // A saved title can precede Electron attaching the guest.
        try {
          return v.getURL() === address && !v.isLoading();
        } catch {
          return false;
        }
      }, url + route)
    );
    if (selected) await view.waitFor({ state: "visible" });
    return view;
  };
  const loadId = (view) => view.evaluate((v) => v.executeJavaScript("state.loadId"));
  const checkVisits = (when, a, b, now) => {
    console.log(`Fixture requests ${when}`, visits);
    assert.deepEqual(visits, { "/saved-a": a, "/saved-b": b, "/opened-now": now }, when);
  };

  await step(
    "After restart only the front tab loads until the saved tab behind is selected",
    async () => {
      const address = page.getByPlaceholder("Search files or enter a URL");
      for (const [name, route] of [
        ["Saved A", "/saved-a"],
        ["Saved B", "/saved-b"],
      ]) {
        if (!(await address.isVisible()))
          await page.getByRole("button", { name: "New tab", exact: true }).click();
        await address.fill(url + route);
        await address.press("Enter");
        await guest(name, route);
      }
      await tab("Saved A", false).waitFor();
      checkVisits("before restart", 1, 1, 0);
      await closeDesktop();
      visits["/saved-a"] = visits["/saved-b"] = 0;
      page = await startDesktop();

      const b = await guest("Saved B", "/saved-b");
      const firstLoad = await loadId(b);
      await tab("Saved A", false).waitFor();
      const guests = await desktop.evaluate(({ webContents }) =>
        webContents
          .getAllWebContents()
          .filter((wc) => wc.getType() === "webview")
          .map((wc) => wc.getURL())
      );
      assert.deepEqual(guests, [url + "/saved-b"], "Only Saved B should have a guest");
      assert.equal(await page.locator("[data-browser-tab-id] webview").count(), 1);
      checkVisits("after restart", 0, 1, 0);

      await tab("Saved A").click();
      await guest("Saved A", "/saved-a");
      checkVisits("after selecting A", 1, 1, 0);
      await tab("Saved B").click();
      assert.equal(await loadId(await guest("Saved B", "/saved-b")), firstLoad, "Saved B reloaded");
      checkVisits("after returning to B", 1, 1, 0);
    }
  );

  await step("Command-click loads a new tab behind Saved B without selecting it", async () => {
    const b = await guest("Saved B", "/saved-b");
    const opened = await page.evaluateHandle(() => {
      const events = [];
      window.electronAPI.on("browser:new-tab-requested", (event) => events.push(event));
      return events;
    });
    const id = await b.evaluate((v) => v.getWebContentsId());
    // Send a real modified mouse press to the guest. Electron decides the disposition.
    await desktop.evaluate(async ({ webContents }, id) => {
      const wc = webContents.fromId(id);
      const [x, y] = await wc.executeJavaScript(`(() => {
        const r = document.querySelector("a").getBoundingClientRect();
        return [Math.round(r.left+r.width/2),Math.round(r.top+r.height/2)];
      })()`);
      for (const type of ["mouseDown", "mouseUp"])
        wc.sendInputEvent({
          type,
          x,
          y,
          button: "left",
          clickCount: 1,
          modifiers: [process.platform === "darwin" ? "meta" : "control"],
        });
    }, id);
    await until("Electron's new tab request", () => opened.evaluate((events) => events.length));
    assert.deepEqual(await opened.jsonValue(), [
      { sourceWebContentsId: id, disposition: "background-tab", url: url + "/opened-now" },
    ]);
    await guest("Opened now", "/opened-now", false);
    assert.equal(await tab("Saved B", true).count(), 1, "The new tab took the front");
    checkVisits("after Command-click", 1, 1, 1);
  });
}

async function cleanup() {
  try {
    if (daemonOpen) await cli("close");
  } finally {
    site.close();
    site.closeAllConnections();
    try {
      await closeDesktop();
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

const deadline = Promise.withResolvers();
const limit = setTimeout(
  () => deadline.reject(new Error(`Desktop journey exceeded 180 seconds at step ${stepNumber}`)),
  180_000
);
try {
  await Promise.race([journey(), deadline.promise]);
} finally {
  clearTimeout(limit);
  await cleanup();
}
