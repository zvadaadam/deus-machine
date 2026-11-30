import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const { mockRecentlyOpenedValue } = vi.hoisted(() => ({
  mockRecentlyOpenedValue: { value: undefined as string | undefined },
}));

vi.mock("../../../src/lib/sqlite", () => ({
  openSqliteDatabase: () => ({
    prepare: () => ({
      get: () =>
        mockRecentlyOpenedValue.value ? { value: mockRecentlyOpenedValue.value } : undefined,
    }),
    close: () => undefined,
  }),
}));

import {
  interleaveRecentProjects,
  isIgnoredRecentProjectPath,
  listRecentProjects,
  readClaudeProjects,
} from "../../../src/services/recent-projects.service";

const tempRoots: string[] = [];

function createTempRoot(): string {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "deus-recent-projects-"));
  tempRoots.push(tempRoot);
  return tempRoot;
}

function getEditorStateDbPath(homeDir: string, appName: string): string {
  if (process.platform === "darwin") {
    return path.join(
      homeDir,
      "Library",
      "Application Support",
      appName,
      "User",
      "globalStorage",
      "state.vscdb"
    );
  }

  return path.join(homeDir, ".config", appName, "User", "globalStorage", "state.vscdb");
}

afterEach(() => {
  mockRecentlyOpenedValue.value = undefined;
  for (const tempRoot of tempRoots.splice(0)) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

function initRepoWithCommit(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  writeFileSync(path.join(repoDir, "README.md"), "# test\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });
}

describe("recent-projects.service", () => {
  it("reads Claude project roots from JSONL session data", async () => {
    const tempRoot = createTempRoot();
    const homeDir = path.join(tempRoot, "home");
    const projectsDir = path.join(homeDir, ".claude", "projects");
    const actualProject = path.join(homeDir, "Developer", "rabat-v3");
    const nestedWorkspace = path.join(actualProject, "src-tauri");
    const claudeProjectDir = path.join(projectsDir, "-Users-deus-Developer-rabat-v3");
    const sessionDir = path.join(claudeProjectDir, "session-1", "subagents");

    mkdirSync(nestedWorkspace, { recursive: true });
    execFileSync("git", ["init"], { cwd: actualProject });
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      path.join(sessionDir, "agent-1.jsonl"),
      `${JSON.stringify({ cwd: nestedWorkspace, type: "user" })}\n`
    );

    const canonicalProjectRoot = realpathSync(actualProject);

    expect(await readClaudeProjects(projectsDir, { homeDir })).toEqual([
      { path: canonicalProjectRoot, name: "rabat-v3", source: "claude" },
    ]);
  });

  it("prefers the newest cwd from the tail of reused Claude session logs", async () => {
    const tempRoot = createTempRoot();
    const homeDir = path.join(tempRoot, "home");
    const projectsDir = path.join(homeDir, ".claude", "projects");
    const oldProject = path.join(homeDir, "Developer", "old-project");
    const newProject = path.join(homeDir, "Developer", "new-project");
    const sessionDir = path.join(projectsDir, "project-1", "session-1", "subagents");

    mkdirSync(oldProject, { recursive: true });
    mkdirSync(newProject, { recursive: true });
    execFileSync("git", ["init"], { cwd: oldProject });
    execFileSync("git", ["init"], { cwd: newProject });
    mkdirSync(sessionDir, { recursive: true });

    const noise = new Array(2000).fill(JSON.stringify({ type: "noise" })).join("\n");
    writeFileSync(
      path.join(sessionDir, "agent-1.jsonl"),
      [
        JSON.stringify({ cwd: oldProject, type: "user" }),
        noise,
        JSON.stringify({ cwd: newProject, type: "assistant" }),
      ].join("\n") + "\n"
    );

    const canonicalNewProject = realpathSync(newProject);

    expect(await readClaudeProjects(projectsDir, { homeDir })).toEqual([
      { path: canonicalNewProject, name: "new-project", source: "claude" },
    ]);
  });

  it("keeps the first full JSONL record when the suffix starts on a newline", async () => {
    const tempRoot = createTempRoot();
    const homeDir = path.join(tempRoot, "home");
    const projectsDir = path.join(homeDir, ".claude", "projects");
    const boundaryProject = path.join(homeDir, "Developer", "boundary-project");
    const sessionDir = path.join(projectsDir, "project-boundary", "session-1");
    const sessionFile = path.join(sessionDir, "agent.jsonl");

    mkdirSync(boundaryProject, { recursive: true });
    execFileSync("git", ["init"], { cwd: boundaryProject });
    mkdirSync(sessionDir, { recursive: true });

    const cwdLine = JSON.stringify({ cwd: boundaryProject, type: "assistant" });
    const suffixPrefix = `\n${cwdLine}\n`;
    const filler = "x".repeat(16 * 1024 - suffixPrefix.length);
    writeFileSync(sessionFile, "p".repeat(32) + suffixPrefix + filler);

    const canonicalProject = realpathSync(boundaryProject);

    expect(await readClaudeProjects(projectsDir, { homeDir })).toEqual([
      { path: canonicalProject, name: "boundary-project", source: "claude" },
    ]);
  });

  it("orders Claude projects by newest session activity, not project directory mtime", async () => {
    const tempRoot = createTempRoot();
    const homeDir = path.join(tempRoot, "home");
    const projectsDir = path.join(homeDir, ".claude", "projects");
    const projectA = path.join(homeDir, "Developer", "project-a");
    const projectB = path.join(homeDir, "Developer", "project-b");
    const claudeProjectA = path.join(projectsDir, "project-a");
    const claudeProjectB = path.join(projectsDir, "project-b");
    const fileA = path.join(claudeProjectA, "session-1", "agent.jsonl");
    const fileB = path.join(claudeProjectB, "session-1", "agent.jsonl");

    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    execFileSync("git", ["init"], { cwd: projectA });
    execFileSync("git", ["init"], { cwd: projectB });
    mkdirSync(path.dirname(fileA), { recursive: true });
    mkdirSync(path.dirname(fileB), { recursive: true });
    writeFileSync(fileA, `${JSON.stringify({ cwd: projectA })}\n`);
    writeFileSync(fileB, `${JSON.stringify({ cwd: projectB })}\n`);

    const now = Date.now() / 1000;
    utimesSync(fileA, now, now);
    utimesSync(fileB, now - 120, now - 120);
    utimesSync(claudeProjectA, now - 300, now - 300);
    utimesSync(claudeProjectB, now, now);

    const canonicalProjectA = realpathSync(projectA);
    const canonicalProjectB = realpathSync(projectB);

    expect(await readClaudeProjects(projectsDir, { homeDir })).toEqual([
      { path: canonicalProjectA, name: "project-a", source: "claude" },
      { path: canonicalProjectB, name: "project-b", source: "claude" },
    ]);
  });

  it("reads editor workspace entries from recent projects", async () => {
    const tempRoot = createTempRoot();
    const homeDir = path.join(tempRoot, "home");
    const projectRoot = path.join(homeDir, "Developer", "workspace-project");
    const workspaceConfigPath = path.join(projectRoot, "workspace.code-workspace");
    const cursorDbPath = getEditorStateDbPath(homeDir, "Cursor");

    mkdirSync(projectRoot, { recursive: true });
    execFileSync("git", ["init"], { cwd: projectRoot });
    writeFileSync(workspaceConfigPath, "{}");
    mkdirSync(path.dirname(cursorDbPath), { recursive: true });
    writeFileSync(cursorDbPath, "");

    mockRecentlyOpenedValue.value = JSON.stringify({
      entries: [
        {
          workspace: {
            configPath: pathToFileURL(workspaceConfigPath).href,
          },
        },
      ],
    });

    const canonicalProjectRoot = realpathSync(projectRoot);

    expect(await listRecentProjects({ homeDir, limit: 5 })).toContainEqual({
      path: canonicalProjectRoot,
      name: "workspace-project",
      source: "cursor",
    });
  });

  it("filters obvious non-project paths from onboarding discovery", () => {
    expect(isIgnoredRecentProjectPath("/", { homeDir: "/Users/deus" })).toBe(true);
    expect(isIgnoredRecentProjectPath("/Users/deus", { homeDir: "/Users/deus" })).toBe(true);
    expect(
      isIgnoredRecentProjectPath("/Applications/Example.app", { homeDir: "/Users/deus" })
    ).toBe(true);
    expect(
      isIgnoredRecentProjectPath("/Users/deus/Developer/project", { homeDir: "/Users/deus" })
    ).toBe(false);
  });

  it("resolves linked git worktrees and nested worktree folders back to their primary repository", async () => {
    const tempRoot = createTempRoot();
    const homeDir = path.join(tempRoot, "home");
    const primaryRepo = path.join(homeDir, "Developer", "primary-app");
    const externalWorktree = path.join(homeDir, "Worktrees", "primary-app-feature");
    const deusWorktree = path.join(primaryRepo, ".deus", "orbit");
    const nestedInWorktree = path.join(externalWorktree, "packages", "ui");
    const cursorDbPath = getEditorStateDbPath(homeDir, "Cursor");

    initRepoWithCommit(primaryRepo);
    execFileSync("git", ["worktree", "add", "-b", "feature/a", externalWorktree], {
      cwd: primaryRepo,
    });
    execFileSync("git", ["worktree", "add", "-b", "feature/b", deusWorktree], {
      cwd: primaryRepo,
    });
    mkdirSync(nestedInWorktree, { recursive: true });
    mkdirSync(path.dirname(cursorDbPath), { recursive: true });
    writeFileSync(cursorDbPath, "");

    mockRecentlyOpenedValue.value = JSON.stringify({
      entries: [
        { folderUri: pathToFileURL(nestedInWorktree).href },
        { folderUri: pathToFileURL(deusWorktree).href },
        { folderUri: pathToFileURL(primaryRepo).href },
      ],
    });

    const canonicalPrimary = realpathSync(primaryRepo);
    const results = await listRecentProjects({ homeDir, limit: 10 });

    expect(results).toEqual([
      {
        path: canonicalPrimary,
        name: "primary-app",
        source: "cursor",
      },
    ]);
  });

  it("keeps canonical primary repository paths when the recorded path already equals realpath", async () => {
    const tempRoot = createTempRoot();
    const homeDir = path.join(tempRoot, "home");
    const primaryRepo = path.join(homeDir, "Developer", "canonical-app");
    const cursorDbPath = getEditorStateDbPath(homeDir, "Cursor");

    initRepoWithCommit(primaryRepo);
    const canonicalPrimary = realpathSync(primaryRepo);
    mkdirSync(path.dirname(cursorDbPath), { recursive: true });
    writeFileSync(cursorDbPath, "");

    mockRecentlyOpenedValue.value = JSON.stringify({
      entries: [{ folderUri: pathToFileURL(canonicalPrimary).href }],
    });

    expect(await listRecentProjects({ homeDir, limit: 10 })).toEqual([
      {
        path: canonicalPrimary,
        name: "canonical-app",
        source: "cursor",
      },
    ]);
  });

  it("deduplicates worktrees across Claude history and editor history to one primary repo", async () => {
    const tempRoot = createTempRoot();
    const homeDir = path.join(tempRoot, "home");
    const primaryRepo = path.join(homeDir, "Developer", "shared-repo");
    const worktreeA = path.join(primaryRepo, ".deus", "alpha");
    const worktreeB = path.join(homeDir, "tmp-wt", "beta");
    const projectsDir = path.join(homeDir, ".claude", "projects");
    const sessionA = path.join(projectsDir, "wt-alpha", "session-1");
    const sessionB = path.join(projectsDir, "wt-beta", "session-1");
    const cursorDbPath = getEditorStateDbPath(homeDir, "Cursor");

    initRepoWithCommit(primaryRepo);
    execFileSync("git", ["worktree", "add", "-b", "wt/alpha", worktreeA], { cwd: primaryRepo });
    execFileSync("git", ["worktree", "add", "-b", "wt/beta", worktreeB], { cwd: primaryRepo });

    mkdirSync(sessionA, { recursive: true });
    mkdirSync(sessionB, { recursive: true });
    writeFileSync(path.join(sessionA, "agent.jsonl"), `${JSON.stringify({ cwd: worktreeA })}\n`);
    writeFileSync(path.join(sessionB, "agent.jsonl"), `${JSON.stringify({ cwd: worktreeB })}\n`);

    mkdirSync(path.dirname(cursorDbPath), { recursive: true });
    writeFileSync(cursorDbPath, "");
    mockRecentlyOpenedValue.value = JSON.stringify({
      entries: [{ folderUri: pathToFileURL(worktreeB).href }],
    });

    const canonicalPrimary = realpathSync(primaryRepo);
    const claudeResults = await readClaudeProjects(projectsDir, { homeDir });
    expect(claudeResults).toEqual([
      { path: canonicalPrimary, name: "shared-repo", source: "claude" },
    ]);

    const combined = await listRecentProjects({ homeDir, limit: 10 });
    expect(combined).toHaveLength(1);
    expect(combined[0]?.path).toBe(canonicalPrimary);
    expect(combined[0]?.name).toBe("shared-repo");
  });

  it("skips bare repositories, worktrees of bare repositories, and non-git directories", async () => {
    const tempRoot = createTempRoot();
    const homeDir = path.join(tempRoot, "home");
    const sourceRepo = path.join(tempRoot, "seed-repo");
    const bareRepo = path.join(homeDir, "Developer", "mirror.git");
    const bareWorktree = path.join(homeDir, "Developer", "mirror-wt");
    const plainDir = path.join(homeDir, "Developer", "notes");
    const cursorDbPath = getEditorStateDbPath(homeDir, "Cursor");

    initRepoWithCommit(sourceRepo);
    execFileSync("git", ["clone", "--bare", sourceRepo, bareRepo]);
    execFileSync("git", ["--git-dir", bareRepo, "worktree", "add", "-b", "wt/bare", bareWorktree]);
    mkdirSync(plainDir, { recursive: true });

    mkdirSync(path.dirname(cursorDbPath), { recursive: true });
    writeFileSync(cursorDbPath, "");
    mockRecentlyOpenedValue.value = JSON.stringify({
      entries: [
        { folderUri: pathToFileURL(bareRepo).href },
        { folderUri: pathToFileURL(bareWorktree).href },
        { folderUri: pathToFileURL(plainDir).href },
      ],
    });

    expect(await listRecentProjects({ homeDir, limit: 10 })).toEqual([]);
  });

  it("skips a bare repository named .git and linked worktrees attached to it", async () => {
    const tempRoot = createTempRoot();
    const homeDir = path.join(tempRoot, "home");
    const sourceRepo = path.join(tempRoot, "seed-repo");
    const containerDir = path.join(homeDir, "Developer", "container");
    const bareDotGitRepo = path.join(containerDir, ".git");
    const linkedWorktree = path.join(containerDir, "wt-feature");
    const externalWorktree = path.join(homeDir, "Worktrees", "bare-dot-git-wt");
    const cursorDbPath = getEditorStateDbPath(homeDir, "Cursor");

    initRepoWithCommit(sourceRepo);
    mkdirSync(containerDir, { recursive: true });
    execFileSync("git", ["clone", "--bare", sourceRepo, bareDotGitRepo]);
    execFileSync("git", [
      "--git-dir",
      bareDotGitRepo,
      "worktree",
      "add",
      "-b",
      "wt/a",
      linkedWorktree,
    ]);
    execFileSync("git", [
      "--git-dir",
      bareDotGitRepo,
      "worktree",
      "add",
      "-b",
      "wt/b",
      externalWorktree,
    ]);

    mkdirSync(path.dirname(cursorDbPath), { recursive: true });
    writeFileSync(cursorDbPath, "");
    mockRecentlyOpenedValue.value = JSON.stringify({
      entries: [
        { folderUri: pathToFileURL(containerDir).href },
        { folderUri: pathToFileURL(bareDotGitRepo).href },
        { folderUri: pathToFileURL(linkedWorktree).href },
        { folderUri: pathToFileURL(externalWorktree).href },
      ],
    });

    expect(await listRecentProjects({ homeDir, limit: 10 })).toEqual([]);
  });

  it("interleaves sources so one app cannot crowd out the others", () => {
    const merged = interleaveRecentProjects(
      [
        [
          { path: "/cursor-1", name: "cursor-1", source: "cursor" },
          { path: "/cursor-2", name: "cursor-2", source: "cursor" },
          { path: "/cursor-3", name: "cursor-3", source: "cursor" },
        ],
        [{ path: "/vscode-1", name: "vscode-1", source: "vscode" }],
        [
          { path: "/claude-1", name: "claude-1", source: "claude" },
          { path: "/claude-2", name: "claude-2", source: "claude" },
        ],
      ],
      5
    );

    expect(merged).toEqual([
      { path: "/cursor-1", name: "cursor-1", source: "cursor" },
      { path: "/vscode-1", name: "vscode-1", source: "vscode" },
      { path: "/claude-1", name: "claude-1", source: "claude" },
      { path: "/cursor-2", name: "cursor-2", source: "cursor" },
      { path: "/claude-2", name: "claude-2", source: "claude" },
    ]);
  });
});
