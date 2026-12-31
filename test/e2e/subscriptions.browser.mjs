// Node 22: bunx tsx test/e2e/subscriptions.browser.mjs
// Several logins per agent: added, renamed, made the default and removed in Settings, chosen in
// the composer, and moved to at a usage limit. A scripted engine holds the logins and answers for
// the login folder it is handed. The renderer, socket, registry, queue and turn admission are real.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, open, writeFile } from "node:fs/promises";
import path from "node:path";
import { mock } from "node:test";
import { createUserEchoParts, echoMessageId } from "@zvada/agent-server/protocol/factories";
import Database from "better-sqlite3";
import { chromium } from "playwright";
import { createServer } from "vite";
import { SCHEMA_SQL } from "../../shared/schema.ts";
import { LOOPBACK_WEB_ORIGINS } from "../../shared/web-origins.ts";
import { personText } from "../../apps/backend/test/fixtures/turn-input.ts";
import { connectBackend } from "./lib/operations.mjs";
import { freePort, until } from "./remote-access/stack.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const proof = path.join(root, ".context/proof/subscriptions");
const HOUR = 3_600_000;
const CODEX = "codex-app-server";
const CLAUDE = "claude-code";
const SOL = "gpt-5.6-sol";
const FABLE = "claude-fable-5-2";
const thinking = { levels: ["medium", "high"] };
const MODELS = {
  [CODEX]: [{ id: SOL, label: "GPT-5.6 Sol", harness: CODEX, thinking }],
  [CLAUDE]: [
    { id: FABLE, label: "Fable 5.2", harness: CLAUDE, thinking },
    { id: "claude-opus-5-6", label: "Opus 5.6", harness: CLAUDE, thinking },
  ],
};
const WORK = "01a2bc00-0000-7000-8000-000000000001";
const STUDIO = "01a2bc00-0000-7000-8000-000000000002";

if (process.send) await engine();
else await journey();

async function engine() {
  const { AgentLink } = await import("../../apps/backend/src/services/agent/client.ts");
  const { turnCredential } =
    await import("../../apps/backend/src/services/agent/subscription-engine.ts");
  const now = Date.now();
  const window = (id, usedPercent, hours, label) => ({
    id,
    usedPercent,
    resetsAt: now + hours * HOUR,
    ...(label && { label }),
  });
  // One login per folder, the terminal's own under its harness.
  const logins = {
    [CLAUDE]: {
      email: "sam@studio.test",
      label: "Claude Max",
      windows: [
        window("five_hour", 38, 0.6),
        window("seven_day", 61, 92),
        window("fable:seven_day", 84, 92, "Fable"),
      ],
    },
    [CODEX]: {
      email: "sam@studio.test",
      label: "ChatGPT Pro",
      windows: [window("five_hour", 71, 1.4), window("seven_day", 47, 60)],
    },
    [WORK]: {
      email: "sam@a-rather-long-company-name.test",
      label: "ChatGPT Business",
      windows: [window("five_hour", 22, 3), window("seven_day", 9, 150)],
    },
    [STUDIO]: {
      email: "hello@studio.test",
      label: "Claude Pro",
      windows: [window("five_hour", 4, 4), window("seven_day", 12, 130)],
    },
  };
  const keyOf = (harness, env) => {
    const folder = env?.CLAUDE_CONFIG_DIR ?? env?.CODEX_HOME;
    return folder ? path.basename(folder) : harness;
  };
  const authOf = (harness, env) => {
    const login = logins[keyOf(harness, env)];
    return login
      ? {
          harness,
          state: "signed_in",
          source: "login",
          credential: "subscription",
          email: login.email,
          label: login.label,
          methods: [],
        }
      : { harness, state: "signed_out", methods: [] };
  };
  let deliver;
  let finishSignIn;
  let seq = 0;
  const starts = [];
  function emit({ sessionId, turnId }, type, fields) {
    deliver({
      sessionId,
      seq: ++seq,
      event: { type, sessionId, turnId, timestamp: Date.now(), ...fields },
    });
  }
  mock.method(AgentLink, "open", async ({ onEnvelope }) => {
    deliver = onEnvelope;
    return {
      getAgents: () =>
        Object.keys(MODELS).map((type) => ({ type, capabilities: { images: true } })),
      isConnected: () => true,
      close() {},
      engine: {
        onAuthUpdated: () => () => {},
        onCliProgress: () => () => {},
        listClis: async (harnesses) => harnesses.map((harness) => ({ harness, state: "ready" })),
        authStatus: async ({ harnesses, env }) => harnesses.map((h) => authOf(h, env)),
        authLimits: async ({ harness, env }) => ({
          available: true,
          windows: logins[keyOf(harness, env)].windows,
        }),
        async login(harness, method, { env } = {}) {
          const { promise, resolve, reject } = Promise.withResolvers();
          finishSignIn = () => {
            logins[keyOf(harness, env)] = {
              email: "weekend@studio.test",
              label: "ChatGPT Plus",
              windows: [window("five_hour", 0, 5), window("seven_day", 2, 160)],
            };
            resolve(authOf(harness, env));
          };
          return {
            loginId: "login",
            harness,
            method,
            url: "http://127.0.0.1:9/sign-in",
            expiresAt: Date.now() + HOUR,
            done: promise,
            complete: () => promise,
            cancel: async () => reject(new Error("cancelled")),
          };
        },
        async logout(harness, { env } = {}) {
          delete logins[keyOf(harness, env)];
          return authOf(harness, env);
        },
        listModels: async ({ harness }) => ({
          harness,
          source: "live",
          models: MODELS[harness] ?? [],
        }),
      },
      async startTurn(turn) {
        const { sessionId, turnId } = turn;
        const { harness = turn.harness, model } = turn.config;
        const credential = await turnCredential({ sessionId, turnId, harness, purpose: "turn" });
        starts.push({
          turn,
          login: credential?.folder ? path.basename(credential.folder) : "terminal",
        });
        emit(turn, "turn.started", { execution: { harness, model, thinkingLevel: "medium" } });
        const messageId = echoMessageId(turnId);
        const address = { messageId, outputIndex: 0 };
        emit(turn, "message.started", { ...address, role: "user", origin: turn.origin });
        for (const [partIndex, part] of createUserEchoParts(turn.input, turnId).entries()) {
          emit(turn, "message.part", {
            ...address,
            partIndex,
            part: { ...part, messageId, sessionId },
          });
        }
        emit(turn, "message.ended", { messageId });
        emit(turn, "session.created", { nativeSessionId: `native-${sessionId}`, harness });
      },
    };
  });
  const { getServerPort } = await import("../../apps/backend/src/server.ts");
  await until(() => getServerPort() && deliver);
  process.on("message", ({ type, sessionId, window: id }) => {
    const turn = starts.findLast((entry) => entry.turn.sessionId === sessionId)?.turn;
    if (type === "sign-in") finishSignIn();
    if (type === "end") emit(turn, "turn.ended", { stopReason: "end_turn" });
    if (type === "limit") {
      emit(turn, "session.limits", {
        status: "limited",
        windows: [{ ...window(id, 100, 2), ...(id.startsWith("fable") && { label: "Fable" }) }],
      });
      emit(turn, "turn.ended", {
        stopReason: "error",
        error: { category: "usage_limit", message: "You reached your plan's limit." },
      });
    }
    process.send(
      starts.map(({ turn, login }) => ({
        sessionId: turn.sessionId,
        input: personText(turn.input),
        login,
      }))
    );
  });
  process.send(getServerPort());
}

async function journey() {
  await mkdir(proof, { recursive: true });
  const directory = await mkdtemp(path.join(root, ".context/subscriptions-"));
  const home = path.join(directory, "home");
  const project = path.join(directory, "project");
  await mkdir(home);
  await mkdir(project);
  const git = (...args) => execFileSync("git", args, { cwd: project, stdio: "pipe" });
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Sam",
    "-c",
    "user.email=sam@studio.test",
    "commit",
    "--allow-empty",
    "-m",
    "Start"
  );
  const database = path.join(directory, "deus.db");
  const db = new Database(database);
  db.exec(SCHEMA_SQL);
  db.prepare("INSERT INTO repositories (id, name, root_path) VALUES ('repo', 'Workbench', ?)").run(
    project
  );
  const account = db.prepare("INSERT INTO subscriptions (id, harness, name) VALUES (?, ?, ?)");
  account.run(WORK, CODEX, "Work");
  account.run(STUDIO, CLAUDE, "Studio");
  const workspace = crypto.randomUUID();
  const chats = {
    codex: crypto.randomUUID(),
    older: crypto.randomUUID(),
    fable: crypto.randomUUID(),
  };
  db.prepare(
    "INSERT INTO workspaces (id, repository_id, slug, title, state, current_session_id) VALUES (?, 'repo', 'usage', 'Usage', 'ready', ?)"
  ).run(workspace, chats.codex);
  const chat = db.prepare(
    "INSERT INTO sessions (id, workspace_id, title, agent_harness, agent_session_id, last_user_message_at) VALUES (?, ?, ?, ?, ?, ?)"
  );
  chat.run(chats.codex, workspace, "Codex", CODEX, null, null);
  // It began in the terminal's own Codex folder, before Deus kept subscriptions.
  chat.run(chats.older, workspace, "Older", CODEX, "native-older", "2026-12-01 10:00:00");
  chat.run(chats.fable, workspace, "Fable", CLAUDE, null, null);
  db.close();
  await mkdir(path.join(project, ".deus/usage"), { recursive: true });
  await writeFile(
    path.join(directory, "preferences.json"),
    JSON.stringify({ onboarding_completed: true, remote_access_enabled: false })
  );
  const log = await open(path.join(directory, "backend.log"), "w");
  const child = fork(new URL(import.meta.url), [], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", log.fd, log.fd, "ipc"],
    env: {
      ...process.env,
      // No real login, Git identity or CLI setting of this computer is in reach.
      HOME: home,
      PORT: "0",
      DATABASE_PATH: database,
      DEUS_USER_DATA_DIR: directory,
      DEUS_VAULT_NO_KEYCHAIN: "1",
      DEUS_WEB_ORIGINS: LOOPBACK_WEB_ORIGINS,
      GIT_CEILING_DIRECTORIES: directory,
      TSX_TSCONFIG_PATH: path.join(root, "apps/backend/tsconfig.json"),
    },
  });
  const reply = () =>
    once(child, "message", { signal: AbortSignal.timeout(45_000) }).then(([message]) => message);
  const drive = (command) => {
    const result = reply();
    child.send(command);
    return result;
  };
  let backend, vite, browser;
  try {
    const port = await reply();
    backend = await connectBackend("http://127.0.0.1:" + port);
    vite = await createServer({
      configFile: path.join(root, "apps/web/vite.config.ts"),
      cacheDir: path.join(directory, "vite-cache"),
      logLevel: "error",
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
    const base = vite.resolvedUrls.local[0] + "s/local";
    browser = await chromium.launch();
    async function windowFor(colorScheme, phone = false) {
      const page = await browser.newPage({
        viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 860 },
        deviceScaleFactor: 2,
        isMobile: phone,
        hasTouch: phone,
        locale: "en-GB",
        timezoneId: "UTC",
        colorScheme,
        reducedMotion: "reduce",
      });
      page.setDefaultTimeout(20_000);
      return page;
    }
    const shot = (window, name) =>
      window.screenshot({ path: path.join(proof, name + ".png"), animations: "disabled" });
    const visit = (window, id, space = workspace) =>
      window.goto(`${base}/w/${space}?session=${id}`);
    const chip = (window) => window.getByRole("button", { name: /^Subscription: / });
    const says = (window, words) =>
      until(async () => words.test((await chip(window).getAttribute("aria-label")) ?? ""));
    const lines = (window) => chip(window).locator("[data-usage]");
    const subscriptions = () => backend.read("subscriptions");
    const named = async (name) => (await subscriptions()).find((entry) => entry.name === name);
    const compose = async (window, words) => {
      const box = window.locator('[data-slot="main-content"] textarea').first();
      await box.fill(words);
      await box.press("Enter");
    };
    /** What `read` answers once it has something to say. */
    const eventually = async (read) => {
      let found;
      await until(async () => (found = await read()));
      return found;
    };
    const started = (sessionId, count) =>
      eventually(async () => {
        const mine = (await drive({ type: "starts" })).filter((s) => s.sessionId === sessionId);
        return mine.length === count && mine;
      });
    const page = await windowFor("light");

    // Settings: usage under each agent, and another login added beside the terminal's.
    // The first load also waits for Vite to prepare the app's packages.
    await page.goto(base + "/settings", { timeout: 60_000 });
    await page.getByRole("button", { name: "AI Providers" }).click();
    const codex = page.getByRole("list", { name: "Codex subscriptions" });
    const claude = page.getByRole("list", { name: "Claude Code subscriptions" });
    await claude.getByText("Fable", { exact: true }).waitFor();
    await claude.getByText("84%", { exact: true }).waitFor();
    assert.equal(await codex.getByRole("listitem").count(), 2);
    const popup = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Add subscription" }).nth(1).click();
    await (await popup).close();
    await codex.getByText("Waiting for sign-in…").waitFor();
    await shot(page, "settings-signing-in");
    await drive({ type: "sign-in" });
    const added = codex.getByRole("listitem").filter({ hasText: "weekend@studio.test" });
    await added.waitFor();
    await added.getByRole("button", { name: /options$/ }).click();
    await page.getByRole("menuitem", { name: "Rename" }).click();
    await page.getByRole("textbox", { name: "Subscription name" }).fill("Weekend");
    await page.keyboard.press("Enter");
    await added.getByText("Weekend", { exact: true }).waitFor();
    await added.getByRole("button", { name: "Weekend options" }).click();
    await page.getByRole("menuitem", { name: "Use for new chats" }).click();
    await added.getByText("Default", { exact: true }).waitFor();
    assert.equal(await codex.getByText("Default", { exact: true }).count(), 1);
    await shot(page, "settings");
    const phone = await windowFor("light", true);
    await phone.goto(base + "/settings");
    await phone.getByRole("button", { name: "Open settings menu" }).tap();
    await phone.getByRole("button", { name: "AI Providers" }).tap();
    const weekend = phone.getByRole("button", { name: "Weekend options" });
    await weekend.scrollIntoViewIfNeeded();
    const options = await weekend.boundingBox();
    assert(options.width >= 44 && options.x + options.width <= 390);
    await shot(phone, "settings-phone");

    // Home: a new workspace's first message runs on the login chosen there.
    await page.goto(base);
    await says(page, /This computer/);
    await chip(page).click();
    await page.getByRole("menuitemradio", { name: /^Studio/ }).click();
    await says(page, /Studio/);
    await shot(page, "home");
    await page.locator("textarea").first().fill("Start on the other login.");
    await page.keyboard.press("Enter");
    const [first] = await eventually(async () => {
      const mine = (await drive({ type: "starts" })).filter((s) =>
        s.input.includes("Start on the other login.")
      );
      return mine.length && mine;
    });
    assert.equal(first.login, STUDIO);
    await drive({ type: "end", sessionId: first.sessionId });

    // A chat: choose a login, reach its limit, go on with another in place, once.
    await visit(page, chats.codex);
    await says(page, /Weekend/);
    await chip(page).click();
    await page.getByRole("menuitemradio", { name: /^This computer/ }).click();
    await says(page, /This computer/);
    await compose(page, "Check the workspace changes.");
    assert.equal((await started(chats.codex, 1))[0].login, "terminal");
    await drive({ type: "limit", sessionId: chats.codex, window: "five_hour" });
    const card = page.getByRole("log").getByRole("alert");
    // Weekend has the most room, so it is offered first.
    await card.getByRole("button", { name: "Continue on Weekend" }).waitFor();
    await says(page, /5h 100% used/);
    await shot(page, "limit");
    await card.getByRole("button", { name: "Continue on another subscription" }).click();
    await page.getByRole("menuitem", { name: /^Work/ }).waitFor();
    await shot(page, "limit-menu");
    await page.getByRole("menuitem", { name: /^Work/ }).click();
    const moved = await started(chats.codex, 2);
    assert.deepEqual([moved[1].login, moved[1].input], [WORK, "Continue."]);
    await card.waitFor({ state: "detached" });
    await says(page, /^Subscription: Work/);
    await drive({ type: "end", sessionId: chats.codex });
    await compose(page, "And the tests.");
    assert.equal((await started(chats.codex, 3))[2].login, WORK);
    await drive({ type: "end", sessionId: chats.codex });

    // One that began in the terminal's own folder stays there. Another login opens a new chat.
    await visit(page, chats.older);
    await says(page, /This computer/);
    await chip(page).click();
    const stays = page.getByRole("menuitemradio", { name: /^Work/ });
    await stays.getByText("Open in new chat").waitFor();
    await page.keyboard.press("Escape");

    // Claude on Fable: the week and Fable's own week, both drawn.
    await visit(page, chats.fable);
    await says(page, /Week 61% used.*Fable 84% used/);
    assert.equal(await lines(page).count(), 2);
    await compose(page, "Plan the next step.");
    assert.equal((await started(chats.fable, 1))[0].login, "terminal");
    await chip(page).click();
    await page.getByRole("menuitemradio", { name: /Studio.*Open in new chat/ }).waitFor();
    await shot(page, "fable-menu");
    await page.keyboard.press("Escape");
    await drive({ type: "limit", sessionId: chats.fable, window: "fable:seven_day" });
    await card.getByRole("button", { name: "Continue on Studio" }).waitFor();
    await shot(page, "fable-limit");

    const dark = await windowFor("dark");
    await visit(dark, chats.fable);
    const darkCard = dark.getByRole("log").getByRole("alert");
    await darkCard.getByRole("button", { name: "Continue on Studio" }).waitFor();
    await chip(dark).click();
    await dark.getByRole("menuitemradio", { name: /Studio/ }).waitFor();
    await shot(dark, "fable-dark");

    await visit(phone, chats.fable);
    const phoneCard = phone.getByRole("log").getByRole("alert");
    const go = phoneCard.getByRole("button", { name: "Continue on Studio" });
    await go.waitFor();
    const box = await go.boundingBox();
    assert(box.height >= 44 && box.x >= 0 && box.x + box.width <= 390);
    await chip(phone).tap();
    const row = await phone.getByRole("menuitemradio", { name: /Studio/ }).boundingBox();
    assert(row.x >= 0 && row.x + row.width <= 390);
    await shot(phone, "fable-phone");

    await card.getByRole("button", { name: "Continue on Studio" }).click();
    const taken = await eventually(async () =>
      (await drive({ type: "starts" })).findLast(
        (s) => s.login === STUDIO && s.sessionId !== first.sessionId
      )
    );
    assert.notEqual(taken.sessionId, chats.fable);
    assert(taken.input.includes(`session=${chats.fable}`));
    await says(page, /^Subscription: Studio/);
    assert.equal((await started(chats.fable, 1)).length, 1);
    await shot(page, "fable-new-chat");
    await drive({ type: "end", sessionId: taken.sessionId });

    // Removing: Claude's holds that chat's conversation, so it stays. Codex chats ask for another.
    const refused = await backend.write("removeSubscription", { id: STUDIO }).catch((e) => e);
    assert(refused instanceof Error);
    assert.equal((await named("Studio")).state, "ready");
    await page.goto(base + "/settings");
    await page.getByRole("button", { name: "AI Providers" }).click();
    await codex.getByRole("button", { name: "Work options" }).click();
    await page.getByRole("menuitem", { name: "Remove" }).click();
    await until(async () => !(await named("Work")));
    await visit(page, chats.codex);
    await page.getByText("This chat’s subscription was removed.", { exact: false }).waitFor();
    await shot(page, "removed");
    await chip(page).click();
    await page.getByRole("menuitemradio", { name: /^Weekend/ }).click();
    await compose(page, "Go on with this one.");
    const last = (await started(chats.codex, 4))[3];
    assert.equal(last.login, (await named("Weekend")).id);
    console.log(
      "PASS adding, naming and removing logins, the default, Home, the composer, a limit continued in place and in a new chat; light, dark and phone."
    );
  } catch (error) {
    const [open] = browser?.contexts().at(0)?.pages() ?? [];
    await open?.screenshot({ path: path.join(proof, "failure.png") }).catch(() => {});
    console.error("Backend log:", path.join(directory, "backend.log"));
    throw error;
  } finally {
    await browser?.close();
    await vite?.close();
    backend?.close();
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "exit");
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await stopped;
      clearTimeout(timer);
    }
    await log.close();
  }
}
