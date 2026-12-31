// A local chat needs GitHub, Linear and Gemini. Two windows see each step,
// and the scripted agent gets exactly one reply from each sign-in.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { mock } from "node:test";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { AgentServerClient } from "@zvada/agent-server/client";
import { chromium } from "playwright";
import { createServer } from "vite";
import { LOOPBACK_WEB_ORIGINS } from "../../shared/web-origins.ts";
import { DEUS_TOOLS_SERVER } from "../../shared/mcp-servers.ts";
import { installScriptedChat } from "./lib/scripted-chat.mjs";
import { connectBackend } from "./lib/operations.mjs";
import { freePort, until } from "./remote-access/stack.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const prompt = "Publish this branch, check the issue tracker and get Gemini ready for a review.";
const github = "I signed in to GitHub. Carry on.";
const linear = "I connected Linear. Carry on.";
const gemini = "Gemini is ready. Carry on.";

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
  standInForGemini();
  let published = false;
  await installScriptedChat(async function* ({ input }) {
    if (input === prompt) {
      const result = yield request({ step: "github" });
      assert.match(result.output, /button/);
      yield { say: "Sign in to GitHub so I can publish the branch." };
    } else if (input === github && !published) {
      published = true;
      // The failed call alone cannot add a card.
      yield {
        tool: "mcp__linear__list_issues",
        mcp: { server: "linear", tool: "list_issues" },
        error: "Request failed",
      };
      yield request({ step: "app", app: "linear" });
      yield { say: "The branch is up. I need Linear to check the issues." };
    } else if (input === linear) {
      const result = yield { call: { server: "linear", tool: "list_issues" } };
      assert.equal(result.output, "[]");
      yield request({ step: "agent", agent: "gemini" });
      yield { say: "Linear has no open issues. Sign in to Gemini for the review." };
    } else if (input === gemini) {
      const result = yield request({ step: "github" });
      assert.match(result.output, /already signed in/);
      yield { say: "Gemini is signed in and ready for the review." };
    } else {
      assert.equal(input, github);
      yield { say: "GitHub is ready again." };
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
  process.send(getServerPort());
}

// The engine reports a sign-in with a code. LocalAgents handles it as in the app.
function standInForGemini() {
  const client = AgentServerClient.prototype;
  const harness = "gemini";
  const method = { id: "web", label: "Web", kind: "browser", credential: "subscription" };
  let auth = { harness, state: "signed_out", methods: [method] };
  let update;
  mock.method(client, "onAuthUpdated", (listener) => {
    update = listener;
    return () => {};
  });
  mock.method(client, "authStatus", async () => [auth]);
  mock.method(client, "listClis", async () => [{ harness, state: "ready" }]);
  mock.method(client, "login", async (id, choice) => {
    assert.equal(id, harness);
    assert.equal(choice, method.id);
    const { promise, resolve } = Promise.withResolvers();
    return {
      harness,
      loginId: "test",
      codeUrl: "https://example.org/login",
      done: promise,
      async complete(code) {
        assert.equal(code, "fixture");
        auth = { ...auth, state: "signed_in", email: "river@example.org" };
        update({ auth, login: { loginId: "test", outcome: "succeeded" } });
        resolve(auth);
        return auth;
      },
    };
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
      experimental_customize: true,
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
  "--version ") exit 0;;
  "auth login")
    echo start >> "$HOME/login-count"
    echo "! First copy your one-time code: AB12-CD34" >&2
    echo "Open this URL to continue in your web browser: https://github.com/login/device" >&2
    while ! test -f "$HOME/signed-in"; do sleep 0.1; done;;
  "auth status")
    test -f "$HOME/signed-in" || { echo '{"hosts":{}}'; exit 0; }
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
    // Neither window can send the reply. Wait for it before reopening either one.
    await Promise.all(pages.map((page) => page.goto("about:blank")));
    await writeFile(path.join(dir, "signed-in"), "yes");
    const replies = async () =>
      (await client.read("messages", { sessionId })).messages
        .filter((m) => m.role === "user")
        .map((m) => m.parts[0].text);
    await until(
      async () => (await replies()).includes(github),
      20_000,
      "reply with both windows gone"
    );
    for (const page of pages) {
      await page.goto(url);
      await page.getByText("The branch is up. I need Linear to check the issues.").waitFor();
      await card(page, "GitHub").getByText("Signed in as @river").waitFor();
      await card(page, "Linear").getByRole("button", { name: "Sign in again" }).waitFor();
    }
    assert.equal(await composer.inputValue(), "Keep this draft");
    await shot("linear");
    // Close the first page before consent. Open again must reuse the same authorization.
    const visits = [];
    await desktop.context().route(
      (url) => url.pathname === "/authorize",
      (route) => {
        visits.push(route.request().url());
        return visits.length === 1 ? route.fulfill({ body: "Consent" }) : route.continue();
      }
    );
    const consent = desktop.context().waitForEvent("page");
    await card(desktop, "Linear").getByRole("button", { name: "Sign in again" }).click();
    const pending = await consent;
    await pending.getByText("Consent").waitFor();
    await pending.close();
    await card(desktop, "Linear").getByRole("button", { name: "Open again" }).click();
    for (const page of pages) {
      await page
        .getByText("Linear has no open issues. Sign in to Gemini for the review.")
        .waitFor();
      await card(page, "Linear").getByText("Connected", { exact: true }).waitFor();
    }
    assert.equal(visits.length, 2);
    assert.equal(visits[1], visits[0]);
    await shot("gemini");
    await card(phone, "Gemini").getByRole("button", { name: "Sign in", exact: true }).tap();
    for (const page of pages)
      await card(page, "Gemini").getByRole("button", { name: "Open again" }).waitFor();
    await shot("waiting");
    // This time both windows acted on the same card.
    const reopened = desktop.context().waitForEvent("page");
    await card(desktop, "Gemini").getByRole("button", { name: "Open again" }).click();
    await (await reopened).waitForURL("https://example.org/login");
    const code = desktop.getByPlaceholder("Paste the code the sign-in page shows");
    await code.fill("fixture");
    await desktop
      .locator("form")
      .filter({ has: code })
      .getByRole("button", { name: "Continue" })
      .click();
    for (const page of pages) {
      await page.getByText("Gemini is signed in and ready for the review.").waitFor();
      await card(page, "Gemini").getByText("Signed in as river@example.org").waitFor();
    }
    await shot("done");
    // The last card is stale when clicked. Only the backend knows the terminal signed back in.
    const last = card(phone, "GitHub").last();
    await rm(path.join(dir, "signed-in"));
    await phone.reload();
    const stale = last.getByRole("button", { name: "Sign in", exact: true });
    await stale.waitFor();
    await writeFile(path.join(dir, "signed-in"), "yes");
    await stale.tap();
    await phone.getByText("GitHub is ready again.").waitFor();
    await last.getByText("Signed in as @river").waitFor();
    assert.equal(await readFile(path.join(dir, "login-count"), "utf8"), "start\n");
    assert.deepEqual(await replies(), [prompt, github, linear, gemini, github]);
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
