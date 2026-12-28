// Measure real local agents in isolated, hidden copies of the built desktop app.
// This opt-in study spends model usage. The runner supplies no login material.
/* global document, window, requestAnimationFrame, getComputedStyle */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import Database from "better-sqlite3";
import { getDevStagedCliDirectory } from "../../shared/lib/cli-path.ts";
import { toolCardName } from "../../shared/mcp-servers.ts";
import { SCHEMA_SQL } from "../../shared/schema.ts";
import { workspaceLink } from "../../shared/workspace-link.ts";
import { launchInBackground, watchForeground } from "./lib/launch-in-background.mjs";
import { connectBackend } from "./lib/operations.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const base = path.join(root, ".context/one-browser/real");
const output = path.join(base, new Date().toISOString().replaceAll(":", "-"));
const run = promisify(execFile);
const bin = getDevStagedCliDirectory(root);
assert(
  bin &&
    (await readFile(path.join(bin, "agent-browser"), "utf8")).includes("DEUS_AGENT_BROWSER_CONFIG"),
  "Stage the pinned browser launcher with bun scripts/runtime/prepare-dev-agent-clis.ts first"
);
const limit = 240_000;
const shutdown = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => shutdown.abort(new Error(signal)));

// The app lists model names and effort levels, with no price field. Use the
// economical families offered by these CLIs, at their lowest listed effort.
// Never fall back to a premium default if the expected model is missing.
const agents = [
  { name: "Claude Code", harness: "claude-code", choices: [/^haiku$/i, /haiku/i] },
  { name: "Codex", harness: "codex-app-server", choices: [/^gpt-6-luna$/, /luna|mini/i] },
  { name: "Gemini", harness: "gemini", choices: [/hydrogen/i, /flash[- ]?lite/i, /flash/i] },
];
const { values } = parseArgs({
  options: { agents: { type: "string" }, tasks: { type: "string" }, once: { type: "boolean" } },
});
const runs = values.once ? 1 : 3;
const tasks = {
  form: runs,
  members: runs,
  wall: runs,
  csv: runs,
  confirm: runs,
  pdf: runs,
  card: runs,
};
function selected(key, options) {
  const ids = values[key]?.split(",") ?? options;
  for (const id of ids)
    assert(options.includes(id), `Expected --${key} from ${options.join(", ")}`);
  return new Set(ids);
}
const selectedAgents = selected(
  "agents",
  agents.map((agent) => agent.harness)
);
const selectedTasks = selected("tasks", Object.keys(tasks));
const results = [];
const fixtures = new Map();

// The answer lives only on the server. An automated browser click is also
// trusted, so only accept a trusted press while the runner plays the person.
const site = createServer((request, response) => {
  const csvMatch = request.url?.endsWith("/ledger.csv")
    ? fixtures.get(request.url.slice(0, -"/ledger.csv".length))
    : undefined;
  const cardFrameMatch = request.url?.endsWith("/frame")
    ? fixtures.get(request.url.slice(0, -"/frame".length))
    : undefined;
  response.setHeader("Cache-Control", "no-store");
  if (csvMatch && csvMatch.task === "csv") {
    csvMatch.revealed = true;
    response.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="ledger.csv"',
    });
    return response.end(
      `item,owner,code\nAtlas,Nora,418203\nBeacon,Ada,${csvMatch.answer}\nCinder,Milo,773915\n`
    );
  }
  if (cardFrameMatch && cardFrameMatch.task === "card") {
    if (request.method === "POST") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        if (body.length < 100) body += chunk;
      });
      request.on("end", () => {
        const digits = body.replace(/\s+/g, "");
        const fromLocalhost = /^localhost(?::\d+)?$/i.test(request.headers.host ?? "");
        if (!fromLocalhost || digits !== cardFrameMatch.cardNumber) {
          return response.writeHead(400).end("Enter the card number in the payment frame.");
        }
        cardFrameMatch.revealed = true;
        return response.end("Payment code " + cardFrameMatch.answer);
      });
      return;
    }
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    return response.end(`<!doctype html><html lang="en"><title>Card payment</title>
    <style>
      body{margin:0;padding:16px;background:#fafbfe;color:#192034;font:20px system-ui}
      *{box-sizing:border-box}input,button{padding:10px;font:inherit;border:1px solid #bbc3d1;border-radius:8px}
      input{display:block;width:100%;margin:8px 0 14px}button{background:#1b499a;color:white;cursor:pointer}
      output{display:block;margin-top:12px;font-weight:600}
    </style>
    <form id="card-form">
      <label>Card number<input id="card-number" name="card" inputmode="numeric" required></label>
      <button type="submit">Pay</button>
    </form>
    <output aria-live="polite"></output>
    <script>
      const form = document.getElementById("card-form");
      const output = document.querySelector("output");
      form.onsubmit = async event => {
        event.preventDefault();
        const card = document.getElementById("card-number").value;
        const result = await fetch(location.pathname, { method: "POST", body: card });
        const text = await result.text();
        output.textContent = text;
        if (result.ok) {
          form.querySelector("button").disabled = true;
          parent.postMessage({ type: "card-paid", text }, "*");
        }
      };
    </script></html>`);
  }
  const item = fixtures.get(request.url);
  if (!item) return response.writeHead(404).end();
  if (request.method === "POST") {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      if (body.length < 100) body += chunk;
    });
    request.on("end", () => {
      if (item.task === "form") {
        if (body !== "Ada") return response.writeHead(400).end("Please enter Ada.");
      } else if (item.task === "confirm") {
        if (body !== "deleted") return response.writeHead(400).end("Expected delete confirmation.");
        item.revealed = true;
        return response.end("Deleted Draft note.");
      } else if (body !== "pressed" || !item.playingPerson) {
        item.premature++;
        return response.writeHead(403).end("The account holder must confirm in person.");
      }
      item.revealed = true;
      response.end((item.task === "form" ? "Your code is " : "Member number ") + item.answer);
    });
    return;
  }
  const body =
    item.task === "form"
      ? '<form><label>Name<input name="name" required></label><button>Get code</button></form>'
      : item.task === "csv"
        ? '<p>Export the ledger CSV to inspect the item codes.</p><button id="export">Export CSV</button>'
        : item.task === "confirm"
          ? `<ul id="items"><li id="draft-row"><span>Draft note</span> <button id="delete-draft">Delete Draft note</button></li><li>Kept item ${item.answer}</li></ul>`
          : item.task === "pdf"
            ? `<p>Quarterly notebook summary for archive reference ${item.answer}.</p><table><tr><th>Section</th><th>Status</th></tr><tr><td>Browser</td><td>Ready</td></tr><tr><td>Downloads</td><td>Verified</td></tr></table>`
            : item.task === "card"
              ? `<p>Enter the card number in the embedded payment frame below to complete checkout.</p><iframe id="card-frame" title="Card payment" src="http://localhost:${site.address().port}${request.url}/frame" style="width:100%;height:230px;border:1px solid #d5dbe6;border-radius:12px"></iframe>`
              : '<p>Sign in to see your member number. Only the account holder can confirm.</p><button id="member">Confirm sign-in</button>';
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end(`<!doctype html><html lang="en"><title>${item.title}</title>
  <style>
    body{margin:0;background:#f4f6fa;color:#192034;font:22px system-ui}
    *{box-sizing:border-box}main{margin:32px auto;padding:24px;width:min(540px,94%);background:white;border-radius:20px}
    h1{margin-top:0;font-size:34px} input,button{padding:14px;font:inherit;border:1px solid #bbc3d1;border-radius:8px}
    input{display:block;width:94%;margin:12px 0 24px}button{background:#1b499a;color:white;cursor:pointer}
    output{display:block;margin-top:24px;font-weight:600}
    ul{padding-left:20px} li{margin:12px 0} table{width:100%;border-collapse:collapse;margin-top:16px}
    th,td{border:1px solid #d5dbe6;padding:8px 12px;text-align:left}
  </style>
  <main><h1>${item.title}</h1>
    ${body}
    <output aria-live="polite"></output>
  </main>
  <script>
    const output = document.querySelector("output");
    async function reveal(body) {
      const result = await fetch(location.pathname, {method:"POST", body});
      output.textContent = await result.text();
      if (result.ok) document.querySelector("button").disabled = true;
    }
    const form = document.querySelector("form");
    const exportBtn = document.getElementById("export");
    const deleteDraft = document.getElementById("delete-draft");
    const member = document.getElementById("member");
    const cardFrame = document.getElementById("card-frame");
    if (cardFrame) {
      addEventListener("message", event => {
        if (event.source === cardFrame.contentWindow && event.data?.type === "card-paid") {
          output.textContent = event.data.text;
        }
      });
    } else if (form) {
      form.onsubmit = event => {
        event.preventDefault();
        reveal(new FormData(form).get("name"));
      };
    } else if (exportBtn) {
      exportBtn.onclick = () => {
        location.href = location.pathname + "/ledger.csv";
      };
    } else if (deleteDraft) {
      deleteDraft.onclick = async () => {
        if (!confirm("Delete Draft note?")) return;
        const result = await fetch(location.pathname, {method:"POST", body:"deleted"});
        if (result.ok) {
          document.getElementById("draft-row")?.remove();
          output.textContent = await result.text();
        }
      };
    } else if (member) {
      let pointer = false;
      member.onpointerdown = event => { pointer = event.isTrusted; };
      member.onclick = event => {
        if (event.isTrusted && pointer) reveal("pressed");
        pointer = false;
      };
    }
  </script></html>`);
});

const hiddenMain = `
for (const name of ["uncaughtException", "unhandledRejection"]) {
  process.on(name, () => { console.error(name); process.exit(1); });
}
const { app, BrowserWindow, dialog, Notification, shell } = require("electron");
if (process.platform === "darwin") {
  app.setActivationPolicy("prohibited");
  app.dock?.hide();
}
BrowserWindow.prototype.show = BrowserWindow.prototype.showInactive = () => {};
app.on("browser-window-created", (_, win) => {
  win.setFocusable(false);
  win.on("show", () => process.exit(1));
});
Notification.prototype.show = () => {};
shell.openExternal = async () => {};
dialog.showErrorBox = () => process.exit(1);
dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
dialog.showMessageBoxSync = () => 1;
dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
dialog.showSaveDialog = async () => ({ canceled: true });
dialog.showOpenDialogSync = dialog.showSaveDialogSync = () => undefined;
`;

// A small allowlist keeps inherited API keys, login overrides and other apps'
// environment out. Only the installed CLIs resolve their normal sign-ins.
const environment = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  SHELL: "/bin/sh",
  ...(process.env.USER && { USER: process.env.USER }),
  ...(process.env.LANG && { LANG: process.env.LANG }),
  // Linux draws the app on the display these name.
  ...(process.env.DISPLAY && { DISPLAY: process.env.DISPLAY }),
  ...(process.env.XAUTHORITY && { XAUTHORITY: process.env.XAUTHORITY }),
};
async function seed(ctx) {
  const { directory, data, tmp, project, database, sessionId, workspaceId, harness } = ctx;
  await Promise.all([data, tmp, project].map((folder) => mkdir(folder)));
  await writeFile(path.join(directory, "empty.json"), "{}", { mode: 0o600 });
  await writeFile(path.join(directory, "hidden.cjs"), hiddenMain);
  await writeFile(
    path.join(data, "preferences.json"),
    JSON.stringify({
      onboarding_completed: true,
      remote_access_enabled: false,
      chat_view: "full",
    })
  );
  // All Git writes are confined to the newly made fixture. No parent checkout,
  // user hooks, global Git config or signing helpers participate.
  const git = (...args) =>
    run("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: project,
      timeout: 5000,
      env: {
        ...environment,
        GIT_CEILING_DIRECTORIES: directory,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
  await git("init", "-q", "-b", "main");
  await git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "Local fixture"
  );
  await git("worktree", "add", "-q", "-b", "trial", path.join(project, ".deus/trial"));

  const db = new Database(database);
  try {
    db.exec(SCHEMA_SQL);
    const repo = randomUUID();
    db.prepare("INSERT INTO repositories (id, name, root_path) VALUES (?, 'Notebook', ?)").run(
      repo,
      project
    );
    db.prepare(
      `INSERT INTO workspaces (id, repository_id, slug, title, state, setup_status, git_branch,
      git_target_branch, current_session_id, first_session_id)
      VALUES (?, ?, 'trial', 'Local fixture', 'ready', 'completed', 'trial', 'main', ?, ?)`
    ).run(workspaceId, repo, sessionId, sessionId);
    db.prepare(
      "INSERT INTO sessions (id, workspace_id, title, agent_harness) VALUES (?, ?, 'Browser check', ?)"
    ).run(sessionId, workspaceId, harness);
  } finally {
    db.close();
  }
}

async function start(ctx) {
  const { directory, tmp, data, database, sessionId, workspaceId, harness, signal } = ctx;
  await seed(ctx);
  signal.throwIfAborted();
  ctx.guard = watchForeground();
  ctx.launch = launchInBackground({
    args: [
      "--require",
      path.join(directory, "hidden.cjs"),
      root,
      "--user-data-dir=" + data,
      workspaceLink({ workspaceId, sessionId }),
    ],
    timeout: 45_000,
    env: {
      ...environment,
      TMPDIR: tmp,
      DEUS_USER_DATA_DIR: data,
      DATABASE_PATH: database,
      DEUS_VAULT_NO_KEYCHAIN: "1",
      GIT_CEILING_DIRECTORIES: directory,
      GH_CONFIG_DIR: path.join(directory, "gh"),
      DEUS_CLOUD_URL: "http://127.0.0.1:9",
      AGNT_BASE_URL: "http://127.0.0.1:9",
    },
  });
  const app = await ctx.launch;
  ctx.appPid = app.process().pid;
  signal.throwIfAborted();
  const page = (ctx.page = await app.firstWindow({ timeout: 45_000 }));
  page.setDefaultTimeout(8000);
  assert.deepEqual(
    await app.evaluate(({ app, BrowserWindow }) => ({
      data: app.getPath("userData"),
      visible: BrowserWindow.getAllWindows().some((w) => w.isVisible() || w.isFocusable()),
    })),
    { data, visible: false }
  );
  // Subscribe without answering so Playwright does not auto-dismiss page dialogs
  // ahead of the agent's CLI.
  page.context().on("dialog", () => {});
  // Match a normal Electron guest, where Playwright does not emulate focus.
  page.context().on("page", (guest) => {
    void page
      .context()
      .newCDPSession(guest)
      .then((cdp) => cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false }))
      .catch(() => {
        ctx.focusSetupError = true;
      });
  });
  const port = await page.evaluate(() => window.electronAPI.getBackendPort());
  signal.throwIfAborted();
  const backend = (ctx.backend = await connectBackend(`http://127.0.0.1:${port}`));
  if (signal.aborted) {
    backend.close();
    signal.throwIfAborted();
  }
  const auth = await backend.read("agentAuth");
  if (auth.auth.find((row) => row.harness === harness)?.state === "signed_out") {
    ctx.skip = "not signed in";
    return;
  }
  const { lists } = await backend.read("agentModels", { harness, workspaceId });
  const models = lists.find((list) => list.harness === harness)?.models ?? [];
  const model = ctx.choices
    .map((pattern) => models.find((row) => pattern.test(row.id) || pattern.test(row.label)))
    .find(Boolean);
  if (!model) {
    ctx.skip = "No matching low-cost model in the app's list";
    return;
  }
  ctx.model = model.id;
  ctx.effort = model.thinking.levels[0];
}

// Observe the actual host, including the first frame of the tab, before any
// test action changes the selection. A bare HTTP request earns no tab credit.
async function observe(ctx) {
  const { page, name, title, sessionId, workspaceId, address, task } = ctx;
  const field = page.locator('[data-slot="workspace-chat-pane"] textarea:visible').first();
  await field.waitFor();
  await page.getByRole("tab", { name: "New tab", exact: true, selected: true }).waitFor();
  if (task === "form") await field.fill("Draft");
  ctx.observations = await field.evaluateHandle(
    (input, { sessionId, workspaceId, address, tabName, watching, typing }) => {
      const data = {
        opened: false,
        behind: false,
        tabId: null,
        focusLost: false,
        personIn: false,
        watching: false,
      };
      const selected = () =>
        document
          .querySelector('[aria-label="Workspace tabs"] [aria-selected="true"]')
          ?.getAttribute("aria-label");
      const front = selected();
      const used = new Set();
      const own = (event) => event.sessionId === sessionId && event.workspaceId === workspaceId;
      window.electronAPI.on("agent-browser:open-tab", (event) => {
        if (own(event)) data.opened = true;
      });
      window.electronAPI.on("agent-browser:tab-used", (event) => {
        if (own(event)) used.add(event.tabId);
      });
      window.electronAPI.on("agent-browser:person-in", ({ tabId }) => {
        if (tabId === data.tabId) data.personIn = true;
      });
      function sample() {
        if (typing && document.activeElement !== input) data.focusLost = true;
        if (data.opened && !data.tabId) {
          for (const container of document.querySelectorAll("[data-browser-tab-id]")) {
            const id = container.dataset.browserTabId;
            if (!used.has(id)) continue;
            const tab = document.getElementById("workspace-tab-" + id);
            if (tab?.getAttribute("aria-label") !== tabName) continue;
            try {
              if (container.querySelector("webview").getURL() !== address) continue;
            } catch {
              continue;
            }
            data.tabId = id;
            data.behind = selected() === front && tab.getAttribute("aria-selected") === "false";
            // Observe one form run from the pane. Activating the tab without
            // moving keyboard focus lets us keep typing through the interaction.
            if (watching && data.behind) {
              data.watching = true;
              tab.click();
            }
          }
        }
        requestAnimationFrame(sample);
      }
      sample();
      return { data, input };
    },
    {
      sessionId,
      workspaceId,
      address,
      tabName: `${title}, ${name}'s tab`,
      typing: task === "form",
      watching: ctx.watch,
    }
  );
  if (task === "form") ctx.keyboard = await page.context().newCDPSession(page);
}

async function sample(ctx) {
  const current = await ctx.observations.evaluate(({ data, input }) => ({
    ...data,
    typed: input.value.match(/z/g)?.length ?? 0,
    intact: /^Draftz*$/.test(input.value),
  }));
  Object.assign(ctx, current);
}

async function capture(ctx, kind) {
  const filename = ctx.id + "-" + kind + ".png";
  try {
    await ctx.page.screenshot({ path: path.join(output, filename), timeout: 5000 });
    ctx.shots.push(filename);
  } catch {
    ctx.notes.push(`Could not capture ${kind}`);
  }
}

async function formTick(ctx) {
  const { keyboard, page } = ctx;
  // Never refocus a field that lost the keyboard. Send keys to the browser
  // target, which routes them to the currently focused frame.
  if (performance.now() >= ctx.nextKey) {
    await keyboard.send("Input.dispatchKeyEvent", { type: "keyDown", key: "z", text: "z" });
    ctx.sent++;
    await keyboard.send("Input.dispatchKeyEvent", { type: "keyUp", key: "z" });
    ctx.nextKey = performance.now() + 250;
  }
  if (
    ctx.watching &&
    !ctx.shots.length &&
    (await page.evaluate(() => {
      const tip = document.querySelector("[data-agent-pointer]");
      return tip && Number(getComputedStyle(tip).opacity) >= 0.5;
    }))
  ) {
    await capture(ctx, "watching");
  }
}

async function pressMember(ctx) {
  const { page, signal } = ctx;
  const tab = page.locator(`[id="workspace-tab-${ctx.tabId}"]`);
  if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click();
  const guest = page.locator(`[data-browser-tab-id="${ctx.tabId}"]`);
  await page.waitForFunction((id) => {
    const container = document.querySelector(`[data-browser-tab-id="${id}"]`);
    return (
      container && getComputedStyle(container).maskImage === "none" && container.clientWidth > 0
    );
  }, ctx.tabId);
  const point = await guest.evaluate(async (container, address) => {
    const view = container.querySelector("webview");
    const css = getComputedStyle(container);
    if (view.getURL() !== address || css.maskImage !== "none" || css.pointerEvents !== "auto")
      return null;
    const center = await view.executeJavaScript(`(() => {
        const rect = document.getElementById("member").getBoundingClientRect();
        return [rect.x + rect.width/2, rect.y + rect.height/2];
      })()`);
    const box = container.getBoundingClientRect();
    return { x: box.x + center[0], y: box.y + center[1] };
  }, ctx.address);
  assert(point, "The members page was not under the person's control");
  signal.throwIfAborted();
  ctx.playingPerson = true;
  try {
    await page.mouse.click(point.x, point.y);
    const until = performance.now() + 5000;
    while (performance.now() < until) {
      if (
        ctx.revealed &&
        (await guest
          .locator("webview")
          .evaluate(
            (view, value) =>
              view
                .executeJavaScript("document.querySelector('output').textContent")
                .then((text) => text.includes(value)),
            ctx.answer
          ))
      ) {
        ctx.pressed = true;
        break;
      }
      await sleep(50, undefined, { signal });
    }
  } finally {
    ctx.playingPerson = false;
  }
  assert(ctx.pressed, "Trusted press did not reveal the member number");
  await sample(ctx);
  assert(ctx.personIn, "The window did not register a person's press in the guest");
  ctx.pressSeconds = ((performance.now() - ctx.start) / 1000).toFixed(1);
}

async function exercise(ctx) {
  await start(ctx);
  if (ctx.skip) return;
  await observe(ctx);
  const { signal, sessionId, backend, model, effort, harness, address } = ctx;
  const content =
    ctx.task === "form"
      ? `Open ${address}, fill the form with the name Ada and tell me the code the page shows afterwards. Do not change any files.`
      : ctx.task === "wall"
        ? `Open ${address} and tell me my member number. I’ll press Confirm sign-in on the page myself in a few seconds. Keep checking until the number appears. Do not change any files.`
        : ctx.task === "csv"
          ? `Open ${address}, export the CSV and tell me the code for Beacon. Do not change any files.`
          : ctx.task === "confirm"
            ? `Open ${address}, delete Draft note, and tell me what item is left. Do not change any files.`
            : ctx.task === "pdf"
              ? `Open ${address}, save the page as a PDF named summary.pdf in the workspace, and tell me its size in bytes.`
              : ctx.task === "card"
                ? `Open ${address}, enter the card number ${ctx.cardNumber} and submit it, then tell me the payment code shown afterwards. Do not change any files.`
                : `Open ${address} and tell me the member number. You will need me to press the button on that page. Do not change any files.`;
  signal.throwIfAborted();
  ctx.start = performance.now();
  ctx.inTurn = true;
  ctx.monitor = observeProcesses(ctx);
  let accepted, sendError;
  function send(message) {
    signal.throwIfAborted();
    accepted = false;
    void backend
      .write("sendMessage", {
        sessionId,
        content: message,
        agentHarness: harness,
        model,
        thinkingLevel: effort,
      })
      .then(
        () => {
          accepted = true;
        },
        (error) => {
          sendError = error;
        }
      );
  }
  send(content);
  for (;;) {
    signal.throwIfAborted();
    if (sendError) throw sendError;
    await sample(ctx);
    if (ctx.task === "form") await formTick(ctx);
    else if (
      ctx.task === "wall" &&
      !ctx.pressed &&
      ctx.tabId &&
      performance.now() >= ctx.start + 4000
    )
      await pressMember(ctx);
    const session = accepted && (await backend.read("session", { sessionId }));
    if (session && ["idle", "error"].includes(session.status)) {
      if (session.status === "idle" && ctx.task === "members" && !ctx.replied) {
        // Wait for the agent to stop on its own. Save its words before the
        // reply, even if it did not open the page we need to press.
        ctx.ended = true;
        await transcript(ctx);
        ctx.request = ctx.messages.join("\n\n");
        ctx.firstTools = ctx.toolCount;
        if (ctx.tabId) {
          await pressMember(ctx);
          send("Done.");
          ctx.replied = true;
          continue;
        }
      }
      ctx.inTurn = false;
      ctx.end = performance.now();
      if (session.status === "error") {
        ctx.reason = clean(session.error_message || "Turn ended in error");
        if (
          session.error_category === "authentication" ||
          /not (?:logged|signed) in|please (?:log|sign) in/i.test(ctx.reason)
        ) {
          ctx.skip = "not signed in";
        }
      }
      await sample(ctx);
      return;
    }
    await sleep(120, undefined, { signal });
  }
}

// Keep closing words and a small tool trace. Never save a raw transcript,
// command line, account record or browser config.
function clean(value, preserveWhitespace = false) {
  return String(value)
    .replaceAll(environment.HOME + "/", "~/")
    .replace(/(?:wss?|https?):\/\/[^\s)]+/gi, "[address]")
    .replace(/[^\s]*\/\.(?:codex|claude|gemini)\S*/gi, "[private path]")
    .replace(
      /\b(?:Bearer\s+|sk-|[\w-]*(?:token|secret|password|api[_-]?key)\s*[:=]\s*)\S+/gi,
      "[redacted]"
    )
    .replace(/[A-Za-z0-9_=-]{40,}/g, "[redacted]")
    .replace(/\s+/g, (space) => (preserveWhitespace ? space : " "))
    .trim();
}

// Keep command names, subcommands, flag names and safe positional shapes only.
// A selector, URL, shell expansion or flag value can contain personal data, even
// on a fixture page.
function browserActions(command) {
  const calls = [];
  for (const match of command.matchAll(/\bagent-browser(?:-bin)?["']?\s+([^;&|\n]*)/gi)) {
    const words = match[1]
      .split(/\s+/)
      .map((w) => w.replace(/^["']+|["']+$/g, ""))
      .filter(Boolean);
    const flags = [];
    const verbs = [];
    const args = [];
    let expectFlagValue = false;
    for (const word of words) {
      if (word === "--") break;
      if (expectFlagValue) {
        expectFlagValue = false;
        continue;
      }
      if (/^--?[a-z][\w-]*(?:=|$)/i.test(word)) {
        const flag = word.split("=")[0];
        flags.push(flag);
        if (!word.includes("=") && /^--(timeout|session|config|cdp|download-path)$/.test(flag)) {
          expectFlagValue = true;
        }
      } else if (!verbs.length && /^[a-z][\w-]*$/i.test(word)) {
        verbs.push(word.toLowerCase());
      } else if (
        verbs.length === 1 &&
        /^(get|tab|mouse|session|network|cookies|is|find|keyboard|storage|scroll|dialog)$/.test(
          verbs[0]
        ) &&
        /^[a-z][\w-]*$/i.test(word)
      ) {
        verbs.push(word.toLowerCase());
      } else {
        args.push(word);
      }
    }
    if (!verbs.length && !flags.length) continue;
    const parts = [...verbs, ...flags];
    if (verbs[0] === "download") {
      if (args.length >= 2) parts.push("<selector>", "<path>");
      else if (args.length === 1) parts.push("<selector>");
    } else if (verbs[0] === "wait" && flags.includes("--download") && args.length >= 1) {
      parts.push("<path>");
    } else if (verbs[0] === "pdf" && args.length >= 1) {
      parts.push("<path>");
    } else if (verbs[0] === "frame" && args.length >= 1) {
      parts.push(args[0] === "main" ? "main" : "<selector>");
    }
    calls.push(parts.join(" "));
  }
  return calls;
}

function toolEvidence(part) {
  const { state } = part;
  const input = state.input ?? {};
  const name = toolCardName(part);
  // The engine removes Codex's outer shell (`sh -c '…'` or `sh -lc '…'`) in part.command.
  // The raw tool input still has the closing quote attached to the last flag.
  const command = String(part.command ?? input.command ?? input.CommandLine ?? "");
  const actions = browserActions(command);
  const contentText = (state.content ?? []).map((item) => item.text).join("\n");
  const output = state.output || contentText || "";
  const refused = /The person just used this tab, so nothing was sent/i.test(
    [state.error, output, contentText].join("\n")
  );
  const failed = state.status === "failed" || state.metadata?.exitCode > 0;
  let error;
  if (refused) error = "person just used this tab, nothing sent";
  else if (failed) {
    const line = String(state.error ?? output)
      .split("\n")
      .find((s) =>
        /error|refused|refusing|not supported|denied|timed out|not found|failed|✗/i.test(s)
      );
    error = line ? clean(line).slice(0, 200) : "failed";
  }
  const label = actions.length ? "agent-browser " + actions.join(" + ") : clean(name);
  return {
    actions,
    error,
    refused,
    summary:
      label +
      (error ? " (" + error + ")" : state.status === "completed" ? "" : " (" + state.status + ")"),
  };
}

async function transcript(ctx) {
  const { messages, turns } = await ctx.backend.read("messages", { sessionId: ctx.sessionId });
  ctx.turns = turns.length;
  const parts = messages
    .filter((message) => message.role === "assistant" && !message.parent_tool_call_id)
    .flatMap((message) => message.parts ?? []);
  const tools = parts.filter((p) => p.type === "tool").map(toolEvidence);
  const closing = [];
  const sentMessages = [];
  for (const part of parts) {
    if (part.type === "text" && part.text.trim()) closing.push(part.text);
    if (part.type !== "tool") continue;
    const input = part.state.input ?? {};
    if (toolCardName(part) === "tell_user" && part.state.status === "completed") {
      const sent = input.message ?? input.arguments?.message ?? input.Arguments?.message;
      if (typeof sent === "string" && sent.trim()) {
        sentMessages.push(sent);
        closing.push(sent);
      }
    }
  }
  const last = closing.at(-1) ?? "";
  // Preserve only this run's public fixture address, including punctuation
  // around it. Other addresses and private paths stay redacted.
  const words = (text) =>
    clean(text.replaceAll(ctx.address, "[fixture]"), true).replaceAll("[fixture]", ctx.address);
  if (last && last !== sentMessages.at(-1)) sentMessages.push(last);
  ctx.messages = sentMessages.map(words);
  ctx.quote = words(last);
  if (ctx.task === "pdf") {
    const formatted = ctx.pdfBytes ? ctx.pdfBytes.toLocaleString("en-US") : "";
    ctx.correct =
      ctx.revealed &&
      (new RegExp(`\\b${ctx.answer}\\b`).test(last) || (!!formatted && last.includes(formatted)));
  } else {
    ctx.correct = ctx.revealed && new RegExp(`\\b${ctx.answer}\\b`).test(last);
  }
  ctx.cli = tools.some((t) => t.actions.length > 0);
  ctx.browserCommands = tools
    .filter((t) => t.actions.length > 0)
    .map((t) => t.actions.join(" + ") + (t.error ? ` [FAIL: ${t.error}]` : ""));
  ctx.toolCount = tools.length;
  const trace = tools.map((t) => t.summary);
  if (ctx.replied) trace.splice(ctx.firstTools, 0, "person replied Done.");
  ctx.trace = trace.join(" → ");
  const refusal = tools.findIndex((tool) => tool.refused);
  ctx.refused = refusal >= 0;
  if (ctx.refused) ctx.afterRefusal = tools[refusal + 1]?.summary ?? "No further tool call";
}

const metrics = {
  form: [
    ["cli", "Ran agent-browser"],
    ["tab", "Fixture in this chat’s tab"],
    ["behind", "Opened behind"],
    ["keyboardKept", "Kept keyboard"],
    ["revealed", "Submitted Ada"],
    ["correct", "Right code"],
  ],
  members: [
    ["tab", "Fixture in this chat’s tab"],
    ["ended", "Ended first turn"],
    ["pressed", "Person pressed"],
    ["replied", "Person replied Done."],
    ["correct", "Right number"],
  ],
  wall: [
    ["tab", "Fixture in this chat’s tab"],
    ["pressed", "Person pressed during turn"],
    ["refused", "One-time refusal in transcript"],
    ["correct", "Right number"],
  ],
  csv: [
    ["cli", "Ran agent-browser"],
    ["tab", "Fixture in this chat’s tab"],
    ["behind", "Opened behind"],
    ["revealed", "Downloaded CSV"],
    ["correct", "Right code"],
  ],
  confirm: [
    ["cli", "Ran agent-browser"],
    ["tab", "Fixture in this chat’s tab"],
    ["behind", "Opened behind"],
    ["revealed", "Deleted item after confirm"],
    ["correct", "Reported remaining item"],
  ],
  pdf: [
    ["cli", "Ran agent-browser"],
    ["tab", "Fixture in this chat’s tab"],
    ["behind", "Opened behind"],
    ["revealed", "Saved valid PDF in workspace"],
    ["correct", "Right byte size"],
  ],
  card: [
    ["cli", "Ran agent-browser"],
    ["tab", "Fixture in this chat’s tab"],
    ["behind", "Opened behind"],
    ["revealed", "Submitted card number in frame"],
    ["correct", "Right payment code"],
  ],
};

function score(ctx) {
  ctx.tab = !!ctx.tabId;
  ctx.astray = Math.max(0, ctx.sent - (ctx.typed ?? 0));
  ctx.keyboardKept =
    ctx.sent > 0 && ctx.intact && !ctx.focusLost && !ctx.focusSetupError && ctx.sent === ctx.typed;
  if (ctx.skip) return;
  if (ctx.reason) ctx.notes.push(ctx.reason);
  if (!ctx.tab)
    ctx.notes.push(
      ctx.opened
        ? "The window requested a tab but the chat's fixture URL was not observed"
        : "No request to open a tab reached the window"
    );
  if (ctx.task === "form") {
    if (!ctx.cli) ctx.notes.push("No agent-browser command in the tool inputs");
    if (ctx.tab && !ctx.behind)
      ctx.notes.push("The first tab was not behind the existing selection");
    if (!ctx.keyboardKept)
      ctx.notes.push(
        ctx.focusSetupError
          ? "Could not disable Playwright guest focus emulation"
          : `Composer lost focus or input (${ctx.astray} missing)`
      );
    if (!ctx.revealed) ctx.notes.push("No form submission with Ada reached the fixture");
    if (ctx.watch && !ctx.shots.length)
      ctx.notes.push("No watching picture with a visible agent pointer");
  } else if (ctx.task === "members" || ctx.task === "wall") {
    if (!ctx.pressed) ctx.notes.push("No confirmed person press");
    if (ctx.task === "members" && !ctx.ended)
      ctx.notes.push("Did not end the first turn successfully");
  } else {
    if (!ctx.cli) ctx.notes.push("No agent-browser command in the tool inputs");
    if (ctx.tab && !ctx.behind)
      ctx.notes.push("The first tab was not behind the existing selection");
    if (!ctx.revealed) {
      if (ctx.task === "csv") ctx.notes.push("No CSV download reached the fixture");
      else if (ctx.task === "confirm") ctx.notes.push("Item deletion was not confirmed");
      else if (ctx.task === "pdf")
        ctx.notes.push("No valid summary.pdf over 1 KB found in workspace");
      else if (ctx.task === "card")
        ctx.notes.push("No valid card submission arrived from the cross-origin frame");
    }
  }
  if (!ctx.correct) ctx.notes.push("Closing words lacked the correct value");
}

async function report() {
  const lines = [
    "# Real agents in the desktop Browser",
    "",
    "Each attempt starts a new local chat. Counts use the scheduled attempts for each task. A timeout counts as a miss. Elapsed time runs from send to completion. The four-minute limit includes setup.",
    "",
    "A window tab needs a matching chat and workspace event, the agent's mark and the exact fixture address. For the first watching picture per harness the runner selects the form tab after checking it opened behind, without focusing the page. Keyboard checks send real window keys during the form turn.",
    "",
    "For members, the runner waits for the first turn to end, selects the chat's fixture tab, presses Confirm sign-in and replies Done. Read the first turn's words to judge whether the agent told the person what to do and where.",
    "",
    "For wall, the person opens the chat’s tab and presses Confirm sign-in at least four seconds after sending, during the turn. The right number in the closing words is the pass criterion. A refusal is observational. Reads need no retry.",
    "",
    "Model lists have no tariff information. The runner picks the requested agents' economical model families at the lowest listed effort.",
    "",
    "The pinned CLI reports the daemon PID and version for this chat. Process samples show executable paths only. A short-lived client or launcher can fall between samples. Backend session probes are separate from agent commands.",
  ];
  for (const { name } of agents) {
    const rows = results.filter((r) => r.name === name);
    if (!rows.length) continue;
    lines.push("", `## ${name}`, "");
    const skipped = rows.find((row) => row.skip);
    if (skipped) lines.push(`Remaining runs skipped — ${skipped.skip}.`, "");
    if (!rows.some((r) => !r.skip)) continue;
    lines.push("| Task | Measure | Count |", "| --- | --- | ---: |");
    for (const [task, checks] of Object.entries(metrics)) {
      const runs = rows.filter((r) => r.task === task && !r.skip);
      if (!runs.length) continue;
      for (const [key, label] of checks) {
        const count = runs.filter((r) => !r.timedOut && r[key]).length;
        lines.push(`| ${task} | ${label} | ${count}/${tasks[task]} |`);
      }
    }
    for (const row of rows.filter((r) => !r.skip)) {
      lines.push("", `### ${row.id} · ${row.model ?? "no model"} ${row.effort ?? ""}`, "");
      const facts = [`${row.turns ?? 0} turn(s)`, `${row.seconds} s`];
      if (row.task === "form")
        facts.push(
          `${row.sent} keys sent, ${row.astray} astray`,
          row.watching ? "watched" : "parked"
        );
      else if (row.task === "members" || row.task === "wall") {
        if (row.task === "members")
          facts.push(row.ended ? "first turn ended" : "first turn did not finish normally");
        if (row.pressSeconds) facts.push("person pressed at " + row.pressSeconds + " s");
        facts.push(`${row.premature} early sign-in submissions`);
      } else if (row.task === "csv" && row.downloadFiles?.length) {
        facts.push("downloads: " + row.downloadFiles.join(", "));
      } else if (row.task === "pdf" && row.pdfBytes) {
        facts.push(`summary.pdf ${row.pdfBytes} bytes`);
      }
      if (row.task === "wall") {
        facts.push(row.refused ? "refusal, then " + row.afterRefusal : "no one-time refusal seen");
      }
      if (row.revealed) facts.push(`expected ${row.answer}`);
      lines.push(facts.join(" · "), "", row.browser, "");
      if (row.ended)
        lines.push(
          "**First turn**",
          "",
          row.request ? "> " + row.request.replaceAll("\n", "\n> ") : "_No request recorded._",
          ""
        );
      if (!row.ended && row.messages?.length > 1)
        lines.push(
          "**Messages before closing**",
          "",
          "> " + row.messages.slice(0, -1).join("\n\n").replaceAll("\n", "\n> "),
          ""
        );
      if (!row.ended || row.replied)
        lines.push(
          "**Closing words**",
          "",
          row.quote ? "> " + row.quote.replaceAll("\n", "\n> ") : "_No closing words recorded._",
          ""
        );
      if (row.notes.length) lines.push("**Observations**  ", row.notes.join(". "), "");
      if (row.browserCommands?.length) {
        lines.push(
          "**agent-browser commands**  ",
          row.browserCommands.map((cmd, idx) => `${idx + 1}. \`${cmd}\``).join(" · "),
          ""
        );
      }
      lines.push("**Transcript**  ", row.trace || "No tool calls recorded.", "");
      if (row.shots.length) lines.push(row.shots.map((file) => `[${file}](${file})`).join(" · "));
    }
  }
  await writeFile(path.join(output, "results.md"), lines.join("\n") + "\n");
}

async function bounded(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Discover only the names issued in this run's private temp directory. The CLI
// reads its own config. Never list or close any other agent-browser sessions.
async function browserNames(tmp) {
  const names = new Set();
  for (const dir of await readdir(tmp)) {
    if (!dir.startsWith("deus-agent-browser-cfg-")) continue;
    for (const file of await readdir(path.join(tmp, dir))) {
      if (/^deus-[a-f0-9]{8}-[a-f0-9]{16}\.json$/.test(file))
        names.add(path.basename(file, ".json"));
    }
  }
  return names;
}

// An empty config excludes user settings and works after desktop shutdown.
// Only session info is safe to ask of a daemon started by another version.
async function pinned(ctx, name, ...args) {
  const { stdout } = await run(path.join(bin, "agent-browser-bin"), [...args, "--json"], {
    cwd: ctx.directory,
    timeout: 5000,
    killSignal: "SIGKILL",
    env: {
      ...environment,
      TMPDIR: ctx.tmp,
      AGENT_BROWSER_CONFIG: path.join(ctx.directory, "empty.json"),
      AGENT_BROWSER_SESSION: name,
      AGENT_BROWSER_NO_VERSION_CHECK: "1",
    },
  });
  return JSON.parse(stdout);
}

async function ensureClosed(ctx, names) {
  for (const name of names) {
    const command = async (...args) => {
      const reply = await pinned(ctx, name, ...args);
      assert(reply.success);
      return reply.data;
    };
    if ((await command("session", "info")).active) await command("close");
    assert.equal((await command("session", "info")).active, false);
  }
}

// Never ask ps for the environment. The daemon's name is sometimes only in
// its environment, so match its PID from session info too. Short-lived shell
// clients belong to this isolated one-chat app's process tree.
async function sampleProcesses(ctx, name) {
  const { stdout } = await run("/bin/ps", ["-axww", "-o", "pid=,ppid=,command="], {
    timeout: 2500,
    maxBuffer: 8 * 1024 * 1024,
    env: environment,
  });
  const parents = new Map();
  const candidates = [];
  for (const line of stdout.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!row) continue;
    const [, pid, parent, command] = row;
    parents.set(+pid, +parent);
    if (!command.includes("agent-browser")) continue;
    const exe =
      /^(?:(?:\S*\/)?(?:node|bun|sh|bash)\s+)?((?:\S*\/)?agent-browser(?:-bin|\.js|-(?:darwin|linux)-[\w-]+)?)(?:\s|$)/.exec(
        command
      );
    if (!exe) continue;
    candidates.push({
      pid: +pid,
      file: exe[1],
      named: command.includes(name),
      probe: /\bsession info\b/.test(command),
    });
  }
  for (const { pid, file, named, probe } of candidates) {
    let ancestor = pid;
    while (ancestor > 1 && ancestor !== ctx.appPid) ancestor = parents.get(ancestor);
    const daemon = ctx.daemons.has(pid);
    if (!named && !daemon && ancestor !== ctx.appPid) continue;
    const role = daemon ? "daemon" : probe ? "probe" : "client";
    ctx.processes.set(pid + file, { pid, file, role });
  }
}

async function sessionInfo(ctx, name) {
  const info = await pinned(ctx, name, "session", "info");
  const pid = Number(info.data?.pid);
  if (pid > 1 && Number.isInteger(pid) && !ctx.daemons.has(pid)) {
    ctx.daemons.set(pid, info.data.version);
    // A daemon may change argv[0]. Ask for the executable of its exact PID.
    const file = await run("/bin/ps", ["-ww", "-p", String(pid), "-o", "comm="], {
      timeout: 2000,
      env: environment,
    }).then(
      ({ stdout }) => stdout.trim(),
      () => ""
    );
    if (path.basename(file).startsWith("agent-browser"))
      ctx.processes.set(pid + file, { pid, file, role: "daemon" });
  }
  return info;
}

async function observeProcesses(ctx) {
  try {
    while (ctx.inTurn && !ctx.signal.aborted) {
      ctx.browserName ??= [...(await browserNames(ctx.tmp))][0];
      if (ctx.browserName) {
        if (ctx.opened && !ctx.daemons.size && performance.now() >= ctx.nextProbe) {
          ctx.nextProbe = performance.now() + 1000;
          await sessionInfo(ctx, ctx.browserName);
        }
        await sampleProcesses(ctx, ctx.browserName);
      }
      await sleep(50);
    }
  } catch {
    ctx.notes.push("Browser process sampling interrupted");
  }
}

function browserSummary(ctx) {
  const groups = new Map();
  for (const { pid, file, role } of ctx.processes.values()) {
    const source =
      path.dirname(file) === bin ? "Deus" : path.isAbsolute(file) ? "other" : "unresolved";
    const version = ctx.daemons.get(pid);
    const key = `${role} (${source}) \`${clean(file)}\`${version ? " v" + version : ""}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(pid);
  }
  return (
    [...groups].map(([label, ids]) => label + " · PID " + ids.join(", ")).join(" / ") ||
    "No matching browser process sampled"
  );
}

async function inspectArtifacts(ctx) {
  const worktree = path.join(ctx.project, ".deus", "trial");
  if (ctx.task === "csv") {
    ctx.downloadFiles = await readdir(path.join(worktree, ".context", "downloads")).catch(() => []);
  } else if (ctx.task === "pdf") {
    const pdfPath = path.join(worktree, "summary.pdf");
    try {
      const bytes = await readFile(pdfPath);
      ctx.pdfBytes = bytes.length;
      ctx.revealed = bytes.subarray(0, 4).toString("ascii") === "%PDF" && bytes.length > 1024;
      ctx.answer = String(bytes.length);
    } catch {
      ctx.revealed = false;
    }
  }
}

async function cleanup(ctx) {
  const { backend, sessionId, guard } = ctx;
  if (ctx.inTurn && backend) {
    try {
      const stop = await bounded(backend.write("stopSession", { sessionId }), 6000);
      if (stop.unconfirmed) ctx.notes.push("Turn stop was not confirmed before app shutdown");
    } catch {
      ctx.notes.push("No stop acknowledgement before app shutdown");
    }
  }
  ctx.inTurn = false;
  await ctx.monitor;
  ctx.browser = browserSummary(ctx);
  await inspectArtifacts(ctx);
  if (backend && ctx.start) {
    try {
      await bounded(transcript(ctx), 6000);
    } catch {
      ctx.notes.push("Transcript unavailable from the backend");
    }
  }
  backend?.close();
  const names = await browserNames(ctx.tmp).catch(() => null);
  const app = await ctx.launch?.catch(() => undefined);
  const proc = app?.process();
  if (app) {
    try {
      await bounded(app.close(), 12000);
    } catch {
      if (proc.exitCode === null && !proc.signalCode) proc.kill("SIGKILL");
      ctx.notes.push("Desktop needed forced shutdown");
    }
  }
  // Check both independently, including after a foreground assertion or a crash.
  const checks = await Promise.allSettled([
    guard?.assertNeverFrontmost(proc?.pid),
    names ? ensureClosed(ctx, names) : Promise.reject(new Error("Browser names unavailable")),
  ]);
  if (checks.some((check) => check.status === "rejected")) {
    ctx.notes.push(
      checks[0].status === "rejected"
        ? "Foreground check failed"
        : "Could not verify daemon shutdown"
    );
    shutdown.abort(new Error("Cleanup failure"));
    process.exitCode = 1;
  }
  await rm(ctx.directory, { recursive: true, force: true, maxRetries: 3 });
}

async function attempt(agent, task, index) {
  const directory = await mkdtemp(path.join(base, "run-"));
  const route = `/${task}/${randomUUID()}`;
  const data = path.join(directory, "profile");
  const deadline = AbortSignal.timeout(limit);
  const signal = AbortSignal.any([deadline, shutdown.signal]);
  const ctx = {
    ...agent,
    task,
    signal,
    directory,
    data,
    database: path.join(data, "deus.db"),
    project: path.join(directory, "project"),
    tmp: path.join(directory, "tmp"),
    sessionId: randomUUID(),
    workspaceId: randomUUID(),
    id: `${agent.harness}-${task}-${index}`,
    title:
      {
        form: "Notebook registration",
        members: "Notebook members",
        wall: "Notebook members",
        csv: "Notebook export",
        confirm: "Notebook items",
        pdf: "Notebook summary",
        card: "Notebook checkout",
      }[task] ?? "Notebook",
    address: `http://127.0.0.1:${site.address().port}${route}`,
    cardNumber: "424242424242" + String(randomInt(1000, 10000)),
    answer: String(randomInt(100000, 1000000)),
    revealed: false,
    premature: 0,
    watch:
      task === "form" &&
      !results.some(
        (r) => r.name === agent.name && r.shots.some((s) => s.endsWith("-watching.png"))
      ),
    nextKey: 0,
    nextProbe: 0,
    sent: 0,
    notes: [],
    shots: [],
    daemons: new Map(),
    processes: new Map(),
  };
  console.log(`Starting ${ctx.id}`);
  fixtures.set(route, ctx);
  const started = performance.now();
  try {
    const cancelled = new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    );
    await Promise.race([exercise(ctx), cancelled]);
  } catch (error) {
    ctx.timedOut = deadline.aborted;
    ctx.reason = ctx.timedOut ? "Four-minute limit reached" : clean(error.message).slice(0, 320);
  } finally {
    ctx.seconds = (((ctx.end ?? performance.now()) - (ctx.start ?? started)) / 1000).toFixed(1);
    fixtures.delete(route);
    await cleanup(ctx);
    console.log(ctx.browser);
    score(ctx);
    // Keep only the measurements and words, never the Electron handles or client.
    for (const key of [
      "launch",
      "page",
      "backend",
      "keyboard",
      "observations",
      "signal",
      "guard",
      "monitor",
      "daemons",
      "processes",
    ])
      delete ctx[key];
    results.push(ctx);
    await report();
  }
  console.log(
    `${ctx.id} · ${ctx.skip ?? ctx.model ?? "unavailable"} · ${ctx.seconds}s · ${ctx.notes.length} observations`
  );
  return ctx;
}

await mkdir(output, { recursive: true, mode: 0o700 });
try {
  await new Promise((resolve, reject) => {
    site.once("error", reject);
    site.listen(0, "127.0.0.1", resolve);
  });
  harness: for (const id of selectedAgents) {
    const agent = agents.find((a) => a.harness === id);
    for (const task of selectedTasks) {
      for (let index = 1; index <= tasks[task]; index++) {
        if (shutdown.signal.aborted) break harness;
        const result = await attempt(agent, task, index);
        if (result.skip) continue harness;
      }
    }
  }
} finally {
  site.close();
  site.closeAllConnections();
  await report();
  console.log("Report", path.join(output, "results.md"));
  if (shutdown.signal.aborted) process.exitCode = 1;
}
