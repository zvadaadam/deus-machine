import { runGit } from "@shared/lib/git-process";
import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  type Dirent,
} from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { basename, dirname, join, resolve } from "node:path";
import type { RecentProject } from "@shared/types/onboarding";
import { openSqliteDatabase } from "../lib/sqlite";

const RECENT_PROJECT_LIMIT = 100;
const CLAUDE_JSONL_SCAN_BYTES = 16 * 1024;
const GIT_ROOT_TIMEOUT_MS = 1500;

interface ReaderOptions {
  homeDir?: string;
  maxProjects?: number;
  maxGitProbes?: number;
  gitProbeState?: { count: number };
}

interface ListRecentProjectsOptions extends ReaderOptions {
  limit?: number;
  readers?: {
    cursor?: () => RecentProject[];
    vscode?: () => RecentProject[];
    claude?: () => RecentProject[];
  };
}

interface JsonlSuffixRead {
  contents: string;
  truncated: boolean;
}

function hasProjectCapacity(projects: RecentProject[], options: ReaderOptions): boolean {
  return projects.length < (options.maxProjects ?? RECENT_PROJECT_LIMIT);
}

function hasGitProbeBudgetRemaining(options: ReaderOptions): boolean {
  if (options.maxGitProbes == null) return true;
  return (options.gitProbeState?.count ?? 0) < options.maxGitProbes;
}

function consumeGitProbeBudget(options: ReaderOptions): boolean {
  if (options.maxGitProbes == null) return true;

  const probeState = options.gitProbeState;
  if (!probeState || probeState.count >= options.maxGitProbes) {
    return false;
  }

  probeState.count += 1;
  return true;
}

interface ClaudeSessionFile {
  path: string;
  mtimeMs: number;
}

interface ResolvedClaudeProject {
  path: string;
  activityMtimeMs: number;
}

function parseFileUriPath(uri: string): string | null {
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

function getEditorStateDbPath(appName: string, homeDir: string): string {
  if (process.platform === "darwin") {
    return join(
      homeDir,
      "Library",
      "Application Support",
      appName,
      "User",
      "globalStorage",
      "state.vscdb"
    );
  }

  return join(homeDir, ".config", appName, "User", "globalStorage", "state.vscdb");
}

export function isIgnoredRecentProjectPath(fsPath: string, options: ReaderOptions = {}): boolean {
  if (!fsPath) return true;

  if (!fsPath.startsWith("/")) return true;
  if (fsPath === "/" || fsPath === (options.homeDir ?? homedir())) return true;
  if (fsPath.endsWith(".app")) return true;

  return false;
}

function isExistingDirectory(fsPath: string): boolean {
  try {
    return statSync(fsPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve any path inside a git repository or linked worktree to its primary
 * working-tree root using Git's own `--git-common-dir`.
 *
 * Linked worktrees share `<primary>/.git` as their common git directory, so
 * resolving `commonDir` relative to `cwd` collapses any worktree back to its
 * primary repository. Bare repositories, worktrees attached to bare repos, and
 * non-standard/detached common dirs without a `.git` directory are skipped.
 */
async function resolvePrimaryRepoRoot(candidatePath: string): Promise<string | null> {
  if (!isExistingDirectory(candidatePath)) return null;

  let output: string;
  try {
    output = await runGit(["rev-parse", "--show-toplevel", "--git-common-dir"], {
      cwd: candidatePath,
      timeoutMs: GIT_ROOT_TIMEOUT_MS,
    });
  } catch {
    return null;
  }

  const lines = output.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length !== 2) return null;

  const [topLevel, commonDir] = lines;
  if (!topLevel || !commonDir) return null;

  const resolvedCommonDir = resolve(candidatePath, commonDir);
  if (basename(resolvedCommonDir) !== ".git") return null;
  if (!isExistingDirectory(resolvedCommonDir)) return null;

  try {
    const primaryRoot = realpathSync(dirname(resolvedCommonDir));
    if (!isExistingDirectory(primaryRoot)) return null;
    if (realpathSync(topLevel) !== primaryRoot) {
      const primaryOutput = await runGit(
        ["rev-parse", "--is-bare-repository", "--is-inside-work-tree", "--show-toplevel"],
        {
          cwd: primaryRoot,
          timeoutMs: GIT_ROOT_TIMEOUT_MS,
        }
      );
      const primaryLines = primaryOutput.replace(/\r?\n$/, "").split(/\r?\n/);
      if (
        primaryLines.length !== 3 ||
        primaryLines[0] !== "false" ||
        primaryLines[1] !== "true" ||
        !primaryLines[2] ||
        realpathSync(primaryLines[2]) !== primaryRoot
      ) {
        return null;
      }
    }
    return primaryRoot;
  } catch {
    return null;
  }
}

async function pushProject(
  projects: RecentProject[],
  seenPaths: Set<string>,
  project: RecentProject,
  options: ReaderOptions = {}
): Promise<void> {
  if (!hasProjectCapacity(projects, options)) return;
  if (seenPaths.has(project.path)) return;
  if (isIgnoredRecentProjectPath(project.path, options)) return;
  if (!isExistingDirectory(project.path)) return;
  if (!consumeGitProbeBudget(options)) return;

  const projectRoot = await resolvePrimaryRepoRoot(project.path);
  if (!projectRoot) return;
  if (seenPaths.has(projectRoot)) return;
  if (isIgnoredRecentProjectPath(projectRoot, options)) return;

  seenPaths.add(projectRoot);
  projects.push({
    ...project,
    path: projectRoot,
    name: basename(projectRoot),
  });
}

async function readVscdbProjects(
  dbPath: string,
  source: "cursor" | "vscode",
  options: ReaderOptions
): Promise<RecentProject[]> {
  if (!existsSync(dbPath)) return [];
  if (!hasGitProbeBudgetRemaining(options)) return [];

  try {
    const db = openSqliteDatabase(dbPath, { readonly: true });
    let row: { value: string } | undefined;
    try {
      row = db
        .prepare("SELECT value FROM ItemTable WHERE key = 'history.recentlyOpenedPathsList'")
        .get() as typeof row;
    } finally {
      db.close();
    }

    if (!row?.value) return [];

    const seenPaths = new Set<string>();
    const projects: RecentProject[] = [];
    const data = JSON.parse(row.value) as {
      entries?: Array<{ folderUri?: string; workspace?: { configPath?: string } }>;
    };

    for (const entry of data.entries ?? []) {
      if (!hasProjectCapacity(projects, options) || !hasGitProbeBudgetRemaining(options)) {
        break;
      }

      const folderUri = entry.folderUri;
      if (folderUri && folderUri.startsWith("file://")) {
        const fsPath = parseFileUriPath(folderUri);
        if (fsPath) {
          await pushProject(
            projects,
            seenPaths,
            { path: fsPath, name: basename(fsPath), source },
            options
          );
        }
      }

      const workspaceUri = entry.workspace?.configPath;
      if (!workspaceUri || !workspaceUri.startsWith("file://")) continue;

      const workspaceConfigPath = parseFileUriPath(workspaceUri);
      if (!workspaceConfigPath) continue;

      const workspaceRoot = dirname(workspaceConfigPath);
      await pushProject(
        projects,
        seenPaths,
        { path: workspaceRoot, name: basename(workspaceRoot), source },
        options
      );
    }

    return projects;
  } catch {
    return [];
  }
}

function sortDirentsByMtime(dirents: Dirent[], parentDir: string): Dirent[] {
  return [...dirents].sort((left, right) => {
    const leftTime = statSync(join(parentDir, left.name)).mtimeMs;
    const rightTime = statSync(join(parentDir, right.name)).mtimeMs;
    return rightTime - leftTime;
  });
}

function readJsonlSuffix(filePath: string, maxBytes = CLAUDE_JSONL_SCAN_BYTES): JsonlSuffixRead {
  const fileSize = statSync(filePath).size;
  const start = Math.max(0, fileSize - maxBytes);
  const fileDescriptor = openSync(filePath, "r");

  try {
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fileDescriptor, buffer, 0, maxBytes, start);
    return {
      contents: buffer.subarray(0, bytesRead).toString("utf8"),
      truncated: start > 0,
    };
  } finally {
    closeSync(fileDescriptor);
  }
}

function extractClaudeCwdFromJsonl(filePath: string): string | null {
  try {
    const { contents, truncated } = readJsonlSuffix(filePath);
    const lines = contents.split("\n").filter(Boolean);

    if (truncated && !contents.startsWith("\n") && lines.length > 0) {
      lines.shift();
    }

    for (const line of lines.reverse()) {
      try {
        const record = JSON.parse(line) as { cwd?: string };
        if (typeof record.cwd === "string" && record.cwd.length > 0) {
          return record.cwd;
        }
      } catch {
        // Ignore partial or malformed lines
      }
    }
  } catch {
    return null;
  }

  return null;
}

function getClaudeSessionJsonlFiles(sessionDir: string): ClaudeSessionFile[] {
  const files: ClaudeSessionFile[] = [];
  const candidateDirs = [sessionDir, join(sessionDir, "subagents")];

  for (const candidateDir of candidateDirs) {
    if (!existsSync(candidateDir)) continue;

    for (const entry of readdirSync(candidateDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;

      const filePath = join(candidateDir, entry.name);
      files.push({ path: filePath, mtimeMs: statSync(filePath).mtimeMs });
    }
  }

  return files.sort((left, right) => right.mtimeMs - left.mtimeMs);
}

function resolveClaudeProject(
  projectDir: string,
  options: ReaderOptions = {}
): ResolvedClaudeProject | null {
  if (!existsSync(projectDir)) return null;

  try {
    const sessionEntries = readdirSync(projectDir, { withFileTypes: true }).filter((entry) =>
      entry.isDirectory()
    );
    const jsonlFiles = sessionEntries
      .flatMap((entry) => getClaudeSessionJsonlFiles(join(projectDir, entry.name)))
      .sort((left, right) => right.mtimeMs - left.mtimeMs);

    for (const jsonlFile of jsonlFiles) {
      const cwd = extractClaudeCwdFromJsonl(jsonlFile.path);
      if (!cwd) continue;
      if (isIgnoredRecentProjectPath(cwd, options)) continue;
      if (!existsSync(cwd)) continue;

      return {
        path: cwd,
        activityMtimeMs: jsonlFile.mtimeMs,
      };
    }
  } catch {
    return null;
  }

  return null;
}

export async function readClaudeProjects(
  dir: string,
  options: ReaderOptions = {}
): Promise<RecentProject[]> {
  if (!existsSync(dir)) return [];
  if (!hasGitProbeBudgetRemaining(options)) return [];

  const seenPaths = new Set<string>();
  const projects: RecentProject[] = [];

  try {
    const entries = sortDirentsByMtime(
      readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()),
      dir
    );
    const resolvedProjects = entries
      .map((entry) => resolveClaudeProject(join(dir, entry.name), options))
      .filter((project): project is ResolvedClaudeProject => project !== null)
      .sort((left, right) => right.activityMtimeMs - left.activityMtimeMs);

    for (const project of resolvedProjects) {
      if (!hasProjectCapacity(projects, options) || !hasGitProbeBudgetRemaining(options)) {
        break;
      }

      await pushProject(
        projects,
        seenPaths,
        { path: project.path, name: basename(project.path), source: "claude" },
        options
      );
    }
  } catch {
    return [];
  }

  return projects;
}

export function interleaveRecentProjects(
  projectLists: RecentProject[][],
  limit = RECENT_PROJECT_LIMIT
): RecentProject[] {
  const queues = projectLists.map((projects) => [...projects]);
  const seenPaths = new Set<string>();
  const merged: RecentProject[] = [];

  while (merged.length < limit && queues.some((queue) => queue.length > 0)) {
    for (const queue of queues) {
      while (queue.length > 0) {
        const nextProject = queue.shift()!;
        if (seenPaths.has(nextProject.path)) continue;
        seenPaths.add(nextProject.path);
        merged.push(nextProject);
        break;
      }

      if (merged.length >= limit) break;
    }
  }

  return merged;
}

export async function listRecentProjects(
  options: ListRecentProjectsOptions = {}
): Promise<RecentProject[]> {
  const homeDir = options.homeDir ?? homedir();
  const limit = options.limit ?? RECENT_PROJECT_LIMIT;
  const readerOptions = {
    homeDir,
    maxProjects: Math.max(limit * 2, 20),
    maxGitProbes: Math.max(limit * 3, 30),
    gitProbeState: { count: 0 },
  } satisfies ReaderOptions;

  const cursorProjects =
    options.readers?.cursor?.() ??
    (await readVscdbProjects(getEditorStateDbPath("Cursor", homeDir), "cursor", readerOptions));

  const vscodeProjects =
    options.readers?.vscode?.() ??
    (await readVscdbProjects(getEditorStateDbPath("Code", homeDir), "vscode", readerOptions));

  const claudeProjects =
    options.readers?.claude?.() ??
    (await readClaudeProjects(join(homeDir, ".claude/projects"), readerOptions));

  return interleaveRecentProjects([cursorProjects, vscodeProjects, claudeProjects], limit);
}
