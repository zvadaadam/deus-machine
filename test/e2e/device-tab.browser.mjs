/* global window */
// The Device tab with everything of Deus's real: the backend, its device service and its proxy, the
// web app and Expo's client with its video. Only Xcode, Expo's server and the phones are stand-ins
// (device-tab/), so nothing is installed and no simulator is touched. Two workspaces use a phone
// each, at the same time: one in every way there is, the other loses it in every way there is.
// In a third, an agent opens a phone, and the person makes another and erases it.
// Run: node --import tsx test/e2e/device-tab.browser.mjs (macOS on Apple silicon, Node SQLite ABI)
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";
import { LOOPBACK_WEB_ORIGINS } from "../../shared/web-origins.ts";
import { connectBackend } from "./lib/operations.mjs";
import { installScriptedChat } from "./lib/scripted-chat.mjs";
import { freePort, until } from "./remote-access/stack.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const standIns = path.join(import.meta.dirname, "device-tab");

if (process.send) await backendFixture();
else await run();

/** The backend, with an agent that works on the phone until it is told to finish. */
async function backendFixture() {
  async function* turn({ input, sessionId }) {
    if (/Run the app/.test(JSON.stringify(input))) {
      process.send({ working: sessionId });
      await once(process, "message");
      yield { say: "It runs." };
    }
    if (/Open the phone/.test(JSON.stringify(input))) {
      yield { call: { server: "deus_chat_tools", tool: "DeviceOpen" } };
      yield { say: "It is open." };
    }
    yield { end: true };
  }
  // The stand-in lies where Deus keeps the server it installed.
  const { cliPath, installPath } =
    await import("../../apps/backend/src/services/device-hub/storage.ts");
  const { hubVersion } = await import("../../apps/backend/src/services/device-hub/support.ts");
  const installed = await installPath(`${process.env.DATABASE_PATH}.device-hub`);
  const cli = path.join(installed, cliPath);
  await mkdir(path.dirname(cli), { recursive: true });
  await writeFile(cli, `import ${JSON.stringify(path.join(standIns, "hub.mjs"))};`);
  await writeFile(
    path.join(installed, "node_modules/expo-device-hub/package.json"),
    JSON.stringify({ version: hubVersion })
  );

  await installScriptedChat(turn);
  const { getServerPort } = await import("../../apps/backend/src/server.ts");
  const { isConnected } = await import("../../apps/backend/src/services/agent/index.ts");
  await until(() => getServerPort() && isConnected(), 45_000, "the scripted engine");
  process.send("ready");
}

/** agent-device's records of a workspace's session, as an agent at work leaves them. */
function agentDevice(home, workspace, udid) {
  const key = createHash("sha256").update(`local:apple:ios:${udid}`).digest("hex");
  const claims = path.join(home, ".agent-device/device-claims");
  const stateDir = path.join(home, "agent-device");
  const session = path.join(stateDir, "sessions", workspace);
  mkdirSync(claims, { recursive: true });
  mkdirSync(session, { recursive: true });
  const claim = path.join(claims, `${key}.json`);
  const write = (kind, command, details) =>
    appendFileSync(
      path.join(session, "events.ndjson"),
      JSON.stringify({ ts: new Date().toISOString(), kind, command, details }) + "\n"
    );
  return {
    run(command, details = {}) {
      const createdAtMs = Date.now();
      const record = { session: workspace, stateDir, ownerPid: process.pid, createdAtMs };
      write("request.started", command);
      writeFileSync(claim, JSON.stringify(record));
      write("action.recorded", command, details);
      write("request.finished", command);
    },
    close: () => rmSync(claim),
  };
}

function simulator(name, made) {
  return {
    udid: crypto.randomUUID().toUpperCase(),
    name,
    deviceTypeIdentifier: `com.apple.CoreSimulator.SimDeviceType.${name.replaceAll(" ", "-")}`,
    runtime: "com.apple.CoreSimulator.SimRuntime.iOS-27-0",
    made,
    state: "Shutdown",
    isAvailable: true,
  };
}

async function run() {
  const evidence = process.env.DEVICE_TAB_EVIDENCE ?? path.join(root, ".context/device-tab");
  await mkdir(evidence, { recursive: true });
  const directory = await mkdtemp(path.join(evidence, "run-"));
  const at = (...names) => path.join(directory, ...names);

  // What the backend finds in place of Xcode.
  const xcode = at("Xcode.app/Contents");
  await mkdir(path.join(xcode, "Developer"), { recursive: true });
  await writeFile(
    path.join(xcode, "Info.plist"),
    '<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>27.0</string></dict></plist>'
  );
  const simulators = (...names) => at("simulators", ...names);
  const read = (udid) => JSON.parse(readFileSync(simulators(`${udid}.json`), "utf8"));
  const made = () => readdirSync(simulators()).filter((name) => name.endsWith(".json"));
  const [pro, small] = [simulator("iPhone 17 Pro", 0), simulator("iPhone 17e", 1)];
  await mkdir(simulators());
  for (const each of [pro, small])
    await writeFile(simulators(`${each.udid}.json`), JSON.stringify(each));

  const bun = execFileSync("which", ["bun"], { encoding: "utf8" }).trim();
  await mkdir(at("bin"));
  await symlink(path.join(standIns, "xcrun.mjs"), at("bin/xcrun"));
  await symlink(process.execPath, at("bin/node"));
  await symlink(bun, at("bin/bun"));
  // Apple's git looks for itself in the developer folder.
  await writeFile(at("bin/git"), '#!/bin/sh\nunset DEVELOPER_DIR\nexec /usr/bin/git "$@"\n', {
    mode: 0o755,
  });

  await writeFile(
    at("preferences.json"),
    JSON.stringify({ onboarding_completed: true, remote_access_enabled: false })
  );
  const repo = at("project");
  await mkdir(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo });
  git("init", "-q", "-b", "main");
  git(
    ...["-c", "user.name=Test", "-c", "user.email=test@example.test"],
    ...["commit", "-q", "--allow-empty", "-m", "init"]
  );

  const [backendPort, webPort] = [await freePort(), await freePort()];
  const log = openSync(at("backend.log"), "a");
  const env = {
    NODE_ENV: "test",
    PATH: `${at("bin")}:/usr/bin:/bin:/usr/sbin:/sbin`,
    TMPDIR: process.env.TMPDIR,
    HOME: directory,
    SHELL: "/bin/bash",
    PORT: String(backendPort),
    DATABASE_PATH: at("deus.db"),
    DEVELOPER_DIR: path.join(xcode, "Developer"),
    DEVICE_TAB_SIMULATORS: simulators(),
    DEUS_USER_DATA_DIR: directory,
    DEUS_SKILLS_HOME: at("skills-home"),
    DEUS_VAULT_NO_KEYCHAIN: "1",
    DEUS_WEB_ORIGINS: LOOPBACK_WEB_ORIGINS,
    GIT_CEILING_DIRECTORIES: directory,
    TSX_TSCONFIG_PATH: path.join(root, "apps/backend/tsconfig.json"),
  };
  const child = fork(import.meta.filename, [], {
    cwd: root,
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", log, log, "ipc"],
    env,
  });

  const noise = [];
  const pages = [];
  let vite, browser, backend;
  let passed = false;
  try {
    vite = await createServer({
      configFile: path.join(root, "apps/web/vite.config.ts"),
      cacheDir: path.join(evidence, "vite-cache"),
      logLevel: "error",
      define: { "import.meta.env.VITE_BACKEND_PORT": JSON.stringify(String(backendPort)) },
      server: { host: "127.0.0.1", port: webPort, hmr: false, fs: { allow: [root] } },
    });
    await Promise.all([
      vite.listen(),
      once(child, "message", { signal: AbortSignal.timeout(60_000) }),
    ]);
    backend = await connectBackend(`http://127.0.0.1:${backendPort}`);
    const { id } = await backend.write("addRepo", { root_path: repo });
    async function createWorkspace(title) {
      const { workspaceId } = await backend.write("createWorkspace", {
        repository_id: id,
        pr_title: title,
        source_branch: "main",
      });
      const state = async () => (await backend.read("workspace", { workspaceId })).state;
      await until(async () => (await state()) === "ready", 30_000, "the workspace");
      return workspaceId;
    }

    browser = await chromium.launch({
      args: [
        // Two pages of one browser reach each other without a name service.
        "--disable-features=WebRtcHideLocalIpsWithMdns",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
      ],
    });
    const windows = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });

    /** A window with a workspace's Device tab, and what the steps do and see there. */
    async function openDevice(workspaceId) {
      const page = await windows.newPage();
      pages.push(page);
      page.setDefaultTimeout(20_000);
      page.setDefaultNavigationTimeout(90_000);
      page.on("pageerror", (error) => noise.push(error.stack));
      page.on("console", (message) => {
        if (message.type() === "error" && !/^Failed to load/.test(message.text()))
          noise.push(message.text());
      });
      page.on("response", (response) => {
        if (response.status() >= 400) noise.push(`${response.status()} ${response.url()}`);
      });
      await page.goto(`${vite.resolvedUrls.local[0]}s/local/w/${workspaceId}`);
      const launcher = page.locator('[data-slot="new-tab-view"]');
      await page.getByRole("tablist", { name: "Workspace tabs" }).waitFor();
      if (!(await launcher.isVisible()))
        await page.getByRole("button", { name: "New tab", exact: true }).click();
      await launcher.getByRole("button", { name: "Device", exact: true }).click();

      const pane = page.getByRole("region", { name: "Device panel" });
      const glass = pane.getByRole("group", { name: / screen$/ });
      const capsule = pane.locator("[data-capsule]");
      const chat = page.locator('[data-slot="main-content"]');
      const button = (name) => pane.getByRole("button", { name, exact: true });
      const shot = button("Screenshot to chat");
      /** A place on the glass, in the phone's points. */
      async function spot(x, y) {
        const box = await glass.boundingBox();
        const [width, height] = box.width < box.height ? [402, 874] : [874, 402];
        return [box.x + (x / width) * box.width, box.y + (y / height) * box.height];
      }
      return {
        page,
        pane,
        glass,
        capsule,
        chat,
        button,
        shot,
        spot,
        press: (name) => button(name).click(),
        choose: (name) => page.getByRole("menuitem", { name, exact: true }).click(),
        pick: (name) => page.getByRole("option", { name }).click(),
        tap: async (x, y) => page.mouse.click(...(await spot(x, y))),
        says: (text) => pane.getByText(text, { exact: true }).first().waitFor(),
        capsuleSays: (text) => capsule.getByText(text, { exact: true }).waitFor(),
        live: () => until(() => shot.isEnabled({ timeout: 100 }), 30_000, "the picture"),
        async picture(name) {
          // Motion is part of the pictures, so it has to be over in them.
          await page.waitForTimeout(700);
          await pane.screenshot({
            path: path.join(evidence, `${name}.png`),
            style: ".tsqd-parent-container { display: none }",
          });
        },
      };
    }

    /** The device service that runs now. */
    function hub() {
      const runs = at("deus.db.device-hub/run");
      for (const run of readdirSync(runs)) {
        const folder = path.join(runs, run, "state");
        const file = readdirSync(folder).find((name) => /^server-\d+\.json$/.test(name));
        const state = file && JSON.parse(readFileSync(path.join(folder, file), "utf8"));
        if (state && isAlive(state.pid)) return state;
      }
    }
    /** The page that plays a simulator from here on. */
    const phones = await browser.newContext();
    async function plugIn(udid) {
      await until(hub, 20_000, "the device service");
      const page = await phones.newPage();
      page.on("pageerror", (error) => noise.push(`The phone: ${error.stack}`));
      await page.goto(`${hub().url}/phone?device=${udid}`);
      await page.waitForFunction(() => window.phone.ready);
      const has = (name) => page.evaluate((name) => window.phone[name], name);
      return {
        has,
        do: (name, value) =>
          page.evaluate(([name, value]) => window.phone[name](value), [name, value]),
        is: (name, value) =>
          until(async () => (await has(name)) === value, 10_000, `${name} to be ${value}`),
        /** The last touch began within a point of where the person clicked. */
        async felt(x, y) {
          await until(async () => (await has("touches")).at(-1)?.kind === "end");
          const { x: left, y: top } = (await has("touches")).findLast((t) => t.kind === "begin");
          assert.ok(
            Math.hypot(left - x, top - y) < 1,
            `A click at ${x}, ${y} came at ${left}, ${top}`
          );
        },
      };
    }

    async function use(workspaceId) {
      const { page, pane, glass, capsule, chat, button, shot, spot, ...on } =
        await openDevice(workspaceId);
      const { press, choose, pick, tap, says, capsuleSays, live, picture } = on;
      const composer = chat.locator("textarea").first();

      // The phone is there before it runs, and says what it is.
      await button("Start").waitFor();
      await says("iOS 27.0");
      assert.equal(await button("Home").isDisabled(), true);
      await picture("01-off");

      // Start, a picture, and one offer that covers nothing once it is answered.
      const phone = await plugIn(pro.udid);
      const service = hub().pid;
      await press("Start");
      await says("Starting iPhone 17 Pro");
      await live();
      assert.equal(read(pro.udid).state, "Booted");
      const offer = pane.getByRole("group", { name: "Run your app here?" });
      await offer.waitFor();
      await picture("02-offer");
      // Nobody has touched the phone yet, so keys are not its own, and nothing says they are.
      await page.keyboard.type("x");
      assert.equal(await capsule.getByText(/^Typing/).count(), 0);
      await press("Not now");
      await offer.waitFor({ state: "detached" });

      // Taps and keys arrive where and as they were made.
      await tap(343, 121);
      await phone.is("app", "Notes");
      await phone.felt(343, 121);
      await tap(200, 420);
      await page.keyboard.type("milk and bread");
      await phone.is("text", "milk and bread");
      await capsuleSays("Typing goes to the phone · ⇧Esc");
      await picture("03-typing");
      await page.keyboard.press("Shift+Escape");
      await page.keyboard.type("x");
      await press("Home");
      await phone.is("app", null);
      assert.equal(await phone.has("text"), "milk and bread");
      await tap(343, 121);
      await phone.is("app", "Notes");

      // The glass reaches its new proportions before the spring stops. spot() needs it at rest.
      async function rotate(sideways) {
        await press("Rotate");
        await phone.is("sideways", sideways);
        let previous;
        await until(async () => {
          const { width, height } = await glass.boundingBox();
          const settled = width === previous?.width && height === previous.height;
          previous = { width, height };
          return settled && (sideways ? width > height * 2 : height > width * 2);
        });
      }

      // Turned, it is the same phone on its side, and a tap still lands.
      await rotate(true);
      await picture("04-turned");
      await tap(300, 198);
      await phone.felt(300, 198);
      await rotate(false);

      // A thing that is pointed at goes to the chat's box with its name and a marked picture.
      const names = pane
        .getByRole("application", { name: /^Point at something/ })
        .getByRole("status");
      await page.keyboard.press("Meta+Shift+d");
      const layer = pane.getByRole("application", { name: /^Point at something/ });
      await layer.waitFor();
      assert.ok(
        await layer.evaluate(
          (el) => el.matches(":focus-visible") && window.getComputedStyle(el).boxShadow !== "none"
        )
      );
      await page.mouse.move(...(await spot(200, 192)));
      await capsuleSays("Click what to change");
      await names.filter({ hasText: "Buy milk" }).waitFor();
      await tap(200, 192);
      await page.keyboard.type("make this bold");
      await picture("05-pointing");
      assert.equal(await phone.has("app"), "Notes", "Pointing does not touch the app");
      await phone.do("open", null);
      await page.waitForTimeout(300);
      await page.keyboard.press("Enter");
      await capsuleSays("Added to the chat");
      assert.equal(await composer.inputValue(), "make this bold");
      await chat.getByText("Buy milk", { exact: true }).waitFor();
      const attached = chat.getByLabel("Remove attachment");
      await attached.waitFor({ state: "attached" });
      // The draft has the white Notes frame even though Home is now on screen.
      const pixels = await chat
        .locator('img[alt="device-screenshot.png"]')
        .evaluate(async (image) => {
          await image.decode();
          const canvas = image.ownerDocument.createElement("canvas");
          canvas.width = image.naturalWidth;
          canvas.height = image.naturalHeight;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(image, 0, 0);
          const pixel = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data).slice(0, 3);
          return [pixel(300, 820), pixel(300, 232)];
        });
      assert.deepEqual(pixels[0], [246, 245, 242]);
      assert.notDeepEqual(pixels[1], pixels[0], "The row is marked");
      await phone.do("open", "Notes");
      await until(async () => (await phone.has("app")) === "Notes");

      // The phone is read once, and again when the pointer moves after a while. Another app comes up
      // during that reading. What it tells is not on the screen any more, so the click waits for the next.
      let readings = 0;
      page.on("request", (request) => {
        if (request.url().endsWith("/ax")) {
          assert.ok(request.url().endsWith("/helper/" + pro.udid + "/ax"));
          readings++;
        }
      });
      await press("Point at something");
      await page.mouse.move(...(await spot(200, 264)));
      await names.filter({ hasText: "Call the plumber" }).waitFor();
      await page.waitForTimeout(1600);
      assert.equal(readings, 1, "Nobody asks while the pointer rests");
      await page.mouse.move(...(await spot(200, 260)));
      await until(() => readings === 2);
      await page.keyboard.press("ArrowDown");
      await names.waitFor();
      // The first reply requested AFTER the switch still names Notes.
      // Keep that old tree even though its request time is fresh.
      await page.route(
        "**/ax",
        async (route) => {
          const reply = await route.fetch();
          const tree = await reply.json();
          tree[0].AXLabel = "Notes";
          await route.fulfill({ response: reply, json: tree });
        },
        { times: 1 }
      );
      await phone.do("open", null);
      await until(() => readings === 3);
      await capsuleSays("Reading the screen…");
      assert.equal(await names.count(), 0, "A keyboard selection cannot outlive its app");
      await capsuleSays("Click what to change");
      assert.equal(await names.count(), 0, "An old reply by name is dropped");
      assert.equal(readings, 3, "No automatic retry");
      await tap(343, 121);
      await pane.getByRole("dialog", { name: "Say what to change" }).getByText("Notes").waitFor();
      await page.keyboard.type("keep this");
      // What has no name is a spot, once the phone was asked about it.
      await tap(200, 600);
      await pane.getByRole("dialog").getByText("This spot").waitFor();
      assert.equal(
        await pane.getByRole("textbox", { name: "What to change" }).inputValue(),
        "keep this"
      );
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await names.waitFor({ state: "detached" });
      const afterPointing = readings;
      // The phone had the keyboard before the pointing, so it has it again.
      const screen = pane.getByLabel(/^Interactive device screen/);
      await until(() => screen.evaluate((el) => el === el.ownerDocument.activeElement));
      await shot.click();
      await until(async () => (await attached.count()) === 2);

      // Dark mode and text size are the simulator's own.
      await press("More");
      await page.getByRole("menuitemcheckbox", { name: "Dark mode" }).click();
      await until(() => read(pro.udid).look?.appearance === "dark", 10_000, "dark mode");
      await page.getByRole("menuitem", { name: "Text size" }).click();
      await page.getByRole("menuitemradio", { name: "Largest" }).click();
      await until(() => read(pro.udid).look.content_size.startsWith("accessibility"));
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");

      // The workspace gets a phone of its own, which starts by itself.
      assert.equal(readings, afterPointing, "Reading ends when pointing ends");
      await press("Choose device");
      await pick("Give it its own iPhone 17 Pro");
      await until(() => made().length === 3, 20_000, "the workspace's own simulator");
      const { udid } = made()
        .map((name) => read(path.parse(name).name))
        .find((each) => each.udid !== pro.udid && each.udid !== small.udid);
      assert.equal(read(udid).deviceTypeIdentifier, pro.deviceTypeIdentifier);
      const own = await plugIn(udid);
      await live();
      assert.equal(read(udid).state, "Booted");
      assert.equal(read(pro.udid).state, "Booted", "The person's own simulator is left alone");

      // An agent that uses it is seen doing so, until its turn is over.
      const working = once(child, "message", { signal: AbortSignal.timeout(20_000) });
      await press("Run it");
      await working;
      const agent = agentDevice(directory, workspaceId, udid);
      agent.run("open", { app: "Notes" });
      await capsuleSays("Claude is using this phone");
      await own.do("open", "Notes");
      agent.run("press", { x: 200, y: 192 });
      await pane.locator("[data-agent-finger]").waitFor();
      const ring = pane.locator('path[stroke="var(--ring)"]');
      assert.equal(await ring.count(), 0, "The keyboard is not on the phone");
      await picture("06-agent");
      await capsuleSays("Claude");
      agent.close();
      child.send({ finish: true });
      await until(async () => (await capsule.getAttribute("data-capsule")) === "rest");
      await chat.getByText("It runs.", { exact: true }).waitFor();

      // Shut down is said, and Start is there again.
      await press("More");
      await choose("Shut down");
      await button("Start").waitFor();
      await says("Shut down");
      assert.equal(read(udid).state, "Shutdown");
      await picture("07-shut-down");
      await plugIn(udid);
      await press("Start");
      await live();
      // The device service looks for simulators that somebody else rebooted. This one is no such.
      const looked = simulators(`${udid}.looked`);
      await until(() => readFileSync(looked, "utf8") === "2", 10_000, "a look");

      // The window finds the phone it had, without another start.
      await page.reload();
      await live();
      assert.equal(read(udid).boots, 2);
      assert.equal(hub().pid, service, "The device service is still the same");
      return { udid, live };
    }

    async function lose(workspaceId) {
      const { page, button, shot, pane, press, pick, tap, says, capsuleSays, live, picture } =
        await openDevice(workspaceId);
      await press("Choose device");
      await pick(/^iPhone 17e/);
      await button("Start").waitFor();
      const phone = await plugIn(small.udid);
      await press("Start");
      await live();
      await press("Not now");

      // A picture that stops stays on the glass until it is back, and the keyboard on the phone.
      // It takes no tap, which could hit something new.
      await tap(343, 121);
      await phone.is("app", "Notes");
      await tap(200, 420);
      await page.keyboard.type("milk");
      await phone.is("text", "milk");
      const touches = (await phone.has("touches")).length;
      await phone.do("stream", false);
      await capsuleSays("Reconnecting…");
      assert.equal(await shot.isDisabled(), true);
      await tap(200, 192);
      await picture("08-reconnecting");
      await phone.do("stream", true);
      await live();
      await page.keyboard.type(" and bread");
      await phone.is("text", "milk and bread");
      assert.equal((await phone.has("touches")).length, touches);
      await press("Home");
      await phone.is("app", null);

      // Taps that were lost are said, and after a reconnect the first one lands.
      const calls = await phone.has("calls");
      await phone.do("overload");
      const lost = pane.getByRole("group", { name: "Taps don’t reach the phone" });
      await lost.waitFor();
      await picture("09-no-taps");
      await press("Reconnect");
      await phone.is("calls", calls + 1);
      await live();
      await tap(343, 121);
      await phone.is("app", "Notes");
      assert.equal(await lost.count(), 0);

      // Xcode shuts it down. The last picture keeps streaming and the input socket stays open.
      execFileSync(at("bin/xcrun"), ["simctl", "shutdown", small.udid], { env });
      await button("Start").waitFor();
      await says("Shut down");
      await phone.is("streams", false);
      return { button, page, press, live, tap };
    }

    // Let the other window finish restoring its tabs before this one changes its layout.
    async function reboot({ button, page, press, live, tap }) {
      const service = hub().pid;
      await press("Choose device");
      await page
        .getByRole("group", { name: "iOS 27.0" })
        .getByRole("option", { name: /^iPhone 17e/ })
        .waitFor();
      await page.keyboard.press("Escape");

      // The next boot is also external. Nobody clicks Start or Reconnect.
      const fresh = await plugIn(small.udid);
      execFileSync(at("bin/xcrun"), ["simctl", "boot", small.udid], { env });
      await live();
      await tap(343, 121);
      await fresh.is("app", "Notes");
      assert.equal(hub().pid, service, "Other phones kept their connections");
      execFileSync(at("bin/xcrun"), ["simctl", "shutdown", small.udid], { env });
      await button("Start").waitFor();
      await fresh.is("streams", false);
    }

    /** Those that Deus made, the newest last. */
    const copies = () =>
      made()
        .map((name) => read(path.parse(name).name))
        .filter(({ name }) => name.includes("(Deus "))
        .sort((a, b) => a.made - b.made);

    async function make(workspaceId) {
      const page = await windows.newPage();
      pages.push(page);
      page.setDefaultTimeout(20_000);
      await page.goto(`${vite.resolvedUrls.local[0]}s/local/w/${workspaceId}`, { timeout: 90_000 });
      const pane = page.getByRole("region", { name: "Device panel" });
      const composer = page.locator('[data-slot="main-content"]').getByRole("textbox").first();
      const button = (name) => pane.getByRole("button", { name, exact: true });
      const live = () =>
        until(
          () => button("Screenshot to chat").isEnabled({ timeout: 100 }),
          30_000,
          "the picture"
        );
      const before = copies().length;

      // Nobody opened the Device tab. The agent does, on a phone made for this workspace, and the
      // person goes on typing.
      await composer.click();
      await page.keyboard.type("Open the phone");
      await page.keyboard.press("Enter");
      await page.getByRole("paragraph").filter({ hasText: "Open the phone" }).waitFor();
      await composer.click();
      assert.equal(await pane.count(), 0);
      await until(() => copies().length > before, 20_000, "the agent's simulator");
      const opened = copies().at(-1).udid;
      await pane.waitFor();
      await page.keyboard.type("and then");
      assert.equal(await composer.inputValue(), "and then", "The keyboard stays in the chat");
      await plugIn(opened);
      await live();
      assert.ok(await composer.evaluate((el) => el === el.ownerDocument.activeElement));
      assert.equal(read(opened).boots, 1, "The window starts nothing itself");
      await page.getByRole("button", { name: /Expand activity, Worked/ }).click();
      await page.getByRole("button", { name: /1 tool call/ }).click();
      await page.getByText("Open device", { exact: true }).waitFor();
      await page.getByText("iPhone 17 Pro (iOS 27.0)", { exact: true }).waitFor();
      await page.screenshot({ path: path.join(evidence, "10-agent-opened.png") });

      // Failed actions take precedence over a pointing hint, in the capsule alone.
      const badPicture = (route) =>
        route.fulfill({ contentType: "application/octet-stream", body: "no image" });
      const screenshot = /\/api\/screenshot/;
      await page.route(screenshot, badPicture, { times: 2 });
      await button("Point at something").click();
      await button("Screenshot to chat").click();
      const title = "Couldn’t add the screenshot";
      const error = pane.locator("[data-capsule]").getByRole("group", { name: title });
      await error.waitFor();
      await pane.getByRole("status").filter({ hasText: title }).waitFor({ state: "attached" });
      assert.equal(await page.getByText(title, { exact: true }).count(), 1);
      await error.getByRole("button", { name: "Dismiss" }).click();
      await error.waitFor({ state: "detached" });
      const layer = pane.getByRole("application", { name: /^Point at something/ });
      await layer.focus();
      await pane
        .locator("[data-capsule]")
        .getByText(/Click what to change|Click something/)
        .waitFor();
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Enter");
      const field = pane.getByRole("textbox", { name: "What to change" });
      await field.fill("fix the calendar");
      await field.press("Enter");
      await error.getByText(/words and the selection/).waitFor();
      assert.match(await composer.inputValue(), /fix the calendar/);
      await page.getByLabel("Remove inspected element").waitFor({ state: "attached" });
      assert.equal(await page.getByLabel("Remove attachment").count(), 0);
      await error.getByRole("button", { name: "Dismiss" }).click();
      await error.waitFor({ state: "detached" });

      // A failure from the old phone cannot follow the person to the new one.
      const delayed = Promise.withResolvers();
      await page.route(screenshot, (route) => delayed.resolve(route), { times: 1 });
      await button("Screenshot to chat").click();
      const pending = await delayed.promise;
      // Another model, by its name. A step back leads to the devices.
      const search = page.getByRole("combobox");
      const options = page.getByRole("option");
      const retry = page.getByRole("button", { name: "Retry", exact: true });
      await writeFile(simulators("inventory-unavailable"), "");
      await button("Choose device").click();
      await retry.waitFor();
      await rm(simulators("inventory-unavailable"));
      await retry.press("Enter");
      await retry.waitFor({ state: "detached" });
      assert.ok(await search.isVisible(), "Retry refreshes the list without choosing a phone");
      const rows = page.locator('[cmdk-item][data-value^="ios:"]');
      await rows.first().waitFor();
      const widths = await rows.evaluateAll((items) =>
        items.map((row) => row.lastElementChild.lastElementChild?.offsetWidth)
      );
      assert.ok(
        widths.length > 1 && widths[0] > 0 && widths.every((w) => w === widths[0]),
        "Every row reserves the check width"
      );
      await writeFile(simulators("catalog-unavailable"), "");
      await search.fill("no such phone");
      await options.filter({ hasText: "New simulator…" }).click();
      await retry.waitFor();
      await rm(simulators("catalog-unavailable"));
      await retry.press("Enter");
      await options.filter({ hasText: "iPad Air 11-inch (M4)" }).waitFor();
      await page.screenshot({ path: path.join(evidence, "11-models.png") });
      await search.fill("iPad Air");
      await options.filter({ hasText: "iPad Air" }).first().waitFor();
      await page.getByRole("button", { name: "Back to devices" }).press("Enter");
      await options.filter({ hasText: "New simulator…" }).waitFor();
      assert.equal(copies().length, before + 1);
      await options.filter({ hasText: "New simulator…" }).click();
      await page.keyboard.type("17e");
      await options.first().filter({ hasText: "iPhone 17e" }).waitFor();
      await page.keyboard.press("Enter");
      await until(() => copies().length === before + 2, 20_000, "the new simulator");
      const { udid, deviceTypeIdentifier } = copies().at(-1);
      assert.equal(deviceTypeIdentifier, small.deviceTypeIdentifier);
      await plugIn(udid);
      await live();
      assert.equal(read(opened).state, "Booted", "The other one is left alone");
      await badPicture(pending);
      await page.waitForTimeout(500);
      assert.equal(await error.count(), 0);

      // Erased only after a yes, and back on as it was.
      const erase = async (answer) => {
        page.once("dialog", (dialog) => {
          assert.match(dialog.message(), /Erase this iPhone 17e \(iOS 27\.0\)\?/);
          return answer ? dialog.accept() : dialog.dismiss();
        });
        await button("More").click();
        await page.getByRole("menuitem", { name: "Erase…" }).click();
      };
      await erase(false);
      await button("Screenshot to chat").click();
      assert.equal(read(udid).erases, undefined);
      const holder = agentDevice(directory, workspaceId, udid);
      holder.run("open");
      await erase(true);
      const refusal = pane.getByRole("group", { name: "Couldn’t erase the simulator" });
      await refusal.getByText(/Wait for chats/).waitFor();
      assert.equal(read(udid).erases, undefined);
      await refusal.getByRole("button", { name: "Dismiss" }).click();
      holder.close();
      await erase(true);
      await until(() => read(udid).erases === 1, 20_000, "the erase");
      await until(() => read(udid).boots === 2, 20_000, "the start after it");
      await plugIn(udid);
      await live();

      // An off copy stays off after erase and after an unrelated create fails across a remount.
      await button("More").click();
      await page.getByRole("menuitem", { name: "Shut down" }).click();
      await button("Start").waitFor();
      await erase(true);
      await until(() => read(udid).erases === 2);
      await button("Start").waitFor();
      const hold = simulators("hold-create");
      await writeFile(hold, "");
      await button("Choose device").click();
      await options.filter({ hasText: "New simulator…" }).click();
      await options.filter({ hasText: "iPad Air" }).first().click();
      await until(() => readdirSync(simulators()).includes("creating"));
      await page.getByRole("button", { name: "New tab", exact: true }).click();
      await pane.waitFor({ state: "detached" });
      await page.getByRole("tab", { name: "Device", exact: true }).click();
      await pane.getByText(/^Making your own/).waitFor();
      await rm(hold);
      await button("Start").waitFor();
      assert.equal(read(udid).boots, 2);
      assert.equal(read(udid).state, "Shutdown");
    }

    const [shop, blog] = [await createWorkspace("Shop"), await createWorkspace("Blog")];
    const [used, off] = await Promise.all([use(shop), lose(blog)]);
    await reboot(off);
    await make(await createWorkspace("News"));

    // A stream that is away is refused by its address. Nothing else went wrong.
    const isStream = (line) => /^503 .*\/webrtc\/offer$/.test(line);
    assert.deepEqual([...new Set(noise.filter((line) => !isStream(line)))], []);

    // When the device service dies, the phone that was on comes back by itself.
    const { pid } = hub();
    process.kill(pid, "SIGKILL");
    await until(() => hub().pid !== pid, 20_000, "a new device service");
    await plugIn(used.udid);
    await used.live();
    assert.equal(read(used.udid).boots, 2);
    await off.button("Start").waitFor();
    passed = true;
    console.log("PASS the Device tab: one workspace uses its phone, another loses it");
  } finally {
    if (!passed) {
      console.log([...new Set(noise)].map((line) => `NOISE ${line.slice(0, 900)}`).join("\n"));
      for (const [i, page] of pages.entries())
        await page.screenshot({ path: at(`failed-${i}.png`) }).catch(() => {});
    }
    await browser?.close();
    await vite?.close();
    backend?.close();
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(r, 15_000))]);
    if (passed) await rm(directory, { recursive: true, force: true });
    else console.log(`The run is kept in ${path.relative(root, directory)}.`);
  }
}

function isAlive(pid) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}
