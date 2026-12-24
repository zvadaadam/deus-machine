// The backend starts the real engine against an isolated cache. Its own
// progress observer tells us when to make a new CLI available to shells.
import { execFile } from "node:child_process";
import { lstat, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CliProvisioner } from "@zvada/agent-server/core";
import { expect, it, vi } from "vitest";

vi.mock("../../../../agent-server/agents/environment/shell-env", () => ({
  getShellEnvironment: () => ({ PATH: "/personal/bin" }),
}));

it("does not write launchers through a directory symlink", async () => {
  const home = await mkdtemp(join(tmpdir(), "deus-cli-"));
  try {
    await symlink(home, join(home, "cli-launchers"));
    const { cliLaunchers } = await import("../../../../agent-server/agents/core/cli-launchers");
    expect(await cliLaunchers(home)).toBeUndefined();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("keeps shells in sync with the engine at startup and after installs, without resolving a CLI", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "deus-cli-")));
  const bin = join(home, "cli-launchers");
  const program = join(home, "Ada's $agent");
  const next = join(home, "next");
  const script =
    '#!/bin/sh\nprintf "%s\\n" "$0" "$DISABLE_AUTOUPDATER" "$AGY_CLI_DISABLE_AUTO_UPDATE" "$@"\n';
  await writeFile(program, script, { mode: 0o755 });
  vi.stubEnv("HOME", home);
  vi.stubEnv("DATABASE_PATH", join(home, "deus.db"));
  vi.stubEnv("PATH", `/usr/bin:${bin}:/bin`);
  vi.stubEnv("DISABLE_AUTOUPDATER", "0");
  vi.stubEnv("AGY_CLI_DISABLE_AUTO_UPDATE", "false");
  vi.stubEnv("DEUS_BUNDLED_BIN_DIR", undefined);
  vi.stubEnv("AGENT_SERVER_CACHE_DIR", join(home, "cache"));
  vi.stubEnv("AGENT_SERVER_BUNDLE_DIR", "");
  vi.stubEnv("CODEX_CLI_PATH", program);
  vi.stubEnv("CLAUDE_CLI_PATH", next);
  vi.stubEnv("ANTIGRAVITY_CLI_PATH", "");
  const observe = vi.spyOn(CliProvisioner.prototype, "observe");
  const resolve = vi.spyOn(CliProvisioner.prototype, "resolve");
  const db = await import("../../../src/lib/database");
  const service = await import("../../../src/services/agent/service");
  try {
    db.initDatabase();
    await service.init();
    expect(process.env.PATH).toBe(`/usr/bin:/bin:/personal/bin:${bin}`);
    expect(await readdir(bin)).toEqual(["codex"]);
    const file = await lstat(join(bin, "codex"));
    expect(file.isFile()).toBe(true);
    expect(file.mode & 0o777).toBe(0o755);
    const args = ["two words", "$HOME", "*", ""];
    const { stdout } = await promisify(execFile)("codex", args);
    expect(stdout).toBe([program, "1", "true", ...args, ""].join("\n"));

    const report = observe.mock.calls[0]![0];
    await writeFile(next, script, { mode: 0o755 });
    report({ tool: "claude", phase: "ready", version: "1", receivedBytes: 1 });
    await vi.waitFor(async () => expect((await readdir(bin)).sort()).toEqual(["claude", "codex"]));

    await rm(program);
    report({ tool: "codex", phase: "failed", version: "1", receivedBytes: 0 });
    await vi.waitFor(async () => expect(await readdir(bin)).toEqual(["claude"]));
    expect(resolve).not.toHaveBeenCalled();
  } finally {
    await service.shutdown();
    db.closeDatabase();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
