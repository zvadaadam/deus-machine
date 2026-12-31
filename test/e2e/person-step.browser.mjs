// A local chat needs GitHub, Linear and Codex. Two windows see each step,
// and the scripted agent gets exactly one reply from each sign-in.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { mock } from "node:test";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";
import { LOOPBACK_WEB_ORIGINS } from "../../shared/web-origins.ts";
import { DEUS_TOOLS_SERVER } from "../../shared/mcp-servers.ts";
import { installScriptedChat } from "./lib/scripted-chat.mjs";
import { connectBackend } from "./lib/operations.mjs";
import { freePort, until } from "./remote-access/stack.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const prompt = "Publish this branch, check the issue tracker and get Codex ready for a review.";
const github = "I signed in to GitHub. Carry on.";
const linear = "I connected Linear. Carry on.";
const codex = "Codex is ready. Carry on.";

if (process.send) await backend();
else await run();

async function backend() {
  const { startProvider } =
    await import("../../apps/backend/test/unit/services/integrations/provider.ts");
  const provider = await startProvider();
  const { CATALOG } = await import("../../shared/integrations/catalog/index.ts");
  CATALOG.apps.find((app) => app.id === "linear").transport.url = provider.base + "/mcp";
  const request = (args) => ({
    call: { server: DEUS_TOOLS_SERVER, tool: "PersonStep", arguments: args },
  });
  await installScriptedChat(async function* ({ input }) {
    if (input === prompt) {
      const result = yield request({ step: "github" });
      assert.match(result.output, /button/);
      yield { say: "Sign in to GitHub so I can publish the branch." };
    } else if (input === github) {
      const result = yield request({ step: "github" });
      assert.match(result.output, /already signed in/);
      // The failure has no sign-in words. Only the app's account can supply the step.
      yield {
        tool: "mcp__linear__list_issues",
        mcp: { server: "linear", tool: "list_issues" },
        error: "Request failed",
      };
      yield { say: "The branch is up. I need Linear to check the issues." };
    } else if (input === linear) {
      const result = yield { call: { server: "linear", tool: "list_issues" } };
      assert.equal(result.output, "[]");
      yield request({ step: "agent", agent: "codex-app-server" });
      yield { say: "Linear has no open issues. Sign in to Codex for the review." };
    } else {
      assert.equal(input, codex);
      const result = yield request({ step: "agent", agent: "codex-app-server" });
      assert.match(result.output, /already signed in/);
      yield { say: "Codex is signed in and ready for the review." };
    }
    yield { end: true };
  });
  const { getServerPort } = await import("../../apps/backend/src/server.ts");
  const { isConnected } = await import("../../apps/backend/src/services/agent/index.ts");
  await until(() => getServerPort() && isConnected(), 45_000, "the scripted agent");
  const { upsertInstallation, createConnection } =
    await import("../../apps/backend/src/services/integrations/store.ts");
  const connection = createConnection({ appId: "linear", kind: "oauth", status: "needs_reauth" });
  upsertInstallation({ kind: "app", itemId: "linear", connectionId: connection.id });
  await standInForCodex();
  process.send(getServerPort());
}

// Substitute only the CLI's status and sign-in. Every client uses the usual socket and actions.
async function standInForCodex() {
  const { getLocalAgents } = await import("../../apps/backend/src/services/agent/service.ts");
  const { publish } = await import("../../apps/backend/src/services/streams.ts");
  const { agentAuthChanges } = await import("../../shared/api/settings.ts");
  const agents = getLocalAgents();
  const status = agents.status.bind(agents);
  const harness = "codex-app-server";
  const method = { id: "web", label: "Web", kind: "browser", credential: "subscription" };
  let auth = { harness, state: "signed_out", methods: [method] };
  let login;
  mock.method(agents, "status", async () => {
    const current = await status("claude-code");
    return {
      auth: [...current.auth, auth],
      clis: [...current.clis, { harness, state: "ready" }],
      logins: login ? [login] : [],
    };
  });
  mock.method(agents, "signIn", async (id, choice) => {
    assert.equal(id, harness);
    assert.equal(choice, method.id);
    login = { harness, loginId: "test", url: "https://example.org/login" };
    publish(agentAuthChanges, {}, { started: login });
    return { login };
  });
  process.once("message", () => {
    login = undefined;
    auth = { ...auth, state: "signed_in", email: "river@example.org" };
    publish(agentAuthChanges, {}, { auth });
  });
}

async function run() {
  const scratch = path.join(root, ".context/tmp");
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "person-step-"));
  const repo = path.join(dir, "project");
  execFileSync("git", ["init", "-qb", "main", repo]);
  execFileSync("git", [
    "-C",
    repo,
    "-c",
    "user.name=Deus",
    "-c",
    "user.email=test@localhost",
    "commit",
    "-qm",
    "First",
    "--allow-empty",
  ]);
  await writeFile(
    path.join(dir, "preferences.json"),
    JSON.stringify({
      onboarding_completed: true,
      remote_access_enabled: false,
      chat_view: "bubbles",
    })
  );
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  await writeFile(
    path.join(bin, "gh"),
    `#!/bin/sh
case "$1 $2" in
  "--version "*) echo 'gh version 2.0';;
  "auth login")
    echo "! First copy your one-time code: AB12-CD34" >&2
    echo "Open this URL to continue in your web browser: https://github.com/login/device" >&2
    while ! test -f "$HOME/signed-in"; do sleep 0.1; done;;
  "auth status")
    test -f "$HOME/signed-in" || exit 1
    echo '{"hosts":{"github.com":[{"active":true,"login":"river","state":"success"}]}}';;
  "api user") echo '{"login":"river"}';;
  *) exit 1;;
esac
`,
    { mode: 0o755 }
  );
  const log = await open(path.join(dir, "backend.log"), "w");
  const child = fork(new URL(import.meta.url), [], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", log.fd, log.fd, "ipc"],
    env: {
      PATH: bin + ":" + process.env.PATH,
      HOME: dir,
      DEUS_BUNDLED_BIN_DIR: bin,
      PORT: "0",
      DEUS_LOCAL_APPS_PORT: "0",
      DATABASE_PATH: path.join(dir, "deus.db"),
      DEUS_USER_DATA_DIR: dir,
      DEUS_VAULT_NO_KEYCHAIN: "1",
      DEUS_WEB_ORIGINS: LOOPBACK_WEB_ORIGINS,
      GIT_CEILING_DIRECTORIES: dir,
      TSX_TSCONFIG_PATH: path.join(root, "apps/backend/tsconfig.json"),
    },
  });
  let vite, browser, client, desktop, phone;
  let passed = false;
  try {
    const [port] = await once(child, "message", { signal: AbortSignal.timeout(45_000) });
    client = await connectBackend("http://127.0.0.1:" + port);
    const project = await client.write("addRepo", { root_path: repo });
    const { workspaceId } = await client.write("createWorkspace", { repository_id: project.id });
    await until(
      async () => (await client.read("workspace", { workspaceId })).state === "ready",
      30_000,
      "the worktree"
    );
    const { id: sessionId } = await client.write("createSession", { workspaceId });
    await client.write("updateSessionTitle", { sessionId, title: "Publish branch" });
    vite = await createServer({
      configFile: path.join(root, "apps/web/vite.config.ts"),
      logLevel: "error",
      cacheDir: path.join(dir, "vite"),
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
    const url = vite.resolvedUrls.local[0] + "s/local/w/" + workspaceId + "?session=" + sessionId;
    browser = await chromium.launch({ headless: true });
    desktop = await browser.newPage({
      viewport: { width: 1370, height: 880 },
      colorScheme: "light",
    });
    phone = await browser.newPage({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      colorScheme: "dark",
    });
    const pages = [desktop, phone];
    for (const page of pages) {
      page.on("pageerror", (error) => console.error(error.message));
      await page
        .context()
        .route("https://github.com/**", (route) => route.fulfill({ body: "Device sign-in" }));
      await page
        .context()
        .route("https://example.org/**", (route) => route.fulfill({ body: "Agent sign-in" }));
      await page.goto(url);
    }
    const composer = desktop.locator("textarea").first();
    await composer.fill(prompt);
    await composer.press("Enter");
    const card = (page, name) => page.getByRole("group", { name, exact: true });
    const signIn = (page) =>
      card(page, "GitHub").getByRole("button", { name: "Sign in", exact: true });
    const shot = async (name) => {
      if (!process.env.DEUS_STEP_SHOTS) return;
      for (const page of pages)
        await page.screenshot({
          path: path.join(
            process.env.DEUS_STEP_SHOTS,
            name + (page === phone ? "-phone" : "") + ".png"
          ),
        });
    };
    for (const page of pages) {
      await page.getByText("Sign in to GitHub so I can publish the branch.").waitFor();
      await signIn(page).waitFor();
    }
    await shot("github");
    await composer.fill("Keep this draft");
    const popup = desktop.context().waitForEvent("page");
    await signIn(desktop).click();
    await card(desktop, "GitHub").getByText("AB12-CD34").waitFor();
    const first = await popup;
    await first.waitForURL("https://github.com/login/device");
    await first.close();
    await card(desktop, "GitHub").getByRole("button", { name: "Open GitHub" }).click();
    await shot("code");
    // The click survives a reload, and a following phone has no send to replay.
    await desktop.reload();
    await signIn(desktop).waitFor();
    await writeFile(path.join(dir, "signed-in"), "yes");
    for (const page of pages) {
      await page.getByText("The branch is up. I need Linear to check the issues.").waitFor();
      await until(
        async () => (await card(page, "GitHub").getByText("Signed in as @river").count()) === 2,
        15_000,
        "both GitHub cards"
      );
      await card(page, "Linear").getByRole("button", { name: "Sign in again" }).waitFor();
    }
    assert.equal(await composer.inputValue(), "Keep this draft");
    await shot("linear");
    await card(desktop, "Linear").getByRole("button", { name: "Sign in again" }).click();
    for (const page of pages) {
      await page.getByText("Linear has no open issues. Sign in to Codex for the review.").waitFor();
      await card(page, "Linear").getByText("Connected", { exact: true }).waitFor();
    }
    await shot("codex");
    await card(phone, "Codex").getByRole("button", { name: "Sign in", exact: true }).tap();
    for (const page of pages)
      await card(page, "Codex").getByRole("button", { name: "Open again" }).waitFor();
    await shot("waiting");
    // This time both windows acted on the same card.
    const reopened = desktop.context().waitForEvent("page");
    await card(desktop, "Codex").getByRole("button", { name: "Open again" }).click();
    await (await reopened).waitForURL("https://example.org/login");
    child.send("finish");
    for (const page of pages) {
      await page.getByText("Codex is signed in and ready for the review.").waitFor();
      assert.equal(
        await card(page, "Codex").getByText("Signed in as river@example.org").count(),
        2
      );
    }
    await shot("done");
    // The CLI signs out and back in elsewhere. Old cards change on return without a new message.
    const last = card(phone, "GitHub").last();
    await rm(path.join(dir, "signed-in"));
    await phone.reload();
    await last.getByRole("button", { name: "Sign in", exact: true }).waitFor();
    await writeFile(path.join(dir, "signed-in"), "yes");
    await phone.reload();
    await last.getByText("Signed in as @river").waitFor();
    await card(phone, "Linear").getByText("Connected", { exact: true }).waitFor();
    const { messages } = await client.read("messages", { sessionId });
    assert.deepEqual(
      messages.filter((m) => m.role === "user").map((m) => m.parts[0].text),
      [prompt, github, linear, codex]
    );
    passed = true;
    console.log("Person step journey passed");
  } finally {
    if (!passed && desktop) {
      await desktop.screenshot({ path: path.join(dir, "desktop.png") }).catch(() => {});
      await phone?.screenshot({ path: path.join(dir, "phone.png") }).catch(() => {});
    }
    await browser?.close();
    client?.close();
    await vite?.close();
    if (child.exitCode === null) {
      child.kill();
      await once(child, "exit");
    }
    await log.close();
    if (passed) await rm(dir, { recursive: true, force: true });
    else console.error("Diagnostics in", dir);
  }
}
