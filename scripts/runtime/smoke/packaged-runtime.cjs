const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { assertPackagedBin, BUNDLED_CLIS } = require("../electron-builder-after-pack.cjs");
const { ENGINE_STARTED, assertEngineStarted } = require("./engine-ready.cjs");
const {
  PROJECT_ROOT,
  assertBackendReady,
  assertCodexInstall,
  assertExecutable,
  assertHostRunnableArch,
  assertRuntimeSelfTest,
  resolveDefaultAppPath,
  runRuntimeCommand,
  waitForRuntimePatterns,
} = require("./lib/smoke-helpers.cjs");

function parseArgs(argv) {
  const options = { appPath: null, installCodex: false };

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--app") {
      options.appPath = argv[++index];
    } else if (arg === "--install-codex") {
      options.installCodex = true;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!options.appPath) {
      options.appPath = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  options.appPath = path.resolve(options.appPath ?? resolveDefaultAppPath());
  return options;
}

function printUsage() {
  console.log(`Usage: bun run smoke:packaged-runtime -- [app-path] [--install-codex]

Options:
  --app <path>             The packaged .app bundle, or a Linux package's resources folder
  --install-codex          Install Codex through the backend and verify its version

Runs every bundled executable's --version, then the packaged deus-runtime's
self-test and backend.`);
}

function readBackendPort(output) {
  const match = output.match(/^\[BACKEND_PORT\](\d+)/m);
  if (!match) throw new Error("Packaged backend runtime output did not include [BACKEND_PORT]");
  return Number(match[1]);
}

async function smokeBackendCommands(backend) {
  const support = await backend.read("deviceSupport");
  const expected = process.platform === "darwin" && process.arch === "arm64";
  if ((support.liveView === "available") !== expected)
    throw new Error("Unexpected packaged device support: " + support.liveView);
}

async function smokeBackend(runtimeBin, binDir, installCodex) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-packaged-runtime-"));
  try {
    await waitForRuntimePatterns(
      runtimeBin,
      ["backend", "--data-dir", dataDir],
      binDir,
      [ENGINE_STARTED, /^\[BACKEND_PORT\]\d+/m],
      {
        dataDir,
        obsoleteLabel: "Packaged runtime smoke",
        onReady: async (output) => {
          const port = readBackendPort(output);
          assertEngineStarted(output);
          await assertBackendReady(port, async (backend) => {
            await smokeBackendCommands(backend);
            if (installCodex) await assertCodexInstall(backend, dataDir, binDir);
          });
        },
      }
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  console.log(
    "[runtime-smoke] packaged runtime backend started the agent engine and read its database"
  );
}

async function smokePackagedRuntime(options) {
  const appPath = options.appPath;
  const resourcesDir = appPath.endsWith(".app")
    ? path.join(appPath, "Contents", "Resources")
    : appPath;
  const binDir = path.join(resourcesDir, "bin");
  const runtimeBin = path.join(binDir, "deus-runtime");
  assertPackagedBin(binDir);
  assertExecutable(runtimeBin, "packaged Deus runtime");
  assertHostRunnableArch(runtimeBin, "Packaged runtime");

  for (const file of ["package.json", "bun.lock"]) {
    const manifest = path.join("resources", "recording-media", file);
    const packaged = fs.readFileSync(path.join(resourcesDir, "app.asar.unpacked", manifest));
    if (!packaged.equals(fs.readFileSync(path.join(PROJECT_ROOT, manifest)))) {
      throw new Error(`Packaged recorder manifest differs from ${manifest}`);
    }
  }
  for (const file of ["LICENSE", "NOTICE"]) {
    fs.accessSync(path.join(resourcesDir, "licenses", "screen-studio", file));
  }

  const { version, dependencies } = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")
  );
  for (const name of BUNDLED_CLIS) {
    const output = await runRuntimeCommand(path.join(binDir, name), ["--version"], binDir);
    if (name === "deus-runtime" && !output.startsWith(`deus-runtime ${version} `)) {
      throw new Error(`Packaged runtime is not version ${version}: ${output}`);
    }
    // Run by deus-runtime as Bun, so this is the runtime running the package too.
    if (name === "agent-device" && output.trim() !== dependencies["agent-device"]) {
      throw new Error(`Packaged agent-device is not ${dependencies["agent-device"]}: ${output}`);
    }
    console.log(`[runtime-smoke] packaged ${name} --version: ${output.split("\n")[0]}`);
  }

  const browser = path.join(binDir, "agent-browser");
  const guide = await runRuntimeCommand(browser, ["skills", "get", "core"], binDir, {
    env: { DEUS_AGENT_BROWSER_SESSION: "deus-smoke" },
  });
  const heading = guide.match(/^# .+$/m)?.[0];
  if (heading !== "# agent-browser in Deus")
    throw new Error(`Unexpected guide heading: ${heading}`);
  console.log(`[runtime-smoke] packaged agent-browser skills get core: ${heading}`);

  const selfTest = JSON.parse(await runRuntimeCommand(runtimeBin, ["self-test"], binDir));
  assertRuntimeSelfTest(selfTest, {
    label: "Packaged runtime",
    binDir,
    resourcesPath: resourcesDir,
  });
  console.log(`[runtime-smoke] packaged runtime self-test binDir: ${selfTest.binDir}`);

  await smokeBackend(runtimeBin, binDir, options.installCodex);
}

smokePackagedRuntime(parseArgs(process.argv.slice(2))).catch((error) => {
  console.error(error);
  process.exit(1);
});
