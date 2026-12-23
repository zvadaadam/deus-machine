/* global getComputedStyle */
// Terminals belong to the backend: the real backend, shells and web app, in headless Chromium.
// Run: node --import tsx test/e2e/terminals.browser.mjs (Node SQLite ABI).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "vite";
import { connectBackend } from "./lib/operations.mjs";
import { createStack, freePort, pause, until } from "./remote-access/stack.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const evidence = path.join(root, ".context/terminals");
await mkdir(evidence, { recursive: true });
const directory = await mkdtemp(path.join(evidence, "run-"));
const stack = createStack({ root, directory });
const fullScreen = path.join(root, "test/e2e/fixtures/full-screen.mjs");
/** Prints its process id, then a numbered line ten times a second. */
const counter = `sh -c 'echo pid=$$; i=0; while :; do i=$((i+1)); echo tick $i; sleep 0.1; done'`;
const workspaces = [];
let backend, server, browser, baseUrl;
const errors = [];

before(async () => {
  await writeFile(
    path.join(directory, "preferences.json"),
    JSON.stringify({ onboarding_completed: true, remote_access_enabled: false })
  );
  const host = await stack.host({
    name: "backend",
    database: path.join(directory, "deus.db"),
    dir: directory,
    env: {
      DEUS_USER_DATA_DIR: directory,
      // A bare shell: neither its prompt nor its start depends on the person's own setup.
      SHELL: "/bin/bash",
      HOME: directory,
      BASH_SILENCE_DEPRECATION_WARNING: "1",
    },
  });
  backend = await connectBackend(host.url);

  const repo = path.join(directory, "project");
  await mkdir(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-b", "main");
  const who = ["-c", "user.name=Test", "-c", "user.email=test@example.test"];
  git(...who, "commit", "--allow-empty", "-m", "init");
  const { id } = await backend.write("addRepo", { root_path: repo });
  // One after another: git can refuse a worktree while another is being added to the same project.
  for (let number = 1; number <= 12; number++) {
    const { workspaceId } = await backend.write("createWorkspace", {
      repository_id: id,
      pr_title: `Workspace ${number}`,
      source_branch: "main",
    });
    const ready = async () => (await backend.read("workspace", { workspaceId })).state === "ready";
    await until(ready, 30_000, `workspace ${number}`);
    workspaces.push(workspaceId);
  }

  server = await createServer({
    configFile: path.join(root, "apps/web/vite.config.ts"),
    cacheDir: path.join(directory, "vite-cache"),
    logLevel: "error",
    define: { "import.meta.env.VITE_BACKEND_PORT": JSON.stringify(new URL(host.url).port) },
    server: { host: "127.0.0.1", port: await freePort(), fs: { allow: [root] } },
  });
  await server.listen();
  baseUrl = `${server.resolvedUrls.local[0]}s/local`;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await server?.close();
  backend?.close();
  await stack.close();
});

/** A window of its own, whose connection the test can drop, or hold back once the list is due. */
async function openWindow(t, width = 1440) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.setDefaultNavigationTimeout(90_000);
  page.on("pageerror", (error) => errors.push(error.stack));
  page.connections = 0;
  await page.routeWebSocket(/\/ws$/, (socket) => {
    page.connections++;
    const host = socket.connectToServer();
    page.dropConnection = () => socket.close({ code: 1012, reason: "Dropped by the test" });
    const lists = new Set();
    let held;
    socket.onMessage((message) => {
      const { id, resource } = JSON.parse(message);
      if (resource === "terminals") lists.add(id);
      host.send(message);
    });
    // What comes after the list waits behind it, as it would on one slow connection.
    host.onMessage((message) => {
      if (page.holdsList && lists.has(JSON.parse(message).id)) held ??= [];
      if (held) held.push(message);
      else socket.send(message);
    });
    page.release = () => {
      const count = held.length;
      page.holdsList = false;
      for (const message of held) socket.send(message);
      held = undefined;
      return count;
    };
  });
  return page;
}

const openWorkspace = (page, index) => page.goto(`${baseUrl}/w/${workspaces[index]}`);
const strip = (page) => page.getByRole("tablist", { name: "Workspace tabs" });
const tab = (page, name) => strip(page).getByRole("tab", { name, exact: true });
const tabNames = (page) =>
  strip(page)
    .getByRole("tab")
    .evaluateAll((tabs) => tabs.map((each) => each.getAttribute("aria-label")));

async function openTool(page, name) {
  const launcher = page.locator('[data-slot="new-tab-view"]');
  await strip(page).waitFor();
  if (!(await launcher.isVisible()))
    await page.getByRole("button", { name: "New tab", exact: true }).click();
  await launcher.getByRole("button", { name, exact: true }).click();
}

const PROMPT = /\$$/m;

/** The workspace's first terminal, its shell ready for a command. */
async function openTerminal(page, index) {
  await openWorkspace(page, index);
  await openTool(page, "Terminal");
  await tab(page, "Terminal 1").waitFor();
  await shows(page, PROMPT);
}

async function type(page, text) {
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type(text);
}

/** The rows on screen, as text. */
const screen = (page) =>
  page
    .locator(".xterm-rows > div")
    .evaluateAll((rows) => rows.map((row) => row.textContent.trimEnd()));
/** The rows on screen, each run of cells with its colours and style. */
const drawn = (page) =>
  page.locator(".xterm-rows > div").evaluateAll((rows) =>
    rows.map((row) =>
      Array.from(row.children, (cells) => {
        const { color, backgroundColor, fontWeight, fontStyle } = getComputedStyle(cells);
        return [cells.textContent, color, backgroundColor, fontWeight, fontStyle].join(" ");
      })
    )
  );
async function shows(page, pattern) {
  let text;
  const seen = async () => pattern.test((text = (await screen(page)).join("\n")));
  await until(seen, 20_000).catch(() =>
    assert.fail(`${pattern} never showed. On screen:\n${text}`)
  );
}

const ticksOn = async (page) =>
  (await screen(page)).flatMap((row) => /^tick (\d+)/.exec(row)?.[1] ?? []).map(Number);
const latestTick = async (page) => (await ticksOn(page)).at(-1) ?? 0;
const pidOn = async (page) => Number(/pid=(\d+)/.exec((await screen(page)).join("\n"))[1]);

/** Read the whole terminal from its first line, page by page: every number once and in order. */
async function countsWithoutGap(page) {
  const viewport = page.locator(".xterm-viewport");
  let next = 1;
  for (let top = 0; ; ) {
    let ticks;
    const reached = async () => {
      await viewport.evaluate((element, y) => (element.scrollTop = y), top);
      await pause(100);
      ticks = await ticksOn(page);
      return ticks[0] <= next;
    };
    // More than once: a line printed in the same moment takes xterm back to the end.
    await until(reached, 5_000, `line ${next}, which is missing`);
    assert.deepEqual(
      ticks,
      ticks.map((_, index) => ticks[0] + index),
      "the lines on one screen follow each other"
    );
    next = ticks.at(-1) + 1;
    const { scrollTop, clientHeight, scrollHeight } = await viewport.evaluate((element) => ({
      scrollTop: element.scrollTop,
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
    }));
    if (scrollTop + clientHeight >= scrollHeight - 1) return next - 1;
    top = scrollTop + clientHeight / 2;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const ended = (pid) => until(() => !isAlive(pid), 10_000, `process ${pid} to end`);

test("a terminal runs on while its window is away", async (t) => {
  const page = await openWindow(t);
  await openTerminal(page, 0);
  await type(page, `${counter}\n`);
  await shows(page, /tick 5\b/);
  const pid = await pidOn(page);

  await t.test("a reload finds it still printing, with the earlier lines", async () => {
    const before = await latestTick(page);
    await page.reload();
    await shows(page, new RegExp(`tick ${before + 20}\\b`));
    assert.deepEqual(await tabNames(page), ["Terminal 1"]);
    assert((await countsWithoutGap(page)) > before);
    assert(isAlive(pid));
  });

  await t.test("a dropped connection loses and doubles nothing", async () => {
    const before = await latestTick(page);
    const { connections } = page;
    page.dropConnection();
    await shows(page, new RegExp(`tick ${before + 40}\\b`));
    assert(page.connections > connections, "the window connected again");
    await countsWithoutGap(page);
    assert(isAlive(pid));
  });

  await t.test("six other workspaces later it is the same terminal", async () => {
    const before = await latestTick(page);
    for (let index = 1; index <= 6; index++) {
      await page.locator(`[data-workspace-id="${workspaces[index]}"]`).click();
      await page.waitForURL(new RegExp(workspaces[index]));
      await openTool(page, "Terminal");
      await shows(page, PROMPT);
    }
    assert(isAlive(pid));
    await page.locator(`[data-workspace-id="${workspaces[0]}"]`).click();
    await shows(page, new RegExp(`tick ${before + 20}\\b`));
    await countsWithoutGap(page);
    assert(isAlive(pid));
  });

  await t.test("closing its tab ends its process, in every window", async () => {
    const other = await openWindow(t);
    await openWorkspace(other, 0);
    await tab(other, "Terminal 1").waitFor();
    await tab(page, "Terminal 1").hover();
    await page.getByRole("button", { name: "Close Terminal 1", exact: true }).click();
    await ended(pid);
    await tab(page, "Terminal 1").waitFor({ state: "detached" });
    await tab(other, "Terminal 1").waitFor({ state: "detached" });
    assert.deepEqual(await backend.read("terminals", { workspaceId: workspaces[0] }), []);
  });
});

test("a full-screen program looks the same however a window comes to it", async (t) => {
  const page = await openWindow(t);
  await openTerminal(page, 7);
  await type(page, `exec '${process.execPath}' '${fullScreen}'\n`);
  await shows(page, /resized 0 key none/);
  const painted = await drawn(page);

  await t.test("after another tab", async () => {
    await openTool(page, "Files");
    await page.locator(".xterm").waitFor({ state: "detached" });
    await tab(page, "Terminal 1").click();
    await shows(page, /resized 0 key none/);
    assert.deepEqual(await drawn(page), painted);
  });

  await t.test("after a reload", async () => {
    await page.reload();
    await shows(page, /resized 0 key none/);
    assert.deepEqual(await drawn(page), painted);
    await page.screenshot({ path: path.join(evidence, "full-screen-after-reload.png") });
  });

  await t.test("in a second window, where typing shows in both", async () => {
    const narrow = await openWindow(t, 1000);
    await openWorkspace(narrow, 7);
    await tab(narrow, "Terminal 1").click();
    await shows(narrow, /resized 1 key none/);
    // The window the person comes to sets the size.
    await type(page, "a");
    await shows(narrow, /resized 2 key "a"/);
    await type(narrow, "b");
    await shows(page, /resized 3 key "b"/);

    // Each question has one answer, though two windows show the terminal. And both have shown it for
    // a while: neither has answered the other's size with its own.
    await type(page, "?");
    await shows(page, /answers 1\+1\+1/);
    await pause(1_000);
    assert.match((await screen(page)).join("\n"), /resized 3 key "\?" answers 1\+1\+1/);
    assert.deepEqual(await drawn(page), await drawn(narrow));

    // So does the window whose pane changes.
    await page.setViewportSize({ width: 1300, height: 900 });
    await shows(narrow, /resized 4 /);
    await pause(1_000);
    assert.match((await screen(page)).join("\n"), /resized 4 /);
  });
});

test("archiving a workspace ends its terminals", async (t) => {
  const page = await openWindow(t);
  await openTerminal(page, 8);
  await type(page, `${counter}\n`);
  await shows(page, /tick 3\b/);
  const pid = await pidOn(page);
  await backend.write("archiveWorkspace", { workspaceId: workspaces[8] });
  await ended(pid);
});

test("a shell that exits leaves its words, and Enter starts another", async (t) => {
  const page = await openWindow(t);
  await openTerminal(page, 9);
  await type(page, 'echo "last" words; exit\n');
  await shows(page, /last words\s[^]*Session ended — press Enter to restart/);
  await page.reload();
  await shows(page, /last words\s[^]*Session ended — press Enter to restart/);
  await type(page, "\n");
  await shows(page, /^\S+\$\s*$/);
});

test("a restored tab closes its terminal before the window has heard which there are", async (t) => {
  const page = await openWindow(t);
  await openTerminal(page, 10);
  await type(page, `${counter}\n`);
  await shows(page, /tick 3\b/);
  const pid = await pidOn(page);
  page.holdsList = true;
  await page.reload();
  await tab(page, "Terminal").hover();
  await page.getByRole("button", { name: "Close Terminal", exact: true }).click();
  await ended(pid);
  assert(page.release() > 0, "the list was held back");
  await pause(1_000);
  assert.deepEqual(await tabNames(page), ["New tab"]);
  assert.deepEqual(await backend.read("terminals", { workspaceId: workspaces[10] }), []);
});

test("a line as wide as the terminal is drawn to its end", async (t) => {
  const page = await openWindow(t);
  await openTerminal(page, 11);
  await type(page, "clear; printf %${COLUMNS}s | tr ' ' x\n");
  await shows(page, /^x{40,}$/m);
  const cut = await page
    .locator(".xterm-rows > div", { hasText: /^x+$/ })
    .evaluate(
      (row) => row.lastChild.getBoundingClientRect().right - row.getBoundingClientRect().right
    );
  assert(cut < 1, `${cut} pixels of the line are cut off`);
});

test("no window reported an error", () => {
  assert.deepEqual(errors, []);
});
