/**
 * GitHub origin parsing, shared by the backend and the settings UI.
 *
 * These two must agree: the backend decides whether it can mint a GitHub App
 * installation token for a repo, and Settings tells the user whether the
 * installed App covers it. When the UI used looser regexes it claimed a repo
 * was uncovered — and asked for a PAT — for origins the backend handled fine.
 */

/**
 * Normalize scp-style and ssh:// git remotes to their https form.
 *
 * Sandboxes carry no ssh keys — https clones work anonymously for public
 * repos and via the org's `github_token` secret for private ones (agnt's
 * git-auth step writes https credentials and already rewrites ssh→https,
 * but only WHEN a token exists; normalizing here makes public ssh-origin
 * repos work with no token at all).
 */
export function httpsOrigin(url: string): string {
  const scp = /^git@([^:]+):(.+?)(?:\.git)?$/.exec(url);
  if (scp) return `https://${scp[1]}/${scp[2]}`;
  const ssh = /^ssh:\/\/(?:git@)?([^/]+)\/(.+?)(?:\.git)?$/.exec(url);
  if (ssh) return `https://${ssh[1]}/${ssh[2]}`;
  return url;
}

/** Matches AGNT's persisted repository identity; ordering is part of the lookup. */
export function normalizeRepoRef(ref: string): string {
  return ref
    .trim()
    .toLowerCase()
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}

/**
 * `owner/name` when the origin really is GitHub, else null.
 *
 * Parsed, never substring-matched: `/github\.com[/:]…/` also matches
 * `https://evil.example/github.com/a/b`, which would mint a GitHub App
 * installation token and hand it to a workspace that clones from — and so
 * sends the token to — an unrelated host.
 */
export function githubRepoSlug(originUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(httpsOrigin(originUrl));
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.hostname !== "github.com" && url.hostname !== "www.github.com") return null;
  const parts = url.pathname
    .replace(/\.git$/, "")
    .split("/")
    .filter(Boolean);
  if (parts.length !== 2) return null;
  return `${parts[0]}/${parts[1]}`;
}

/**
 * `owner/name` from what a person types for a GitHub repository: `owner/name`,
 * or a github.com address (https or ssh). Null for anything else. The add
 * dialog enables Add on it and the backend refuses on it: one rule.
 */
export function parseGithubRepository(input: string): string | null {
  const value = input.trim();
  const slug = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)
    ? value.replace(/\.git$/, "")
    : githubRepoSlug(value);
  // `.` and `..` (or any run of dots) name no owner and no repository.
  if (!slug || slug.split("/").some((segment) => /^\.*$/.test(segment))) return null;
  return slug;
}

/** The project that already is this repository (`owner/name`), if one is. */
export function projectForRepository<T extends { git_origin_url?: string | null }>(
  slug: string,
  projects: readonly T[]
): T | undefined {
  const key = normalizeRepoRef(`https://github.com/${slug}`);
  return projects.find(
    (project) =>
      !!project.git_origin_url && normalizeRepoRef(httpsOrigin(project.git_origin_url)) === key
  );
}

export interface ParsedGitRepoRef {
  /** Normalized grouping key, stable across scheme, `.git`, trailing slashes, and case. */
  key: string;
  /** Short repository name (e.g. `"deus-machine"`, `"my-app"`). */
  shortName: string;
  /** Namespace-qualified name when available (e.g. `"zvadaadam/deus-machine"`, `"org/sub/my-app"`). */
  qualifiedName: string | null;
  /** Host-qualified name when parsed from a URL or SCP remote (e.g. `"github.com/zvadaadam/deus-machine"`). */
  hostQualifiedName: string | null;
  /** True when the input was a git URL or SCP remote (`https://`, `http://`, `ssh://`, `git://`, `user@host:path`). */
  isUrl: boolean;
}

const SCP_REMOTE = /^[A-Za-z0-9_.-]+@([^:/\s]+):(.+)$/;
const GIT_URL_SCHEME = /^(?:https?|ssh|git):\/\//i;

function stripGitSuffix(segment: string): string {
  const stripped = segment.replace(/\.git$/i, "");
  return stripped || segment;
}

/**
 * Parse a git repository reference — GitHub/GitLab/Bitbucket/custom HTTPS, HTTP,
 * SSH, git://, SCP-style (`git@host:owner/repo.git`), `owner/repo`, or bare name —
 * into a normalized grouping key and clean display components.
 */
export function parseGitRepoRef(raw: string): ParsedGitRepoRef | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;

  const ghSlug = githubRepoSlug(trimmed);
  if (ghSlug) {
    const [owner, rawRepo] = ghSlug.split("/");
    const shortName = stripGitSuffix(rawRepo!);
    const qualifiedName = `${owner}/${shortName}`;
    return {
      key: normalizeRepoRef(`https://github.com/${qualifiedName}`),
      shortName,
      qualifiedName,
      hostQualifiedName: `github.com/${qualifiedName}`,
      isUrl: true,
    };
  }

  let urlCandidate: string | null = null;
  const scp = SCP_REMOTE.exec(trimmed);
  if (scp) {
    urlCandidate = `https://${scp[1]}/${scp[2]!.replace(/^\/+/, "")}`;
  } else if (GIT_URL_SCHEME.test(trimmed)) {
    urlCandidate = httpsOrigin(trimmed);
  }

  if (urlCandidate) {
    try {
      const url = new URL(urlCandidate);
      const rawSegments = url.pathname.split("/").filter(Boolean);
      const host = url.host.toLowerCase();
      if (rawSegments.length === 0) {
        return {
          key: normalizeRepoRef(trimmed),
          shortName: host,
          qualifiedName: null,
          hostQualifiedName: null,
          isUrl: true,
        };
      }
      const segments = rawSegments.map((seg, i) =>
        i === rawSegments.length - 1 ? stripGitSuffix(seg) : seg
      );
      const shortName = segments[segments.length - 1]!;
      const qualifiedName = segments.length >= 2 ? segments.join("/") : null;
      const protocol = url.protocol === "http:" ? "http:" : "https:";
      const normalizedUrl = `${protocol}//${host}/${segments.join("/")}`;
      return {
        key: normalizeRepoRef(normalizedUrl),
        shortName,
        qualifiedName,
        hostQualifiedName: `${host}/${segments.join("/")}`,
        isUrl: true,
      };
    } catch {
      // Malformed URL — fall through to plain path handling.
    }
  }

  const rawSegments = trimmed.split("/").filter(Boolean);
  if (rawSegments.length === 0) return null;
  const segments = rawSegments.map((seg, i) =>
    i === rawSegments.length - 1 ? stripGitSuffix(seg) : seg
  );
  const shortName = segments[segments.length - 1]!;
  const qualifiedName = segments.length >= 2 ? segments.join("/") : null;
  return {
    key: normalizeRepoRef(segments.join("/")),
    shortName,
    qualifiedName,
    hostQualifiedName: null,
    isUrl: false,
  };
}
