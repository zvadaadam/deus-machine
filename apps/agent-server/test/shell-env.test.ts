import { describe, it, expect, vi, beforeEach } from "vitest";

// Must mock child_process before importing the module under test
const mockExecFileSync = vi.fn();
vi.mock("child_process", () => ({
  execFileSync: mockExecFileSync,
}));

describe("getShellEnvironment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset the module to clear the cached shellEnvironment
    vi.resetModules();
  });

  async function importFresh() {
    return import("../agents/environment/shell-env");
  }

  it("parses environment variables from shell output", async () => {
    mockExecFileSync.mockReturnValue(
      "some startup output\n_SHELL_ENV_DELIMITER_PATH=/usr/bin:/usr/local/bin\nHOME=/home/test\n_SHELL_ENV_DELIMITER_\n"
    );

    const { getShellEnvironment } = await importFresh();
    const env = getShellEnvironment();

    expect(env.PATH).toBe("/usr/bin:/usr/local/bin");
    expect(env.HOME).toBe("/home/test");
  });

  it("strips sign-ins that would replace the accounts Deus manages", async () => {
    mockExecFileSync.mockReturnValue(
      "_SHELL_ENV_DELIMITER_ANTHROPIC_API_KEY=sk-123\nANTHROPIC_AUTH_TOKEN=t\nGH_TOKEN=ghp_1\nPATH=/usr/bin\n_SHELL_ENV_DELIMITER_"
    );

    const { getShellEnvironment } = await importFresh();
    const env = getShellEnvironment();

    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
  });

  it("strips OPENAI_API_KEY from environment", async () => {
    mockExecFileSync.mockReturnValue(
      "_SHELL_ENV_DELIMITER_OPENAI_API_KEY=sk-456\nPATH=/usr/bin\n_SHELL_ENV_DELIMITER_"
    );

    const { getShellEnvironment } = await importFresh();
    const env = getShellEnvironment();

    expect(env.OPENAI_API_KEY).toBeUndefined();
  });

  it("strips CLAUDE_CODE_USE_BEDROCK from environment", async () => {
    mockExecFileSync.mockReturnValue(
      "_SHELL_ENV_DELIMITER_CLAUDE_CODE_USE_BEDROCK=1\nPATH=/usr/bin\n_SHELL_ENV_DELIMITER_"
    );

    const { getShellEnvironment } = await importFresh();
    const env = getShellEnvironment();

    expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
  });

  it("strips CLAUDE_CODE_USE_VERTEX from environment", async () => {
    mockExecFileSync.mockReturnValue(
      "_SHELL_ENV_DELIMITER_CLAUDE_CODE_USE_VERTEX=1\nPATH=/usr/bin\n_SHELL_ENV_DELIMITER_"
    );

    const { getShellEnvironment } = await importFresh();
    const env = getShellEnvironment();

    expect(env.CLAUDE_CODE_USE_VERTEX).toBeUndefined();
  });

  it("caches the result after first call", async () => {
    mockExecFileSync.mockReturnValue("_SHELL_ENV_DELIMITER_PATH=/usr/bin\n_SHELL_ENV_DELIMITER_");

    const { getShellEnvironment } = await importFresh();

    const first = getShellEnvironment();
    const second = getShellEnvironment();

    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    expect(first).toBe(second); // Same reference
  });

  it("caches an empty environment when the login shell fails", async () => {
    mockExecFileSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("shell timed out"), { signal: "SIGKILL" });
    });

    const { getShellEnvironment } = await importFresh();
    expect(getShellEnvironment()).toEqual({});
    expect(getShellEnvironment()).toEqual({});
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  });

  it("handles empty environment section", async () => {
    mockExecFileSync.mockReturnValue("_SHELL_ENV_DELIMITER__SHELL_ENV_DELIMITER_");

    const { getShellEnvironment } = await importFresh();
    const env = getShellEnvironment();

    expect(Object.keys(env).length).toBe(0);
  });

  it("handles missing delimiter (returns empty object)", async () => {
    mockExecFileSync.mockReturnValue("no delimiters here");

    const { getShellEnvironment } = await importFresh();
    const env = getShellEnvironment();

    expect(Object.keys(env).length).toBe(0);
  });

  it("asks the person's shell", async () => {
    const originalShell = process.env.SHELL;
    process.env.SHELL = "/opt/their-shell";

    mockExecFileSync.mockReturnValue("_SHELL_ENV_DELIMITER_PATH=/usr/bin\n_SHELL_ENV_DELIMITER_");

    const { getShellEnvironment } = await importFresh();
    getShellEnvironment();

    // execFileSync receives the shell as first arg, flags as second arg
    expect(mockExecFileSync).toHaveBeenCalledWith(
      "/opt/their-shell",
      expect.arrayContaining(["-ilc"]),
      expect.any(Object)
    );

    if (originalShell === undefined) {
      delete process.env.SHELL;
    } else {
      process.env.SHELL = originalShell;
    }
  });

  it("puts dev tools first on PATH without choosing the engine's CLIs", async () => {
    vi.stubEnv("DEUS_BUNDLED_BIN_DIR", "/staged");
    vi.stubEnv("DEUS_PACKAGED", undefined);
    vi.stubEnv("CLAUDE_CLI_PATH", undefined);
    vi.stubEnv("CODEX_CLI_PATH", "/custom/codex");
    vi.stubEnv("PATH", "/usr/bin:/staged");
    mockExecFileSync.mockReturnValue("_SHELL_ENV_DELIMITER_PATH=/extra/bin\n_SHELL_ENV_DELIMITER_");
    try {
      const { applyShellEnvironment } = await import("../agents/environment");
      applyShellEnvironment();
      expect(process.env.PATH).toBe("/staged:/usr/bin:/extra/bin");
      expect(process.env.CLAUDE_CLI_PATH).toBeUndefined();
      expect(process.env.CODEX_CLI_PATH).toBe("/custom/codex");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("imports the installed app's shell PATH without replacing Claude or Codex", async () => {
    vi.stubEnv("CLAUDE_CLI_PATH", undefined);
    vi.stubEnv("CODEX_CLI_PATH", undefined);
    vi.stubEnv("ANTIGRAVITY_CLI_PATH", undefined);
    vi.stubEnv("DEUS_PACKAGED", "1");
    vi.stubEnv("PATH", "/App/Resources/bin:/usr/bin:/bin");
    mockExecFileSync.mockReturnValue(
      "_SHELL_ENV_DELIMITER_PATH=/opt/homebrew/bin:/usr/bin\nCLAUDE_CLI_PATH=/old/claude\nCODEX_CLI_PATH=/old/codex\nANTIGRAVITY_CLI_PATH=/custom/agy\n_SHELL_ENV_DELIMITER_"
    );
    try {
      const { applyShellEnvironment } = await import("../agents/environment");
      applyShellEnvironment();
      expect(process.env.PATH).toBe("/App/Resources/bin:/usr/bin:/bin:/opt/homebrew/bin");
      expect(process.env.CLAUDE_CLI_PATH).toBeUndefined();
      expect(process.env.CODEX_CLI_PATH).toBeUndefined();
      expect(process.env.ANTIGRAVITY_CLI_PATH).toBe("/custom/agy");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["backend first", "shell first"])(
    "keeps shell and inherited proxy exclusions in both spellings, %s",
    async (order) => {
      vi.stubEnv("NO_PROXY", "inherited.example");
      vi.stubEnv("no_proxy", "");
      mockExecFileSync.mockReturnValue(
        "_SHELL_ENV_DELIMITER_NO_PROXY=.corp.internal\nno_proxy=.lab.internal\n_SHELL_ENV_DELIMITER_"
      );
      try {
        const { configureBackendEnv } = await import("../../backend/runtime-env");
        const { applyShellEnvironment } = await import("../agents/environment");
        if (order === "shell first") applyShellEnvironment();
        configureBackendEnv();
        expect(process.env.no_proxy?.split(",")).toContain("inherited.example");
        if (order === "backend first") applyShellEnvironment();
        expect(new Set(process.env.no_proxy?.split(","))).toEqual(
          new Set([
            "inherited.example",
            ".corp.internal",
            ".lab.internal",
            "localhost",
            "127.0.0.1",
            "::1",
            "[::1]",
          ])
        );
        expect(process.env.NO_PROXY).toBe(process.env.no_proxy);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  it.each(["inherited", "login shell"])(
    "preserves an explicit wildcard from the %s",
    async (source) => {
      vi.stubEnv("NO_PROXY", source === "inherited" ? "*" : "inherited.example");
      vi.stubEnv("no_proxy", "lower.example");
      mockExecFileSync.mockReturnValue(
        "_SHELL_ENV_DELIMITER_no_proxy=" +
          (source === "login shell" ? "*" : ".corp.internal") +
          "\n_SHELL_ENV_DELIMITER_"
      );
      try {
        const { configureBackendEnv } = await import("../../backend/runtime-env");
        const { applyShellEnvironment } = await import("../agents/environment");
        configureBackendEnv();
        applyShellEnvironment();
        expect([process.env.NO_PROXY, process.env.no_proxy]).toEqual(["*", "*"]);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );
});
