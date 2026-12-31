import { resolveCliExecutable } from "@shared/lib/cli-path";
import { parseGhAuthStatus } from "@shared/lib/github";
import type { GhCliStatus } from "@shared/types/github";
import { spawn } from "node:child_process";
import os from "node:os";
import { ghAuthChanges } from "@shared/api/workspaces";
import { accountChanged, GITHUB_REPLY } from "./agent/step-waits";
import { publish } from "./streams";
import { AppError } from "../lib/errors";
import { trackProcessGroup } from "@shared/lib/process-groups";
import { ghChildEnv, runGh } from "./gh.service";

interface GhApiUser {
  login?: string;
  name?: string | null;
  avatar_url?: string;
  html_url?: string;
}

function parseGhApiUser(stdout: string): GhApiUser | null {
  try {
    const parsed = JSON.parse(stdout);
    if (parsed && typeof parsed === "object") return parsed as GhApiUser;
    return null;
  } catch {
    return null;
  }
}

export function publishGhAuthChange() {
  publish(ghAuthChanges, {}, null);
}

/** Keep the installation and sign-in answers even when a check fails. */
export async function ghSignInStatus(): Promise<GhCliStatus> {
  const cwd = os.homedir();
  const version = await runGh(["--version"], { cwd, timeoutMs: 2000 });
  if (!version.success)
    return {
      isInstalled: false,
      isAuthenticated: false,
      ...(version.error !== "gh_not_installed" && { checkFailed: true }),
    };
  const result = await runGh(
    ["auth", "status", "--hostname", "github.com", "--active", "--json", "hosts"],
    { cwd, timeoutMs: 5000 }
  );
  if (result.success) return parseGhAuthStatus(result.stdout);
  return {
    isInstalled: true,
    isAuthenticated: false,
    ...(result.error !== "gh_not_authenticated" && { checkFailed: true }),
  };
}

/** The profile is optional. Offline, the login from auth status still stands. */
export async function getGhIdentity(): Promise<GhCliStatus> {
  const account = await ghSignInStatus();
  if (!account.isAuthenticated) return account;
  accountChanged("github", GITHUB_REPLY);
  const cwd = os.homedir();
  const apiResult = await runGh(["api", "user"], { cwd, timeoutMs: 5000 });
  const user = apiResult.success ? parseGhApiUser(apiResult.stdout) : null;

  return {
    isInstalled: true,
    isAuthenticated: true,
    login: user?.login ?? account.login,
    displayName: user?.name ?? null,
    avatarUrl: user?.avatar_url ?? null,
    htmlUrl: user?.html_url ?? null,
  };
}

interface GhLogin {
  /** gh's one-time code and the page to enter it on. */
  code: Promise<{ code: string; url: string }>;
  /** Resolves once gh has signed in. */
  done: Promise<void>;
  finished: boolean;
}

/** The sign-in under way, or the last one. */
let login: GhLogin | null = null;

/**
 * Sign this computer's GitHub CLI in to github.com with GitHub's device flow
 * (`gh auth login --web`, which also copies the code to this computer's
 * clipboard). Outside a terminal gh opens no browser: it prints a one-time code
 * and the page to enter it on, and this answers with them, so any client can
 * show them. gh then waits for the person, ten minutes at most; `ghLoginDone`
 * waits with it. Asked again while one is under way, it answers that one's code.
 */
export function startGhLogin(): Promise<{ code: string; url: string }> {
  if (login && !login.finished) return login.code;
  const child = spawn(
    resolveCliExecutable("gh"),
    [
      "auth",
      "login",
      "--hostname",
      "github.com",
      "--git-protocol",
      "https",
      "--web",
      "--clipboard",
    ],
    {
      cwd: os.homedir(),
      env: ghChildEnv(),
      timeout: 10 * 60_000,
      stdio: ["ignore", "pipe", "pipe"],
      // Its own group, so the backend's shutdown stops it (stopProcessGroups).
      detached: true,
    }
  );
  const untrack = trackProcessGroup(child.pid);
  let output = "";
  let showCode!: (value: { code: string; url: string }) => void;
  let failCode!: (error: Error) => void;
  const entry: GhLogin = {
    code: new Promise((resolve, reject) => ((showCode = resolve), (failCode = reject))),
    done: new Promise((resolve, reject) => {
      const fail = (message: string) => {
        const error = new AppError(502, message);
        failCode(error);
        reject(error);
      };
      child.on("error", (error: NodeJS.ErrnoException) =>
        fail(error.code === "ENOENT" ? "GitHub CLI not found" : error.message)
      );
      child.on("close", (status) => {
        entry.finished = true;
        publishGhAuthChange();
        accountChanged("github");
        untrack();
        const last = output.trim().split("\n").pop();
        if (status !== 0) {
          return fail(
            child.killed
              ? "GitHub sign-in timed out"
              : `GitHub sign-in did not complete: ${last || `gh exited with ${status}`}`
          );
        }
        failCode(new AppError(502, "GitHub CLI ended its sign-in without a one-time code"));
        resolve();
      });
    }),
    finished: false,
  };
  // Only whole lines: gh's own code line, and its line naming the device page on github.com.
  const read = (chunk: Buffer) => {
    output += chunk.toString();
    const lines = output.split("\n").slice(0, -1);
    const find = (line: RegExp) => lines.map((text) => line.exec(text.trim())?.[1]).find(Boolean);
    const code = find(/one-time code\W+([A-Z0-9]{4}-[A-Z0-9]{4})\b/i);
    const url = find(
      /^Open this URL to continue in your web browser: (https:\/\/github\.com\/\S+)$/
    );
    if (code && url) showCode({ code, url });
  };
  child.stdout.on("data", read);
  child.stderr.on("data", read);
  // Nobody may wait for the end; its failure is then this sign-in's, not the process's.
  entry.done.catch(() => {});
  login = entry;
  return entry.code;
}

/** The end of the sign-in `startGhLogin` began. */
export function ghLoginDone(): Promise<void> {
  if (!login) throw new AppError(409, "No GitHub sign-in was started");
  return login.done;
}

/** Sign the active github.com account out of this computer's GitHub CLI. */
export async function logoutGh(): Promise<void> {
  const account = await ghSignInStatus();
  if (!account.isAuthenticated || !account.login) {
    throw new AppError(409, "No active GitHub CLI account found");
  }
  const result = await runGh(
    ["auth", "logout", "--hostname", "github.com", "--user", account.login],
    { cwd: os.homedir(), timeoutMs: 15_000 }
  );
  if (!result.success) {
    throw new AppError(
      502,
      result.error === "timeout"
        ? "GitHub sign-out timed out"
        : `GitHub sign-out did not complete: ${result.message}`
    );
  }
  publishGhAuthChange();
}
