import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  AGENT_CLI_TARGETS,
  prepareAgentClis,
  resolveStagedAgentCliPath,
} from "../../../scripts/runtime/agent-clis";

// Real filesystem staging and Electron's resource copier. agent-server's
// installer, offline: the trees `install --dir` lays out, at the versions the
// engine pins.
vi.mock("@zvada/agent-server/server", async () => {
  const { DEFAULT_PINS } = await import("@zvada/agent-server/core");
  return {
    runInstall: async ({ dir, platforms }: { dir: string; platforms: string[] }) => {
      const [platform] = platforms;
      const codex = path.join(dir, "codex", `${DEFAULT_PINS.codex}-${platform}`);
      write(
        path.join(codex, "codex-package.json"),
        JSON.stringify({ layoutVersion: 1, entrypoint: "bin/codex" })
      );
      for (const entry of [
        "bin/codex",
        "bin/codex-code-mode-host",
        "codex-path/rg",
        ...(platform?.startsWith("linux-") ? ["codex-resources/bwrap"] : []),
      ]) {
        write(path.join(codex, entry), entry, true);
      }
      const claude = path.join(dir, "claude", `${DEFAULT_PINS.claude}-${platform}`, "claude");
      write(claude, "claude", true);
      return [
        {
          tool: "claude",
          platform,
          cli: { path: claude, source: "cache", version: DEFAULT_PINS.claude },
        },
        {
          tool: "codex",
          platform,
          cli: {
            path: path.join(codex, "bin/codex"),
            source: "cache",
            version: DEFAULT_PINS.codex,
          },
        },
      ];
    },
  };
});

const require = createRequire(import.meta.url);
const { FileMatcher, copyFiles } = require("app-builder-lib/out/fileMatcher.js");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(file: string, content: string, executable = false) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (executable) chmodSync(file, 0o755);
}

async function stage(target: (typeof AGENT_CLI_TARGETS)[number]) {
  const root = mkdtempSync(path.join(os.tmpdir(), "deus-codex-package-"));
  roots.push(root);
  // agent-browser and agent-device are staged from the lockfile; Codex and Claude come from agent-server.
  write(
    path.join(root, "bun.lock"),
    `  "${target.agentBrowserPackage}": ["${target.agentBrowserPackage}@0.45.0", "", {}, "sha512-fixture"],\n` +
      `  "agent-device": ["agent-device@0.21.39", "", {}, "sha512-fixture"],`
  );
  write(path.join(root, "node_modules", "agent-device", "bin", "agent-device.mjs"), "");
  write(
    path.join(
      root,
      "node_modules",
      ...target.agentBrowserPackage.split("/"),
      target.agentBrowserEntry
    ),
    "agent-browser",
    true
  );
  await prepareAgentClis({ projectRoot: root, runtimeKeys: [target.runtimeKey], log: () => {} });
  return {
    root,
    binDir: path.dirname(resolveStagedAgentCliPath(root, target.runtimeKey, "codex")),
  };
}

describe("bundled Codex package", () => {
  it.each(AGENT_CLI_TARGETS)(
    "copies a self-contained package into Electron resources for $runtimeKey",
    async (target) => {
      const { root, binDir } = await stage(target);
      const config = parse(
        readFileSync(new URL("../../../electron-builder.yml", import.meta.url), "utf8")
      );
      const platform = target.runtimeKey.startsWith("darwin-") ? "mac" : "linux";
      const rules = config[platform].extraResources as {
        from: string;
        to: string;
        filter?: string[];
      }[];
      const packaged = path.join(root, "packaged");
      write(path.join(binDir, "index.js.map"), "must not ship");
      // Use the real config and copier: copying aliases individually dereferences
      // them and breaks Codex's resource discovery after the source tree is gone.
      await copyFiles(
        rules
          .filter((rule) => rule.from.includes("${arch}") && rule.to.startsWith("bin"))
          .map(
            (rule) =>
              new FileMatcher(
                path.join(root, rule.from.replace("${arch}", target.runtimeKey.split("-")[1])),
                path.join(packaged, rule.to),
                (pattern: string) => pattern,
                rule.filter
              )
          )
      );
      rmSync(binDir, { recursive: true });
      const payload = path.join(packaged, "bin/codex-runtime");
      expect(realpathSync(path.join(packaged, "bin/codex"))).toBe(
        realpathSync(path.join(payload, "bin/codex"))
      );
      expect(readFileSync(path.join(payload, "bin/codex-code-mode-host"), "utf8")).toBe(
        "bin/codex-code-mode-host"
      );
      expect(existsSync(path.join(payload, "codex-package.json"))).toBe(true);
      if (platform === "linux")
        expect(existsSync(path.join(payload, "codex-resources/bwrap"))).toBe(true);
      expect(existsSync(path.join(packaged, "bin/agent-browser"))).toBe(true);
      expect(existsSync(path.join(packaged, "bin/agent-browser-bin"))).toBe(true);
      expect(readFileSync(path.join(packaged, "bin/agent-browser"), "utf8")).toContain(
        "DEUS_AGENT_BROWSER_SESSION"
      );
      expect(readFileSync(path.join(packaged, "bin/agent-browser-bin"), "utf8")).toBe(
        "agent-browser"
      );
      expect(existsSync(path.join(packaged, "bin/index.js.map"))).toBe(false);
    }
  );
});

describe("locked agent-browser launcher", () => {
  async function createLauncherFixture() {
    const target = AGENT_CLI_TARGETS[0];
    const { binDir } = await stage(target);
    const launcher = path.join(binDir, "agent-browser");
    const nativeBin = path.join(binDir, "agent-browser-bin");
    // Replace the placeholder native binary with a tiny Node script that echoes
    // its argv and AGENT_BROWSER_* env vars as JSON so we can verify isolation.
    write(
      nativeBin,
      `#!${process.execPath}\n` +
        `const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("AGENT_BROWSER_")));\n` +
        `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), env }));\n`,
      true
    );
    return { launcher };
  }

  function runLauncher(
    launcher: string,
    args: string[],
    env: Record<string, string | undefined>
  ): { status: number; stdout: string; stderr: string } {
    try {
      const stdout = execFileSync(launcher, args, {
        env: { PATH: process.env.PATH, ...env } as NodeJS.ProcessEnv,
        encoding: "utf8",
      });
      return { status: 0, stdout, stderr: "" };
    } catch (error) {
      const err = error as { status?: number; stdout?: string; stderr?: string };
      return {
        status: err.status ?? 1,
        stdout: String(err.stdout ?? ""),
        stderr: String(err.stderr ?? ""),
      };
    }
  }

  const LOCKED_ENV = {
    DEUS_AGENT_BROWSER_SESSION: "deus-abcd1234-chat0001",
    DEUS_AGENT_BROWSER_CONFIG: "/tmp/deus-empty.json",
    DEUS_AGENT_BROWSER_IDLE_TIMEOUT_MS: "900000",
  };

  it("strips inherited AGENT_BROWSER_* overrides and locks session/config inside a turn", async () => {
    const { launcher } = await createLauncherFixture();
    const res = runLauncher(launcher, ["open", "http://localhost:3000"], {
      ...LOCKED_ENV,
      AGENT_BROWSER_AUTO_CONNECT: "1",
      AGENT_BROWSER_CDP: "9222",
      AGENT_BROWSER_NAMESPACE: "other-ns",
      AGENT_BROWSER_PROFILE: "/Users/me/Chrome",
      AGENT_BROWSER_ALLOW_FILE_ACCESS: "1",
      AGENT_BROWSER_HEADED: "1",
      AGENT_BROWSER_SESSION: "hijacked",
    });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as { argv: string[]; env: Record<string, string> };
    expect(parsed.argv).toEqual(["open", "http://localhost:3000"]);
    expect(parsed.env).toEqual({
      AGENT_BROWSER_SESSION: "deus-abcd1234-chat0001",
      AGENT_BROWSER_CONFIG: "/tmp/deus-empty.json",
      AGENT_BROWSER_IDLE_TIMEOUT_MS: "900000",
      AGENT_BROWSER_NO_VERSION_CHECK: "1",
    });
  });

  it.each([
    [["--cdp", "9222", "open", "http://localhost:3000"]],
    [["--cdp=9222", "snapshot"]],
    [["--cdp-headers", "{}", "snapshot"]],
    [["--auto-connect", "snapshot"]],
    [["--profile", "/Users/me/Chrome", "open", "http://localhost:3000"]],
    [["-p", "/Users/me/Chrome", "open", "http://localhost:3000"]],
    [["--provider", "browserbase", "open", "http://localhost:3000"]],
    [["--allow-file-access", "open", "file:///etc/passwd"]],
    [["--executable-path", "/bin/sh", "open", "http://localhost:3000"]],
    [["--extension", "/tmp/ext", "open", "http://localhost:3000"]],
    [["--user-data-dir", "/tmp/dir", "open", "http://localhost:3000"]],
    [["--config", "/tmp/other.json", "snapshot"]],
    [["--session", "other-chat", "snapshot"]],
    [["--session=other-chat", "snapshot"]],
    [["--session-name", "persisted", "snapshot"]],
    [["--namespace", "other", "snapshot"]],
    [["--args", "--disable-web-security", "open", "http://localhost:3000"]],
    [["--proxy", "http://127.0.0.1:8080", "open", "http://localhost:3000"]],
    [["--proxy-bypass", "*", "open", "http://localhost:3000"]],
    [["--idle-timeout", "0", "open", "http://localhost:3000"]],
    [["--plugin", "evil", "snapshot"]],
    [["--plugins", "evil", "snapshot"]],
    [["--restore", "open", "http://localhost:3000"]],
    [["--restore-save", "always", "open", "http://localhost:3000"]],
    [["--pin-tab", "open", "http://localhost:3000"]],
    [["close", "--all"]],
    [["--headed", "open", "http://localhost:3000"]],
    [["connect", "9222"]],
    [["profiles"]],
    [["dashboard", "start"]],
    [["plugin", "add", "evil"]],
    [["batch"]],
    [["session", "list"]],
    [["--user-agent", "Mozilla/5.0", "connect", "9222"]],
    [["--headers", "{}", "session", "list"]],
    [["--color-scheme", "dark", "profiles"]],
    [["--device", "iPhone 16", "dashboard", "start"]],
    [["--unknown-leading-flag", "open", "http://localhost:3000"]],
  ])("rejects unsafe invocation %j with exit code 2", async (args) => {
    const { launcher } = await createLauncherFixture();
    const res = runLauncher(launcher, args, LOCKED_ENV);
    expect(res.status).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("is not allowed in a managed Deus session.");
  });

  it("allows normal commands, literal flag-like values after --, and session info", async () => {
    const { launcher } = await createLauncherFixture();
    for (const args of [
      ["snapshot", "-i"],
      ["click", "@e1"],
      ["fill", "@e2", "--", "--cdp"],
      ["--json", "open", "http://localhost:3000"],
      ["--color-scheme", "dark", "open", "http://localhost:3000"],
      ["--user-agent", "CustomUA", "snapshot", "-i"],
      ["session", "info", "--json"],
      ["skills", "get", "core"],
      ["close"],
    ]) {
      const res = runLauncher(launcher, args, LOCKED_ENV);
      expect(res.status, res.stderr).toBe(0);
      const parsed = JSON.parse(res.stdout) as { argv: string[] };
      expect(parsed.argv).toEqual(args);
    }
  });

  it("allows --headed only when DEUS_AGENT_BROWSER_HEADED=1", async () => {
    const { launcher } = await createLauncherFixture();
    const res = runLauncher(launcher, ["--headed", "open", "http://localhost:3000"], {
      ...LOCKED_ENV,
      DEUS_AGENT_BROWSER_HEADED: "1",
    });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as { argv: string[]; env: Record<string, string> };
    expect(parsed.argv).toEqual(["--headed", "open", "http://localhost:3000"]);
    expect(parsed.env.AGENT_BROWSER_HEADED).toBe("1");
  });

  it("passes through directly outside a turn when DEUS_AGENT_BROWSER_SESSION is unset", async () => {
    const { launcher } = await createLauncherFixture();
    const res = runLauncher(launcher, ["--version"], {});
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as { argv: string[] };
    expect(parsed.argv).toEqual(["--version"]);
  });

  it("unlinks an existing hard-linked agent-browser before writing the launcher so node_modules is never corrupted", async () => {
    const target = AGENT_CLI_TARGETS[0];
    const root = mkdtempSync(path.join(os.tmpdir(), "deus-hardlink-stage-"));
    roots.push(root);
    write(
      path.join(root, "bun.lock"),
      `  "${target.agentBrowserPackage}": ["${target.agentBrowserPackage}@0.45.0", "", {}, "sha512-fixture"],\n` +
        `  "agent-device": ["agent-device@0.21.39", "", {}, "sha512-fixture"],`
    );
    write(path.join(root, "node_modules", "agent-device", "bin", "agent-device.mjs"), "");
    const nativeSource = path.join(
      root,
      "node_modules",
      ...target.agentBrowserPackage.split("/"),
      target.agentBrowserEntry
    );
    write(nativeSource, "REAL_NATIVE_BINARY_BYTES", true);

    // Simulate a prior checkout where `agent-browser` was hard-linked directly to the native binary.
    const stagedLauncher = resolveStagedAgentCliPath(root, target.runtimeKey, "agent-browser");
    mkdirSync(path.dirname(stagedLauncher), { recursive: true });
    linkSync(nativeSource, stagedLauncher);

    await prepareAgentClis({ projectRoot: root, runtimeKeys: [target.runtimeKey], log: () => {} });

    const stagedNative = resolveStagedAgentCliPath(root, target.runtimeKey, "agent-browser-bin");
    expect(readFileSync(nativeSource, "utf8")).toBe("REAL_NATIVE_BINARY_BYTES");
    expect(readFileSync(stagedNative, "utf8")).toBe("REAL_NATIVE_BINARY_BYTES");
    expect(readFileSync(stagedLauncher, "utf8")).toContain("DEUS_AGENT_BROWSER_SESSION");
  });
});
