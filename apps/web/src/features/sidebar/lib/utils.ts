/**
 * Sidebar utility functions
 * Extracted from AppSidebar.tsx for better organization
 *
 * For status-related utilities (colors, priorities, sorting),
 * @see status.ts
 */

import type { RepoGroup, Workspace } from "@/features/workspace/types";
import { parseGitRepoRef } from "@shared/git-origin";
import { getWorkspaceActivity } from "./status";

export interface CleanRepoNameOptions {
  /** Keep an `owner/repo` (or namespace) prefix when intentionally disambiguated. */
  preserveOwner?: boolean;
}

function stripGitSuffix(segment: string): string {
  const stripped = segment.replace(/\.git$/i, "");
  return stripped || segment;
}

/**
 * Clean repository display name by stripping git URLs, trailing slashes, `.git`
 * suffixes, and (unless `preserveOwner` is set) a 2-segment `owner/repo` prefix.
 * @param repoName - Raw repository name or URL (e.g. `"https://github.com/zvadaadam/deus-machine.git"`, `"zvadaadam/overlay"`, or `"deus-machine"`)
 * @returns Clean display name (e.g. `"deus-machine"`, `"overlay"`)
 */
export function getCleanRepoName(repoName: string, options?: CleanRepoNameOptions): string {
  const trimmed = repoName.trim();
  if (!trimmed) return repoName;

  const parsed = parseGitRepoRef(trimmed);
  if (parsed?.isUrl) {
    return options?.preserveOwner ? (parsed.qualifiedName ?? parsed.shortName) : parsed.shortName;
  }

  const withoutTrailing = trimmed.replace(/\/+$/, "");
  if (!withoutTrailing) return repoName;

  if (options?.preserveOwner) {
    const parts = withoutTrailing.split("/");
    parts[parts.length - 1] = stripGitSuffix(parts[parts.length - 1]!);
    return parts.join("/");
  }

  // Strip a 2-segment `username/repo` prefix (including optional `.git`).
  const parts = withoutTrailing.split("/");
  if (parts.length === 2 && parts[0] && parts[1]) {
    return stripGitSuffix(parts[1]);
  }
  return stripGitSuffix(withoutTrailing);
}

/**
 * Full clean tooltip label for a sidebar repository header — prefers `owner/repo`
 * (or namespace/repo) when available, falling back to the cleaned display name.
 */
export function getRepoDisplayTitle(
  repository: Pick<
    RepoGroup,
    "repo_id" | "repo_name" | "git_origin_url" | "repo_name_disambiguated"
  >,
  fallback = getCleanRepoName(repository.repo_name, {
    preserveOwner: repository.repo_name_disambiguated,
  })
): string {
  if (repository.repo_name_disambiguated) {
    return fallback;
  }
  if (repository.git_origin_url) {
    const fromOrigin = parseGitRepoRef(repository.git_origin_url)?.qualifiedName;
    if (fromOrigin) return fromOrigin;
  }
  const fromName = parseGitRepoRef(repository.repo_name)?.qualifiedName;
  if (fromName) return fromName;
  const fromId = parseGitRepoRef(repository.repo_id)?.qualifiedName;
  if (fromId) return fromId;
  return fallback;
}

/**
 * Smart display name for workspace sidebar row.
 *
 * Priority:
 *   1. workspace.title — AI-generated summary (after first turn), PR title, or user rename
 *   2. workspace.slug  — celestial name (clean, human-readable)
 *   3. workspace.git_branch — raw branch name as absolute fallback
 *   4. "New workspace" — nothing available yet (during early init)
 */
export function getWorkspaceDisplayName(workspace: {
  title: string | null;
  slug: string;
  git_branch: string | null;
}): string {
  if (workspace.title) return workspace.title;
  if (workspace.slug) return workspace.slug;
  return workspace.git_branch || "New workspace";
}

/**
 * Secondary line text for the workspace sidebar row.
 *
 * When a title is displayed (AI-generated, PR title, or user rename),
 * show the slug as context. When slug IS the primary name, return null.
 */
export function getWorkspaceSecondaryText(workspace: {
  title: string | null;
  slug: string;
}): string | null {
  // Show slug as secondary only when title is the primary display name
  if (workspace.title && workspace.slug) return workspace.slug;
  return null;
}

// ── Recency-based workspace splitting ────────────────────────────────────

/** Minimum workspace count before stale hiding kicks in */
const STALE_HIDE_MIN_WORKSPACES = 5;
/** Always show at least this many workspaces (backfill from stale if needed) */
const MIN_VISIBLE = 3;
/** Don't bother with "Show N more" if fewer than this would be hidden */
const MIN_STALE_TO_HIDE = 2;
/** Days after which an idle workspace is considered stale */
const STALE_DAYS = 7;

/**
 * Split workspaces into visible and stale (hidden by default).
 *
 * Rules:
 * - Only activates when there are >= STALE_HIDE_MIN_WORKSPACES
 * - Active workspaces (working, error, unread) are always visible
 * - The currently selected workspace is always visible
 * - Idle workspaces updated > STALE_DAYS ago are stale
 * - Always shows at least MIN_VISIBLE workspaces (backfills from stale)
 * - Never hides fewer than MIN_STALE_TO_HIDE (avoids "Show 1 more")
 *
 * @returns [visible, stale] — two arrays, already in the same order as input
 */
export function splitByRecency<T extends Workspace>(
  workspaces: T[],
  selectedWorkspaceId: string | null | undefined,
  unread: Readonly<Record<string, boolean>>
): [visible: T[], stale: T[]] {
  if (workspaces.length < STALE_HIDE_MIN_WORKSPACES) {
    return [workspaces, []];
  }

  const cutoff = Date.now() - STALE_DAYS * 24 * 60 * 60 * 1000;
  const visibleIds = new Set<string>();

  for (const ws of workspaces) {
    const isActive = getWorkspaceActivity(ws, unread).status !== "idle";
    const isSelected = ws.id === selectedWorkspaceId;
    const isRecent = new Date(ws.updated_at).getTime() >= cutoff;

    if (isActive || isSelected || isRecent) {
      visibleIds.add(ws.id);
    }
  }

  // Backfill from stale so the repo never looks empty
  if (visibleIds.size < MIN_VISIBLE) {
    for (const ws of workspaces) {
      if (visibleIds.size >= MIN_VISIBLE) break;
      if (!visibleIds.has(ws.id)) visibleIds.add(ws.id);
    }
  }

  // Re-derive from original array to preserve sort order
  const visible = workspaces.filter((ws) => visibleIds.has(ws.id));
  const stale = workspaces.filter((ws) => !visibleIds.has(ws.id));

  // Don't bother hiding if only 1 would be hidden ("Show 1 more" is silly)
  if (stale.length < MIN_STALE_TO_HIDE) {
    return [workspaces, []];
  }

  return [visible, stale];
}
