/* global document */
// Node 22: node --import tsx test/e2e/artifacts.browser.mjs
// End-to-end journey for Interactive HTML Artifacts:
//   1. Scripted agent runs ListArtifactTemplates + PublishArtifact (v1 & v2)
//   2. Inline <artifact> card breaks out of chat bubbles & stays visible outside "Worked"
//   3. `import { artifact } from "deus"` loads data.json inside double-sandboxed ArtifactFrame
//   4. ArtifactViewerModal switches v2 -> v1 -> v2
//   5. Comment Mode Shift+click multi-select -> Comment (2) -> composer chip -> sent pill
//   6. A page that throws: its card counts the error, and Fix puts it in the chat's draft
//   7. The mobile gallery returns to the active chat with its draft intact
//   8. Settings -> Artifacts lists all built-ins, creates custom template, & @-mentions it
//   9. Board fixes and comments stay in the originating channel or thread
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { chromium } from "playwright";
import { createServer } from "vite";
import { BUILTIN_ARTIFACT_TEMPLATES } from "../../apps/backend/src/services/artifacts/builtin-templates/manifest.generated.ts";
import { buildPreparedArtifactHtml } from "../../shared/artifacts/srcdoc.ts";
import { fallbackArtifactTheme } from "../../shared/artifacts/theme.ts";
import { DEUS_TOOLS_SERVER } from "../../shared/mcp-servers.ts";
import { SCHEMA_SQL } from "../../shared/schema.ts";
import { LOOPBACK_WEB_ORIGINS } from "../../shared/web-origins.ts";
import { installScriptedChat } from "./lib/scripted-chat.mjs";
import { freePort, until } from "./remote-access/stack.mjs";

const root = path.resolve(import.meta.dirname, "../..");

const METRICS_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="deus-embed-aspect" content="16:9" />
  <title>Release Metrics</title>
  <style>
    body { margin: 0; padding: 24px; font-family: var(--font-sans); background: var(--background); color: var(--foreground); }
    .cards { display: grid; grid-template-columns: repeat(2, 1fr); gap: 16px; margin-top: 16px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 20px; }
    .label { font-size: 12px; color: var(--muted-foreground); }
    .val { font-size: 28px; font-weight: 700; margin-top: 6px; }
  </style>
</head>
<body>
  <h1 id="heading">Release Metrics</h1>
  <div class="cards">
    <div class="card" id="metric-pass">
      <div class="label">Checks Passing</div>
      <div class="val" id="pass-val">...</div>
    </div>
    <div class="card" id="metric-latency">
      <div class="label">P50 Latency</div>
      <div class="val" id="latency-val">...</div>
    </div>
  </div>
  <script type="module">
    import { artifact } from "deus";
    const { data } = await artifact.data();
    if (data) {
      document.getElementById("heading").textContent = data.heading;
      document.getElementById("pass-val").textContent = data.passing;
      document.getElementById("latency-val").textContent = data.latency;
    }
  </script>
</body>
</html>`;

// Reads the data it has none of: `data` is null, so the page throws as it loads.
const BROKEN_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Broken Chart</title></head>
<body>
  <div id="chart"></div>
  <script type="module">
    import { artifact } from "deus";
    const { data } = await artifact.data();
    document.getElementById("chart").textContent = data.series.join(", ");
  </script>
</body>
</html>`;

if (process.send) await backendFixture();
else await run();

async function backendFixture() {
  const call = (tool, args) => ({ call: { server: DEUS_TOOLS_SERVER, tool, arguments: args } });
  let metricsV1Embed = "";

  async function* turn({ input }) {
    const workspaceDir = process.env.DEUS_E2E_WORKSPACE_DIR;
    const prompt =
      typeof input === "string"
        ? input
        : Array.isArray(input)
          ? input
              .filter((p) => p && p.type === "text" && typeof p.text === "string")
              .map((p) => p.text)
              .join("\n")
          : "";
    if (prompt.includes("Build release metrics")) {
      const listRes = yield call("ListArtifactTemplates", {});
      assert.match(listRes.output, /diagram/);
      assert.match(listRes.output, /slideshow/);

      const artifactDir = path.join(workspaceDir, ".context/artifacts/release-metrics");
      await mkdir(artifactDir, { recursive: true });
      await writeFile(path.join(artifactDir, "index.html"), METRICS_HTML, "utf8");
      await writeFile(
        path.join(artifactDir, "data.json"),
        JSON.stringify({ heading: "Release Metrics v1", passing: "40 / 42", latency: "38ms" }),
        "utf8"
      );
      const pub1 = yield call("PublishArtifact", { directory: "release-metrics" });
      const parsed1 = JSON.parse(pub1.output);
      assert.equal(parsed1.version, 1);
      assert.deepEqual(parsed1.warnings, []);
      metricsV1Embed = parsed1.embed;

      await writeFile(
        path.join(artifactDir, "data.json"),
        JSON.stringify({ heading: "Release Metrics v2", passing: "42 / 42", latency: "24ms" }),
        "utf8"
      );
      const pub2 = yield call("PublishArtifact", { directory: "release-metrics" });
      const parsed2 = JSON.parse(pub2.output);
      assert.equal(parsed2.version, 2);
      assert.equal(parsed2.id, parsed1.id);
      assert.match(parsed2.embed, /^<artifact id="[0-9a-f-]+" version="2"><\/artifact>$/i);

      yield {
        say: `Here is the live release metrics widget:\n\n${parsed2.embed}\n\nAll 42 checks are now green.`,
      };
    } else if (prompt.includes("Tighten spacing")) {
      const brokenDir = path.join(workspaceDir, ".context/artifacts/broken-chart");
      await mkdir(brokenDir, { recursive: true });
      await writeFile(path.join(brokenDir, "index.html"), BROKEN_HTML, "utf8");
      const broken = JSON.parse(
        (yield call("PublishArtifact", { directory: "broken-chart" })).output
      );
      yield {
        say: `Updated spacing and added p99 latency.\n\n${metricsV1Embed}\n\n${broken.embed}`,
      };
    }
    yield { end: true };
  }

  await installScriptedChat(turn);
  const { getServerPort } = await import("../../apps/backend/src/server.ts");
  const { isConnected } = await import("../../apps/backend/src/services/agent/index.ts");
  await until(() => getServerPort() && isConnected(), 45_000, "the scripted engine");
  process.send(getServerPort());
}

// Exercise the examples in the same nested sandbox as the web viewer.
async function checkTemplateInteractions(browser) {
  const page = await browser.newPage({ viewport: { width: 360, height: 740 }, hasTouch: true });
  page.setDefaultTimeout(5000);
  const example = async (id) => {
    const { html } = BUILTIN_ARTIFACT_TEMPLATES.find((t) => t.id === id);
    const srcdoc = buildPreparedArtifactHtml({
      html,
      title: id,
      theme: fallbackArtifactTheme("light"),
      interactive: true,
      forSrcDoc: true,
      thumbnail: false,
      disableScripts: false,
    });
    await page.setContent(
      '<body style="margin:0"><iframe sandbox="allow-scripts" style="border:0;width:100vw;height:100dvh"></iframe></body>'
    );
    await page.locator("iframe").evaluate((frame, source) => {
      frame.srcdoc = source;
    }, srcdoc);
    const inner = page.frameLocator("iframe").frameLocator("#deus-artifact");
    const title = inner.getByRole("heading", { level: 1 });
    await title.waitFor();
    assert.ok(
      await title.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth
      ),
      id + " overflows on mobile"
    );
    return inner;
  };
  const split = await example("before-after");
  await split.getByRole("button", { name: "After", exact: true }).tap();
  const slider = split.getByRole("slider");
  assert.equal(await slider.inputValue(), "0");
  await slider.press("ArrowRight");
  assert.equal(await slider.getAttribute("aria-valuetext"), "1% before, 99% after");
  await page.setViewportSize({ width: 360, height: 202 });
  assert.ok(
    await split.locator("p").evaluate((caption) => {
      return caption.getBoundingClientRect().bottom <= document.documentElement.clientHeight;
    }),
    "The 16:9 chat preview should show the caption without scrolling"
  );
  await page.setViewportSize({ width: 360, height: 740 });

  const tour = await example("walkthrough");
  await tour.getByRole("button", { name: "Next step" }).tap();
  await tour.getByText("Describe the change").waitFor();
  await tour.getByRole("button", { name: "Next step" }).press("ArrowRight");
  await tour.getByText("Review the draft").waitFor();

  const catalog = await example("catalog");
  await catalog.getByRole("combobox").selectOption("Type");
  await catalog.getByRole("searchbox").fill("path");
  assert.equal(await catalog.locator("details:visible").count(), 1);
  await catalog.getByText("Monospace", { exact: true }).tap();
  await catalog.getByText("var(--font-mono)", { exact: true }).waitFor();
  await catalog.getByRole("searchbox").fill("nothing matches");
  await catalog.getByRole("button", { name: "Clear filters" }).tap();
  assert.equal(await catalog.locator("details:visible").count(), 6);

  const timeline = await example("timeline");
  await timeline.getByRole("button", { name: /^Web,/ }).tap();
  await timeline.getByText("4–12 min · 8 min total").waitFor();
  await page.close();
}

async function run() {
  const dir = await mkdtemp(path.join(tmpdir(), "deus-artifacts-e2e-"));
  const repo = path.join(dir, "project");
  const workspaceDir = path.join(repo, ".deus/metrics-ws");
  await mkdir(repo, { recursive: true });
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
    "Initial commit",
  ]);
  await mkdir(path.dirname(workspaceDir), { recursive: true });
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "metrics-ws", workspaceDir]);

  const database = path.join(dir, "deus.db");
  const workspaceId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const db = new Database(database);
  db.exec(SCHEMA_SQL);
  db.prepare(
    "INSERT INTO repositories (id, name, root_path, git_default_branch) VALUES ('repo-1', 'Metrics Repo', ?, 'main')"
  ).run(repo);
  db.prepare(
    "INSERT INTO workspaces (id, repository_id, slug, title, state, current_session_id, git_branch) VALUES (?, 'repo-1', 'metrics-ws', 'Metrics Workspace', 'ready', ?, 'metrics-ws')"
  ).run(workspaceId, sessionId);
  db.prepare(
    "INSERT INTO sessions (id, workspace_id, title, agent_harness) VALUES (?, ?, 'Artifacts QA', 'claude-code')"
  ).run(sessionId, workspaceId);
  db.close();

  await writeFile(
    path.join(dir, "preferences.json"),
    JSON.stringify({
      onboarding_completed: true,
      coordinator_workspaces: true,
      remote_access_enabled: false,
      chat_view: "bubbles",
    })
  );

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
      DEUS_E2E_WORKSPACE_DIR: workspaceDir,
      DEUS_VAULT_NO_KEYCHAIN: "1",
      DEUS_WEB_ORIGINS: LOOPBACK_WEB_ORIGINS,
      DEUS_GITHUB_API_URL: "http://127.0.0.1:1",
      GIT_CEILING_DIRECTORIES: dir,
      AGENT_ALLOW_AGENTLESS: "0",
      TSX_TSCONFIG_PATH: path.join(root, "apps/backend/tsconfig.json"),
    },
  });

  let vite;
  let browser;
  let passed = false;
  try {
    const [port] = await once(child, "message", { signal: AbortSignal.timeout(45_000) });
    vite = await createServer({
      configFile: path.join(root, "apps/web/vite.config.ts"),
      logLevel: "error",
      cacheDir: path.join(root, ".context/tmp/artifacts-e2e-vite"),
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
    await checkTemplateInteractions(browser);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: "dark",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);

    await page.goto(`${base}s/local/w/${workspaceId}?session=${sessionId}`);

    // 1. Trigger scripted agent turn that calls ListArtifactTemplates + PublishArtifact v1 & v2
    const composer = page.locator("textarea").first();
    await composer.waitFor();
    await composer.fill("Build release metrics");
    await composer.press("Enter");

    // Wait for assistant prose after embed & artifact card button
    await page.getByText("All 42 checks are now green.").waitFor();
    const embedCard = page.locator('[data-no-thread-open="true"]').filter({
      hasText: "Release Metrics",
    });
    await embedCard.waitFor();

    // 2. Assert bubble breakout: artifact card is NOT inside `.bg-agent-bubble`, while prose is.
    const breakout = await page.evaluate(() => {
      const card = document.querySelector('[data-no-thread-open="true"]');
      const bubbles = Array.from(document.querySelectorAll(".bg-agent-bubble")).map((el) =>
        el.textContent?.trim()
      );
      return {
        cardInsideBubble: Boolean(card?.closest(".bg-agent-bubble")),
        bubbleTexts: bubbles,
      };
    });
    assert.equal(breakout.cardInsideBubble, false, "Artifact card must pop outside chat bubble");
    assert.ok(
      breakout.bubbleTexts.some((t) => t?.includes("Here is the live release metrics widget:")),
      `Expected leading prose bubble, got ${JSON.stringify(breakout.bubbleTexts)}`
    );
    assert.ok(
      breakout.bubbleTexts.some((t) => t?.includes("All 42 checks are now green.")),
      `Expected trailing prose bubble, got ${JSON.stringify(breakout.bubbleTexts)}`
    );

    // 3. Assert `import { artifact } from "deus"` loaded v2 data inside double-sandboxed ArtifactFrame
    const cardInner = embedCard
      .frameLocator('iframe[sandbox="allow-scripts"]')
      .frameLocator("#deus-artifact");
    await cardInner.locator("#heading").filter({ hasText: "Release Metrics v2" }).waitFor();
    await cardInner.locator("#pass-val").filter({ hasText: "42 / 42" }).waitFor();

    // 4. Open ArtifactViewerModal and test version switching v2 -> v1 -> v2
    await embedCard.getByRole("button", { name: "Release Metrics" }).click();
    const modal = page.getByRole("dialog");
    await modal.waitFor();
    const modalInner = modal
      .frameLocator('iframe[sandbox="allow-scripts"]')
      .frameLocator("#deus-artifact");
    await modalInner.locator("#heading").filter({ hasText: "Release Metrics v2" }).waitFor();

    await modal.getByRole("button", { name: /Latest \(v2\)/ }).click();
    await page.getByRole("menuitem", { name: /^v1\b/ }).click();
    await modalInner.locator("#heading").filter({ hasText: "Release Metrics v1" }).waitFor();
    await modalInner.locator("#pass-val").filter({ hasText: "40 / 42" }).waitFor();

    await modal.getByRole("button", { name: /^v1$/ }).click();
    await page.getByRole("menuitem", { name: /v2 \(Latest\)/ }).click();
    await modalInner.locator("#heading").filter({ hasText: "Release Metrics v2" }).waitFor();

    // 5. Comment Mode: Shift+click two elements -> Comment (2) -> Attach to chat -> Composer chip -> Sent pill
    await modal.getByRole("button", { name: /^Comment/ }).click();
    const toolbar = modal.getByRole("toolbar", { name: "Add comments" });
    await toolbar.waitFor();

    // Wait for annotation snapshot elements to load by checking element rects inside the iframe
    const passBox = await modalInner.locator("#metric-pass").boundingBox();
    const latencyBox = await modalInner.locator("#metric-latency").boundingBox();
    assert.ok(passBox && latencyBox, "Expected metric cards to have bounding boxes");

    // Wait deterministically for the annotation snapshot RPC to resolve by hovering #metric-pass
    // until the overlay shows its <tag> hover badge, then Shift+click both cards.
    const passCenter = {
      x: passBox.x + passBox.width / 2,
      y: passBox.y + passBox.height / 2,
    };
    const hoverBadge = modal.locator("span", { hasText: /^<[a-z0-9]+>$/i });
    const deadline = Date.now() + 10_000;
    let attempt = 0;
    while (!(await hoverBadge.isVisible())) {
      if (Date.now() > deadline) {
        throw new Error("Timed out waiting for annotation snapshot hover badge");
      }
      await page.mouse.move(passCenter.x + (attempt % 2), passCenter.y);
      attempt += 1;
      await page.waitForTimeout(100);
    }

    // The toolbar grows when the first selection adds Comment and Clear.
    // Drag it to the edge first so a stale offset would clip the controls.
    const grip = await toolbar.locator("svg").first().boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(1439, 1, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.down("Shift");
    await page.mouse.click(passCenter.x, passCenter.y);
    await page.mouse.click(
      latencyBox.x + latencyBox.width / 2,
      latencyBox.y + latencyBox.height / 2
    );
    await page.keyboard.up("Shift");

    const commentTwoBtn = toolbar.getByRole("button", { name: "Comment (2)" });
    await commentTwoBtn.waitFor();
    await page.waitForFunction(
      (bar) => {
        const rect = bar.getBoundingClientRect();
        const bounds = bar.parentElement.getBoundingClientRect();
        return (
          rect.right <= bounds.right && rect.right > bounds.right - 20 && rect.top >= bounds.top
        );
      },
      await toolbar.elementHandle()
    );
    await commentTwoBtn.click();

    const draftInput = modal.getByPlaceholder(/Describe what to change/i);
    await draftInput.waitFor();
    // Draft popover should display captured human-readable element text prominently
    await modal.getByText(/42 \/ 42|Checks Passing/i).waitFor();
    await draftInput.fill("Tighten spacing and add p99");
    await modal.getByRole("button", { name: "Attach to chat" }).click();
    await draftInput.waitFor({ state: "detached" });

    // First Escape while focus is on the parent modal controls exits Comment Mode without closing the modal;
    // second Escape closes the modal cleanly.
    await modal.getByRole("button", { name: /^Comment/ }).focus();
    await page.keyboard.press("Escape");
    await toolbar.waitFor({ state: "detached" });
    assert.equal(
      await modal.isVisible(),
      true,
      "First Escape should exit Comment Mode, not close modal"
    );
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });

    // Composer shows structured #1 chip while textarea remains empty
    assert.equal(await composer.inputValue(), "", "Composer textarea should stay clean");
    await page.getByText("Tighten spacing and add p99").waitFor();

    // Send follow-up and verify sent user bubble shows interactive pill (no raw <artifact-comment> XML)
    await composer.focus();
    await composer.press("Enter");
    await page.getByText("Updated spacing and added p99 latency.").waitFor();
    const rawXmlLeak = await page.getByText(/<artifact-comment/).count();
    assert.equal(rawXmlLeak, 0, "Sent message must never leak raw <artifact-comment> XML");

    // Clicking the sent #1 feedback pill opens the artifact viewer directly in Comment Mode on pin #1
    await page.getByRole("button", { name: /Release Metrics #1/i }).click();
    const pillModal = page.getByRole("dialog");
    await pillModal.getByText("Comment #1").waitFor();
    const pillToolbar = pillModal.getByRole("toolbar", { name: "Add comments" });
    await pillToolbar.waitFor();
    await page.keyboard.press("Escape");
    await pillToolbar.waitFor({ state: "detached" });
    await page.keyboard.press("Escape");
    await pillModal.waitFor({ state: "detached" });

    // 6. Outdated v1 embed's "v2 available" button opens the modal directly on v2
    const outdatedCard = page.locator('[data-no-thread-open="true"]').filter({
      hasText: "v2 available",
    });
    await outdatedCard.getByRole("button", { name: "v2 available" }).click();
    const latestModal = page.getByRole("dialog");
    await latestModal.waitFor();
    const latestInner = latestModal
      .frameLocator('iframe[sandbox="allow-scripts"]')
      .frameLocator("#deus-artifact");
    await latestInner.locator("#heading").filter({ hasText: "Release Metrics v2" }).waitFor();
    await page.keyboard.press("Escape");
    await latestModal.waitFor({ state: "detached" });

    // 7. The broken page reports its error to its card and in ArtifactsTabView; Fix puts it in the chat's draft
    const brokenCard = page.locator('[data-no-thread-open="true"]').filter({
      hasText: "Broken Chart",
    });
    await brokenCard.getByRole("button", { name: "Fix 1 error" }).click();
    const draft = await composer.inputValue();
    assert.match(
      draft,
      /^The artifact "Broken Chart" \(`\.context\/artifacts\/broken-chart`, v1\) shows this error in Deus:\n- Uncaught TypeError: .*'series'/,
      `Got draft ${JSON.stringify(draft)}`
    );

    await page.getByRole("button", { name: "New tab" }).click();
    await page.locator('[data-slot="new-tab-tile"]').filter({ hasText: "Artifacts" }).click();
    const brokenGridCard = page
      .getByRole("tabpanel")
      .locator("div.group")
      .filter({ hasText: "broken-chart" })
      .first();
    await brokenGridCard.getByRole("button", { name: "Fix 1 error" }).waitFor();

    // A mobile workspace can reach the same gallery and return to the visible draft.
    await composer.fill("Keep my note.");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("tab", { name: "Artifacts", exact: true }).click();
    const gallery = page.locator("#mobile-panel-artifacts");
    await gallery.getByRole("button", { name: /^Broken Chart/ }).click();
    await modal.getByRole("button", { name: "Fix 1 error" }).click();
    await modal.waitFor({ state: "detached" });
    await composer.waitFor();
    assert.match(await composer.inputValue(), /^Keep my note\.\n\nThe artifact "Broken Chart"/);
    await page.setViewportSize({ width: 1440, height: 900 });
    await brokenGridCard.waitFor();

    // 8. Settings -> Artifacts: verify all built-ins + custom template CRUD + editor fixes + @-mention
    await page
      .getByRole("tabpanel")
      .getByRole("button", { name: "Templates", exact: true })
      .click();
    for (const id of [
      "diagram",
      "sequence-diagram",
      "performance",
      "ui-prototype",
      "dashboard",
      "comparison",
      "audit",
      "slideshow",
      "before-after",
      "catalog",
      "timeline",
      "walkthrough",
    ]) {
      await page.getByText(`@${id}`, { exact: true }).waitFor();
    }

    const search = page.getByRole("searchbox", { name: "Search templates" });
    await search.fill("@walkthrough");
    await page.getByText("@walkthrough", { exact: true }).waitFor();
    assert.equal(await page.getByText("@timeline", { exact: true }).count(), 0);
    await page.getByRole("button", { name: "Edit @walkthrough template" }).click();
    const walkthroughEditor = page.getByRole("dialog");
    const preview = walkthroughEditor.frameLocator("iframe").frameLocator("#deus-artifact");
    await preview.getByRole("button", { name: "Next step" }).click();
    await preview.getByText("Describe the change").waitFor();
    await page.keyboard.press("Escape");
    await walkthroughEditor.locator("#tpl-html:focus").waitFor();
    await walkthroughEditor.getByRole("button", { name: "Cancel" }).click();
    await walkthroughEditor.waitFor({ state: "detached" });
    await search.fill("nonsense-with-no-results");
    await page.getByRole("button", { name: "Clear search" }).click();
    await page.getByText("@timeline", { exact: true }).waitFor();

    await page.getByRole("button", { name: "New template" }).click();
    const tplDialog = page.getByRole("dialog");
    await tplDialog.locator("#tpl-id").fill("release-brief");
    await tplDialog.locator("#tpl-desc").fill("Executive launch readiness summary.");
    await tplDialog.getByRole("button", { name: "Create template" }).click();
    await tplDialog.waitFor({ state: "detached" });
    await page.getByText("@release-brief", { exact: true }).waitFor();

    // Verify Hide preview expands editor full-width & Cancel resets unsaved edits cleanly
    await page.getByRole("button", { name: "Edit @release-brief template" }).click();
    const editDialog = page.getByRole("dialog");
    await editDialog.getByRole("heading", { name: "Edit @release-brief" }).waitFor();
    await editDialog.getByRole("button", { name: "Hide preview" }).click();
    const hasTwoCols = await editDialog.locator(".md\\:grid-cols-2").count();
    assert.equal(
      hasTwoCols,
      0,
      "Hiding preview must expand the editor to a single full-width column"
    );
    await editDialog.locator("#tpl-desc").fill("Unsaved dirty draft that must not stick");
    await editDialog.getByRole("button", { name: "Cancel" }).click();
    await editDialog.waitFor({ state: "detached" });

    await page.getByRole("button", { name: "Edit @release-brief template" }).click();
    const reopenedDialog = page.getByRole("dialog");
    await reopenedDialog.getByRole("heading", { name: "Edit @release-brief" }).waitFor();
    assert.equal(
      await reopenedDialog.locator("#tpl-desc").inputValue(),
      "Executive launch readiness summary.",
      "Reopening after Cancel must restore saved template values"
    );
    await reopenedDialog.getByRole("button", { name: "Cancel" }).click();
    await reopenedDialog.waitFor({ state: "detached" });

    // Return to workspace and verify @release-brief appears in composer mention popover
    await page.getByRole("button", { name: "Back to app" }).click();
    await composer.waitFor();
    await composer.fill("@release-br");
    await page.getByText("Executive launch readiness summary.").waitFor();

    // Return to Settings -> Artifacts and verify custom template Delete requires inline confirmation
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+,");
    await page.getByRole("button", { name: "Artifacts", exact: true }).click();
    const deleteCard = page.locator("div.rounded-xl").filter({ hasText: "@release-brief" }).first();
    await deleteCard.getByRole("button", { name: "Delete release-brief" }).click();
    await deleteCard.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByText("@release-brief", { exact: true }).waitFor();
    await deleteCard.getByRole("button", { name: "Delete release-brief" }).click();
    await deleteCard.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByText("@release-brief", { exact: true }).waitFor({ state: "detached" });

    // Display the same published card in the channel and its thread at once.
    const boardId = crypto.randomUUID();
    const seed = new Database(database);
    try {
      const artifact = seed.prepare(
        "SELECT id FROM artifacts WHERE workspace_id = ? AND directory = ?"
      );
      const broken = artifact.get(workspaceId, "broken-chart");
      const metrics = artifact.get(workspaceId, "release-metrics");
      seed.prepare("UPDATE workspaces SET role = 'coordinator' WHERE id = ?").run(workspaceId);
      seed
        .prepare(
          `INSERT INTO boards (id, name, workspace_id, delivery_session_id, coordinator_model, worker_models, last_seq)
          VALUES (?, 'release-desk', ?, ?, 'claude-code:sonnet', '["claude-code:sonnet"]', 1)`
        )
        .run(boardId, workspaceId, sessionId);
      seed
        .prepare(
          "INSERT INTO board_messages (id, board_id, seq, author_kind, about_workspace_id, body, last_seq) VALUES (?, ?, 1, 'bot', ?, ?, 1)"
        )
        .run(
          crypto.randomUUID(),
          boardId,
          workspaceId,
          `@you Which metric should we show?\n\n<artifact id="${metrics.id}" version="2"></artifact>\n\n<artifact id="${broken.id}" version="1"></artifact>`
        );
    } finally {
      seed.close();
    }

    const boardUrl = `${base}s/local/b/${boardId}?thread=1`;
    const checkThread = async (target) => {
      await target.goto(boardUrl);
      const thread = target.getByRole("complementary", { name: "Thread" });
      const reply = thread.getByRole("textbox", { name: "Reply…" });
      const channel = target.getByRole("textbox", { name: "Message #release-desk" });
      await channel.fill("Channel draft");
      await reply.fill("Thread draft");
      // Answering a question has its own draft even when the question started the thread.
      const writeAnswer = thread.getByRole("button", { name: "Write an answer" });
      const answer = target.getByRole("textbox", { name: "Your answer…" });
      await writeAnswer.click();
      await answer.fill("Answer draft");
      await target.keyboard.press("Escape");
      await answer.waitFor({ state: "detached" });
      await thread.getByRole("button", { name: "Broken Chart", exact: true }).click();
      const viewer = target.getByRole("dialog");
      await viewer.getByRole("button", { name: "Fix 1 error" }).click();
      await viewer.waitFor({ state: "detached" });
      assert.match(await reply.inputValue(), /^Thread draft\n\nThe artifact "Broken Chart"/);
      assert.equal(await channel.inputValue(), "Channel draft");
      await thread.getByRole("button", { name: "Release Metrics", exact: true }).click();
      await viewer.getByRole("button", { name: /^Comment/ }).click();
      await viewer.getByTitle("Tighten spacing and add p99").click();
      await viewer.getByTitle("Attach to reply again").click();
      await viewer.waitFor({ state: "detached" });
      const replyAfterFix = await reply.inputValue();
      assert.ok(replyAfterFix.includes(".context/artifacts/release-metrics/index.html"));
      assert.match(
        replyAfterFix,
        /Release Metrics \(v2\), comment #1[\s\S]+Tighten spacing and add p99$/
      );
      assert.equal(await channel.inputValue(), "Channel draft");
      await target
        .getByRole("region", { name: "Channel messages" })
        .getByRole("button", { name: "Fix 1 error" })
        .click();
      assert.match(await channel.inputValue(), /^Channel draft\n\nThe artifact "Broken Chart"/);
      assert.equal(await reply.inputValue(), replyAfterFix);
      await writeAnswer.click();
      assert.equal(await answer.inputValue(), "Answer draft");
    };
    await checkThread(page);
    const fresh = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await checkThread(fresh);
    await fresh.close();

    passed = true;
    console.log("Artifacts journey passed");
  } finally {
    await browser?.close().catch(() => {});
    await vite?.close().catch(() => {});
    child.kill("SIGTERM");
    await once(child, "exit").catch(() => {});
    await log.close().catch(() => {});
    if (passed) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    } else {
      console.error("Artifacts E2E diagnostics preserved at:", dir);
    }
  }
}
