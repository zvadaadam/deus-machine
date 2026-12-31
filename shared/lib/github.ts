import type { GhCliStatus } from "../types/github";

/** Parse a git remote URL (SSH or HTTPS) into OWNER/REPO format. */
export function parseGitHubRepo(url: string): string | null {
  const sshMatch = url.match(/git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/);
  if (sshMatch) return sshMatch[1];

  const httpsMatch = url.match(/https?:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/);
  if (httpsMatch) return httpsMatch[1];

  return null;
}

/** A GitHub App install link from the network, only if it is the github.com page it claims to be. */
export function githubInstallUrl(url: string | undefined): string {
  const parsed = URL.parse(url ?? "");
  if (parsed?.protocol !== "https:" || parsed.hostname !== "github.com")
    throw new Error("GitHub connection returned an invalid installation link.");
  return parsed.toString();
}

/** Read the active github.com account from `gh auth status --active --json hosts`. */
export function parseGhAuthStatus(stdout: string): GhCliStatus {
  const signedOut = { isInstalled: true, isAuthenticated: false };
  try {
    const { hosts } = JSON.parse(stdout) as {
      hosts: Record<string, Array<{ active?: boolean; login?: string; state?: string }>>;
    };
    if (!hosts || typeof hosts !== "object") return { ...signedOut, checkFailed: true };
    const account = hosts["github.com"]?.find((entry) => entry.active);
    if (account?.state !== "success") return signedOut;
    return { isInstalled: true, isAuthenticated: true, login: account.login ?? null };
  } catch {
    return { ...signedOut, checkFailed: true };
  }
}
