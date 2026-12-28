import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { AGENT_BROWSER_PLATFORM_PACKAGES } from "../../../shared/lib/agent-browser-platform";
import { stagedBinDir } from "../../../shared/lib/cli-path";
import { AGENT_CLI_TARGETS, prepareAgentClis } from "../../../scripts/runtime/agent-clis";

// Only the archive download is offline. Exercise tar and Electron's real resource copier.
vi.mock("../../../scripts/runtime/lib/release-archive.mjs", () => ({
  releaseArchive: async (url: string, archive: string) => {
    const dir = path.dirname(archive);
    const name = path.basename(url, ".tar.gz");
    write(path.join(dir, name, "rg"), "ripgrep", true);
    execFileSync("tar", ["-czf", archive, "-C", dir, name]);
    return archive;
  },
}));

const require = createRequire(import.meta.url);
const { assertPackagedBin } = require("../../../scripts/runtime/electron-builder-after-pack.cjs");
const { FileMatcher, copyFiles } = require("app-builder-lib/out/fileMatcher.js");
const guide = readFileSync(
  new URL("../../../scripts/runtime/agent-browser-skills/core/SKILL.md", import.meta.url),
  "utf8"
);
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
  const root = mkdtempSync(path.join(os.tmpdir(), "deus-tools-"));
  roots.push(root);
  write(
    path.join(root, "bun.lock"),
    `  "${target.agentBrowser.pkg}": ["${target.agentBrowser.pkg}@0.45.0", "", {}, "sha512-fixture"],\n` +
      `  "agent-device": ["agent-device@0.21.39", "", {}, "sha512-fixture"],`
  );
  write(path.join(root, "node_modules", "agent-device", "bin", "agent-device.mjs"), "");
  write(
    path.join(
      root,
      "node_modules",
      ...target.agentBrowser.pkg.split("/"),
      target.agentBrowser.entry
    ),
    "agent-browser",
    true
  );
  const binDir = stagedBinDir(root, target.runtimeKey);
  write(path.join(binDir, "agent-browser-skills/stale/SKILL.md"), "stale");
  write(path.join(binDir, "claude"), "stale", true);
  write(path.join(binDir, "codex-runtime/bin/codex"), "stale", true);
  symlinkSync("codex-runtime/bin/codex", path.join(binDir, "codex"));
  symlinkSync("codex-runtime/codex-path/rg", path.join(binDir, "rg"));
  await prepareAgentClis({ projectRoot: root, runtimeKeys: [target.runtimeKey], log: () => {} });
  return { root, binDir };
}

describe("bundled tools", () => {
  it.each(AGENT_CLI_TARGETS)(
    "keeps agent CLIs out of dev and packaged PATH for $runtimeKey",
    async (target) => {
      const { root, binDir } = await stage(target);
      write(path.join(binDir, "deus-runtime"), "runtime", true);
      write(path.join(binDir, "gh"), "gh", true);
      assertPackagedBin(binDir);
      for (const name of ["claude", "codex", "codex-runtime"]) {
        write(
          path.join(binDir, name === "codex-runtime" ? "codex-runtime/bin/codex" : name),
          "must not ship"
        );
      }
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
      const bin = path.join(packaged, "bin");
      assertPackagedBin(bin);
      write(path.join(bin, "unexpected"), "");
      expect(() => assertPackagedBin(bin)).toThrow("unexpected");
      expect(readFileSync(path.join(packaged, "bin/rg"), "utf8")).toBe("ripgrep");
      expect(readFileSync(path.join(packaged, "bin/agent-browser"), "utf8")).toContain(
        "DEUS_AGENT_BROWSER_SESSION"
      );
      expect(readFileSync(path.join(packaged, "bin/agent-browser-bin"), "utf8")).toBe(
        "agent-browser"
      );
      expect(readFileSync(path.join(bin, "agent-browser-skills/core/SKILL.md"), "utf8")).toBe(
        guide
      );
      expect(existsSync(path.join(bin, "agent-browser-skills/stale"))).toBe(false);
      expect(existsSync(path.join(packaged, "bin/index.js.map"))).toBe(false);
    }
  );
});

describe("locked agent-browser launcher", () => {
  it("documents only commands, subcommands and flags the pinned CLI knows", () => {
    const platform =
      `${process.platform}-${process.arch}` as keyof typeof AGENT_BROWSER_PLATFORM_PACKAGES;
    const { pkg, entry } = AGENT_BROWSER_PLATFORM_PACKAGES[platform];
    const binary = require.resolve(`${pkg}/${entry}`);
    const help = (...args: string[]) =>
      execFileSync(binary, [...args, "--help"], {
        encoding: "utf8",
        env: { HOME: os.tmpdir(), AGENT_BROWSER_NO_VERSION_CHECK: "1" },
      });
    const global = help();
    // Read the indented loop examples just like the inline commands.
    const examples = guide.replace(/^ {4}(agent-browser [^#\n]+)/gm, "`$1`");
    for (const [, example] of examples.matchAll(/`(?:agent-browser )?([^`]+)`/g)) {
      if (["<command> --help", "&&", "alert", "confirm"].includes(example)) continue;
      const [command, arg] = example.split(" ");
      const usage = command.startsWith("-") ? global : help(command);
      if (!command.startsWith("-")) expect(usage).toContain(`agent-browser ${command} - `);
      if (arg && /^[a-z]+$/.test(arg) && command !== "scroll") {
        expect(usage, example).toMatch(new RegExp(`^  ${arg} `, "m"));
      }
      for (const [, flag] of example.matchAll(/(?:^|\s)(--?[\w-]+)/g)) {
        expect(usage, example).toMatch(new RegExp(`^ +${flag}[, ]`, "m"));
      }
    }
  });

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

  it("refuses every invocation listed under What this session refuses", async () => {
    const { launcher } = await createLauncherFixture();
    const section = guide.split("## What this session refuses")[1].split("##")[0];
    const names = [...section.matchAll(/`([^`]+)`/g)];
    expect(names.length).toBeGreaterThanOrEqual(10);
    for (const [, name] of names) {
      const res = runLauncher(launcher, name.split(" "), LOCKED_ENV);
      expect(res.status, name).toBe(2);
      expect(res.stderr).toContain(`'${name}' is not allowed in a managed Deus session.`);
    }
  });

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
      AGENT_BROWSER_SKILLS_DIR: "/tmp/other-skills",
    });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as { argv: string[]; env: Record<string, string> };
    expect(parsed.argv).toEqual(["open", "http://localhost:3000"]);
    expect(parsed.env).toEqual({
      AGENT_BROWSER_SESSION: "deus-abcd1234-chat0001",
      AGENT_BROWSER_SKILLS_DIR: path.join(path.dirname(launcher), "agent-browser-skills"),
      AGENT_BROWSER_CONFIG: "/tmp/deus-empty.json",
      AGENT_BROWSER_IDLE_TIMEOUT_MS: "900000",
      AGENT_BROWSER_NO_VERSION_CHECK: "1",
    });
  });

  it.each([
    "auth",
    "batch",
    "connect",
    "profiles",
    "dashboard",
    "plugin",
    "plugins",
    "record",
    "session list",
  ])("refuses %s with or without leading options", async (name) => {
    const { launcher } = await createLauncherFixture();
    for (const prefix of [
      [],
      ["--json"],
      ["--json", "false"],
      ["--json", "true"],
      ["--hide-scrollbars"],
      ["--max-output", "5"],
      ["--"],
    ]) {
      const args = [...prefix, ...name.split(" ")];
      const res = runLauncher(launcher, args, LOCKED_ENV);
      expect(res.status, args.join(" ")).toBe(2);
      expect(res.stderr).toContain(`'${name}' is not allowed in a managed Deus session.`);
    }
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
    [["dashboard", "start"]],
    [["plugin", "add", "evil"]],
    [["--user-agent", "record", "snapshot"]],
    [["session", "--json", "list"]],
    [["session", "--json", "false", "list"]],
    [["session", "--max-output", "5", "list"]],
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
      ["open", "http://localhost:3000"],
      ["open", "https://example.com/auth"],
      ["snapshot", "-i"],
      ["snapshot", "-i", "--json"],
      ["--json", "snapshot"],
      ["--json", "false", "snapshot"],
      ["click", "@e1"],
      ["fill", "@e3", "true"],
      ["fill", "@e3", "auth"],
      ["fill", "@e2", "--", "--cdp"],
      ["type", "@e1", "record"],
      ["find", "text", "list"],
      ["find", "text", "auth"],
      ["--json", "open", "http://localhost:3000"],
      ["--hide-scrollbars", "false", "screenshot", "out.png"],
      ["--max-output", "500", "read"],
      ["--color-scheme", "dark", "open", "http://localhost:3000"],
      ["--user-agent", "CustomUA", "snapshot", "-i"],
      ["session"],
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
    const env = {
      AGENT_BROWSER_SKILLS_DIR: "/tmp/other-skills",
      AGENT_BROWSER_SESSION: "personal",
    };
    const res = runLauncher(launcher, ["--version"], env);
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ argv: ["--version"], env });
  });

  it("unlinks an existing hard-linked agent-browser before writing the launcher so node_modules is never corrupted", async () => {
    const target = AGENT_CLI_TARGETS[0];
    const root = mkdtempSync(path.join(os.tmpdir(), "deus-hardlink-stage-"));
    roots.push(root);
    write(
      path.join(root, "bun.lock"),
      `  "${target.agentBrowser.pkg}": ["${target.agentBrowser.pkg}@0.45.0", "", {}, "sha512-fixture"],\n` +
        `  "agent-device": ["agent-device@0.21.39", "", {}, "sha512-fixture"],`
    );
    write(path.join(root, "node_modules", "agent-device", "bin", "agent-device.mjs"), "");
    const nativeSource = path.join(
      root,
      "node_modules",
      ...target.agentBrowser.pkg.split("/"),
      target.agentBrowser.entry
    );
    write(nativeSource, "REAL_NATIVE_BINARY_BYTES", true);

    // Simulate a prior checkout where `agent-browser` was hard-linked directly to the native binary.
    const stagedLauncher = path.join(stagedBinDir(root, target.runtimeKey), "agent-browser");
    mkdirSync(path.dirname(stagedLauncher), { recursive: true });
    linkSync(nativeSource, stagedLauncher);

    await prepareAgentClis({ projectRoot: root, runtimeKeys: [target.runtimeKey], log: () => {} });

    const stagedNative = path.join(stagedBinDir(root, target.runtimeKey), "agent-browser-bin");
    expect(readFileSync(nativeSource, "utf8")).toBe("REAL_NATIVE_BINARY_BYTES");
    expect(readFileSync(stagedNative, "utf8")).toBe("REAL_NATIVE_BINARY_BYTES");
    expect(readFileSync(stagedLauncher, "utf8")).toContain("DEUS_AGENT_BROWSER_SESSION");
  });
});
