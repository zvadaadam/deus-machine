import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { vi, describe, it, expect, beforeEach, afterAll } from "vitest";

// ─── Hoisted mocks (vi.mock factories run before imports) ─────────

const { mockExecFileAsync, mockGetGitRemoteUrl, mockRunGit } = vi.hoisted(() => {
  const mockExecFileAsync = vi.fn<
    (
      cmd: string,
      args: string[],
      options?: { env?: Record<string, string | undefined>; [key: string]: unknown }
    ) => Promise<{ stdout: string; stderr?: string }>
  >(() => Promise.resolve({ stdout: "", stderr: "" }));
  const mockGetGitRemoteUrl = vi.fn();
  return { mockExecFileAsync, mockGetGitRemoteUrl, mockRunGit: vi.fn() };
});

vi.mock("child_process", () => ({
  execFile: vi.fn(),
}));

vi.mock("util", () => ({
  promisify: () => mockExecFileAsync,
}));

vi.mock("@shared/lib/git-process", () => ({ runGit: mockRunGit }));

vi.mock("../../../src/lib/git-remotes", () => ({
  getGitRemoteUrl: mockGetGitRemoteUrl,
}));

import {
  classifyCheck,
  getPrStatus,
  getPrStatusForRemoteBranch,
  runGh,
  FAILING_CONCLUSIONS,
  PENDING_STATUSES,
} from "../../../src/services/gh.service";

const originalBundledBinDir = process.env.DEUS_BUNDLED_BIN_DIR;

beforeEach(() => {
  vi.clearAllMocks();
  // Force resolveBundledCliPath to a non-existent dir so it returns null even
  // when a dev machine has staged binaries at process.cwd()/dist/runtime/...
  process.env.DEUS_BUNDLED_BIN_DIR = "/nonexistent/deus-test-bundled-bin";
  mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });
  mockGetGitRemoteUrl.mockImplementation(async (_workspacePath: string, remote: string) => {
    if (remote === "origin") return "https://github.com/expo/echo-backend.git";
    return null;
  });
});

afterAll(() => {
  if (originalBundledBinDir === undefined) delete process.env.DEUS_BUNDLED_BIN_DIR;
  else process.env.DEUS_BUNDLED_BIN_DIR = originalBundledBinDir;
});

// ─── Constants ────────────────────────────────────────────────────

describe("FAILING_CONCLUSIONS", () => {
  it.each(["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "CANCELLED"])(
    "contains %s",
    (conclusion) => {
      expect(FAILING_CONCLUSIONS.has(conclusion)).toBe(true);
    }
  );

  it.each(["SUCCESS", "NEUTRAL", "SKIPPED"])("does not contain %s", (conclusion) => {
    expect(FAILING_CONCLUSIONS.has(conclusion)).toBe(false);
  });
});

describe("PENDING_STATUSES", () => {
  it.each(["PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"])("contains %s", (status) => {
    expect(PENDING_STATUSES.has(status)).toBe(true);
  });

  it("does not contain COMPLETED", () => {
    expect(PENDING_STATUSES.has("COMPLETED")).toBe(false);
  });
});

// ─── classifyCheck ────────────────────────────────────────────────

describe("classifyCheck", () => {
  describe("CheckRun (default __typename)", () => {
    it.each([
      ["FAILURE", "failing"],
      ["TIMED_OUT", "failing"],
      ["CANCELLED", "failing"],
    ] as const)("returns failing for conclusion %s", (conclusion, expected) => {
      expect(classifyCheck({ conclusion })).toBe(expected);
    });

    it.each([
      ["null (still running)", null],
      ["STALE", "STALE"],
    ] as const)("returns pending for conclusion %s", (_label, conclusion) => {
      expect(classifyCheck({ conclusion })).toBe("pending");
    });

    it.each(["IN_PROGRESS", "QUEUED"])("returns pending for status %s", (status) => {
      expect(classifyCheck({ status })).toBe("pending");
    });

    it.each(["SUCCESS", "NEUTRAL", "SKIPPED"])(
      "returns passing for conclusion %s",
      (conclusion) => {
        expect(classifyCheck({ conclusion })).toBe("passing");
      }
    );
  });

  describe('StatusContext (__typename: "StatusContext")', () => {
    it.each([
      ["FAILURE", "failing"],
      ["ERROR", "failing"],
      ["PENDING", "pending"],
      ["EXPECTED", "pending"],
      ["SUCCESS", "passing"],
    ] as const)("state %s returns %s", (state, expected) => {
      expect(classifyCheck({ __typename: "StatusContext", state })).toBe(expected);
    });
  });
});

// ─── runGh ────────────────────────────────────────────────────────

describe("runGh", () => {
  it("returns trimmed stdout on success", async () => {
    mockExecFileAsync.mockResolvedValue({ stdout: "  some output\n", stderr: "" });

    const result = await runGh(["pr", "list"], { cwd: "/workspace" });

    expect(result).toEqual({ success: true, stdout: "some output" });
  });

  it("passes correct args to execFileAsync", async () => {
    mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });

    await runGh(["pr", "list", "--json", "number"], { cwd: "/workspace", timeoutMs: 10000 });

    expect(mockExecFileAsync).toHaveBeenCalledWith(
      "gh",
      ["pr", "list", "--json", "number"],
      expect.objectContaining({
        cwd: "/workspace",
        encoding: "utf-8",
        timeout: 10000,
      })
    );
  });

  it("uses default 5000ms timeout when not specified", async () => {
    mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });

    await runGh(["pr", "list"], { cwd: "/workspace" });

    expect(mockExecFileAsync).toHaveBeenCalledWith(
      "gh",
      ["pr", "list"],
      expect.objectContaining({ timeout: 5000 })
    );
  });

  it("sets GIT_TERMINAL_PROMPT=0 and GH_PROMPT_DISABLED=1 in env", async () => {
    mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });

    await runGh(["pr", "list"], { cwd: "/workspace" });

    const callEnv = mockExecFileAsync.mock.calls[0][2]?.env ?? {};
    expect(callEnv.GIT_TERMINAL_PROMPT).toBe("0");
    expect(callEnv.GH_PROMPT_DISABLED).toBe("1");
    expect(callEnv.GH_NO_UPDATE_NOTIFIER).toBe("1");
  });

  it("prefers the bundled gh executable when present", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "deus-gh-service-"));
    const bundledGhPath = path.join(dir, "gh");
    process.env.DEUS_BUNDLED_BIN_DIR = dir;
    mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });

    try {
      writeFileSync(bundledGhPath, "");
      chmodSync(bundledGhPath, 0o755);

      await runGh(["pr", "list"], { cwd: "/workspace" });

      expect(mockExecFileAsync).toHaveBeenCalledWith(
        bundledGhPath,
        ["pr", "list"],
        expect.any(Object)
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves inherited PATH without adding global install fallbacks", async () => {
    const originalPath = process.env.PATH;
    process.env.PATH = "/usr/bin:/bin";
    mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });

    try {
      await runGh(["pr", "list"], { cwd: "/workspace" });

      const callEnv = mockExecFileAsync.mock.calls[0][2]?.env ?? {};
      expect(callEnv.PATH).toBe("/nonexistent/deus-test-bundled-bin:/usr/bin:/bin");
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  it("uses only bundled and system PATH entries in packaged runtime mode", async () => {
    const originalPath = process.env.PATH;
    process.env.DEUS_PACKAGED = "1";
    process.env.DEUS_BUNDLED_BIN_DIR = "/Applications/Deus.app/Contents/Resources/bin";
    process.env.PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin";
    mockExecFileAsync.mockResolvedValue({ stdout: "", stderr: "" });

    try {
      await runGh(["pr", "list"], { cwd: "/workspace" });

      const callEnv = mockExecFileAsync.mock.calls[0][2]?.env ?? {};
      expect(mockExecFileAsync.mock.calls[0][0]).toBe(
        "/Applications/Deus.app/Contents/Resources/bin/gh"
      );
      expect(callEnv.PATH).toBe(
        "/Applications/Deus.app/Contents/Resources/bin:/usr/bin:/bin:/usr/sbin:/sbin"
      );
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      delete process.env.DEUS_PACKAGED;
    }
  });

  it("returns gh_not_installed when ENOENT", async () => {
    const err = Object.assign(new Error("spawn gh ENOENT"), {
      code: "ENOENT",
      killed: false,
      stderr: "",
      stdout: "",
    });
    mockExecFileAsync.mockRejectedValue(err);

    const result = await runGh(["pr", "list"], { cwd: "/workspace" });

    expect(result).toEqual({
      success: false,
      error: "gh_not_installed",
      message: "GitHub CLI (gh) is not installed",
    });
  });

  it("returns timeout when process is killed", async () => {
    const err = Object.assign(new Error("killed"), {
      killed: true,
      code: null,
      stderr: "",
      stdout: "",
    });
    mockExecFileAsync.mockRejectedValue(err);

    const result = await runGh(["pr", "list"], { cwd: "/workspace" });

    expect(result).toEqual({
      success: false,
      error: "timeout",
      message: "GitHub CLI command timed out",
    });
  });

  it("recognizes gh's authentication-required exit code", async () => {
    mockExecFileAsync.mockRejectedValue(Object.assign(new Error(), { code: 4 }));

    expect(await runGh(["pr", "list"], {})).toMatchObject({
      success: false,
      error: "gh_not_authenticated",
    });
  });

  it("returns unknown error for other exec failures", async () => {
    const err = Object.assign(new Error("something went wrong"), {
      killed: false,
      code: 1,
      stderr: "fatal: repository not found",
      stdout: "",
    });
    mockExecFileAsync.mockRejectedValue(err);

    const result = await runGh(["pr", "list"], { cwd: "/workspace" });

    expect(result).toEqual({
      success: false,
      error: "unknown",
      message: "fatal: repository not found",
    });
  });

  it("returns unknown error for non-exec errors", async () => {
    mockExecFileAsync.mockRejectedValue(new TypeError("unexpected"));

    const result = await runGh(["pr", "list"], { cwd: "/workspace" });

    expect(result).toEqual({
      success: false,
      error: "unknown",
      message: "unexpected",
    });
  });
});

// ─── getPrStatus ─────────────────────────────────────────────────

describe("getPrStatus", () => {
  it.each([
    [1, "HTTP 403: Forbidden", "unknown"],
    [1, "HTTP 404: Not found", "unknown"],
    [1, "GraphQL: Could not resolve the repository. (repository)", "unknown"],
    [1, "dial tcp: connection refused", "unknown"],
    [4, "", "gh_not_authenticated"],
    ["ENOENT", "", "gh_not_installed"],
    [null, "", "timeout"],
  ] as const)("reports a failed lookup (exit %s, %s)", async (code, stderr, error) => {
    mockExecFileAsync.mockRejectedValueOnce(
      Object.assign(new Error(), { code, stderr, killed: code === null })
    );
    expect(await getPrStatusForRemoteBranch("https://github.com/test/project", "work")).toEqual({
      has_pr: false,
      conclusive: false,
      error,
    });
  });

  it("keeps a failed fork lookup inconclusive when the other repository has no PR", async () => {
    mockRunGit.mockResolvedValueOnce("work");
    mockGetGitRemoteUrl.mockImplementation(
      async (_path, name) => `https://github.com/${name}/project`
    );
    mockExecFileAsync
      .mockResolvedValueOnce({ stdout: "[]" })
      .mockRejectedValueOnce(new Error("Failed"));
    expect(await getPrStatus("/workspace")).toEqual({
      has_pr: false,
      conclusive: false,
      error: "unknown",
    });
  });

  it("does not call GitHub for a local-only project", async () => {
    mockRunGit.mockResolvedValueOnce("main\n").mockResolvedValueOnce("");
    mockGetGitRemoteUrl.mockResolvedValue(null);

    expect(await getPrStatus("/workspace")).toEqual({
      has_pr: false,
      conclusive: false,
      no_remote: true,
      error: null,
    });
    expect(mockExecFileAsync).not.toHaveBeenCalled();
  });

  it("still lets gh resolve a custom-named remote", async () => {
    mockGetGitRemoteUrl.mockResolvedValue(null);
    mockRunGit.mockResolvedValueOnce("main\n").mockResolvedValueOnce("github\n");
    mockExecFileAsync.mockResolvedValueOnce({ stdout: "[]", stderr: "" });

    expect(await getPrStatus("/workspace")).toMatchObject({
      has_pr: false,
      conclusive: true,
      error: null,
    });
    expect(mockExecFileAsync.mock.calls[0][0]).toBe("gh");
  });

  it("looks up the PR by workspace branch without author filtering", async () => {
    const pr = {
      number: 720,
      baseRefName: "release/next",
      title: "feat(web): unify iOS popover styling",
      url: "https://github.com/expo/echo-backend/pull/720",
      state: "OPEN",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      statusCheckRollup: [],
      reviewDecision: null,
      isDraft: false,
    };
    mockRunGit.mockResolvedValueOnce("adam-zvada/fe/popup-consistency\n");
    mockExecFileAsync.mockResolvedValueOnce({ stdout: JSON.stringify([pr]), stderr: "" });

    const result = await getPrStatus("/workspace");

    expect(result).toMatchObject({
      has_pr: true,
      pr_number: 720,
      base_branch: "release/next",
      pr_url: "https://github.com/expo/echo-backend/pull/720",
      pr_state: "open",
    });
    expect(mockExecFileAsync).toHaveBeenCalledWith(
      "gh",
      expect.arrayContaining(["--head", "adam-zvada/fe/popup-consistency"]),
      expect.any(Object)
    );
    const args = mockExecFileAsync.mock.calls[0][1];
    expect(args[args.indexOf("--json") + 1].split(",")).toContain("baseRefName");
    expect(args).not.toContain("--author");
  });
});
