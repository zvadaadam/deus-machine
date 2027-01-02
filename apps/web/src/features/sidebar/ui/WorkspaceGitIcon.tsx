import React from "react";
import { match } from "ts-pattern";
import {
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestArrow,
  GitPullRequestClosed,
  GitPullRequestDraft,
  TriangleAlert,
} from "lucide-react";

import { CircularPixelGrid } from "@/features/session/ui/CircularPixelGrid";
import type { Workspace } from "@/features/workspace/types";
import { WORKFLOW_STATUS_CONFIG, type DisplayStatus } from "../lib/status";
import { cn } from "@/shared/lib/utils";
import { WorkflowStatusIcon } from "./WorkflowStatusIcon";

/** Where the workspace is in its git journey — drives the icon glyph and color. */
type GitLifecycle =
  | "merged"
  | "closed"
  | "conflicts"
  | "draft"
  | "ci_failing"
  | "ci_pending"
  | "changes_requested"
  | "open"
  | "linked"
  | "local"
  | "manual";

/** PR-only lifecycle — ignores the manual workflow override. */
type PrLifecycle = Exclude<GitLifecycle, "manual">;

export function derivePrLifecycle(workspace: Workspace): PrLifecycle {
  if (workspace.pr_state === "merged") return "merged";
  if (workspace.pr_state === "closed") return "closed";
  if (workspace.pr_state === "open") {
    if (workspace.pr_has_conflicts) return "conflicts";
    if (workspace.pr_is_draft) return "draft";
    if (workspace.pr_ci_status === "failing") return "ci_failing";
    if (workspace.pr_ci_status === "pending") return "ci_pending";
    if (workspace.pr_review_status === "changes_requested") return "changes_requested";
    return "open";
  }
  // PR-picker workspaces know their pr_url before the first successful
  // lifecycle refresh — show a PR shape (muted) rather than a local branch.
  if (workspace.pr_url) return "linked";
  return "local";
}

export function deriveGitLifecycle(workspace: Workspace): GitLifecycle {
  // Explicit user override (backlog/canceled) keeps its workflow glyph.
  if (workspace.status === "backlog" || workspace.status === "canceled") return "manual";
  return derivePrLifecycle(workspace);
}

interface WorkspaceGitIconProps {
  workspace: Workspace;
  displayStatus: DisplayStatus;
  working: boolean;
  size?: number;
}

/**
 * Unified workspace icon used in both the sidebar and workspace header:
 *  - Working or initializing agent → live pixel grid
 *  - Explicit Backlog / Canceled → workflow glyph
 *  - Otherwise → Git / PR / CI lifecycle glyph and color (never overridden by
 *    unread gold — unread attention lives on the right-side dot and row title).
 *    Agent or workspace errors still tint red so failures remain unmistakable.
 */
export const WorkspaceGitIcon = React.memo(function WorkspaceGitIcon({
  workspace,
  displayStatus,
  working,
  size = 14,
}: WorkspaceGitIconProps) {
  if (working) {
    return <CircularPixelGrid variant="working" size={size} resolution={8} />;
  }

  const lifecycle = deriveGitLifecycle(workspace);

  if (lifecycle === "manual") {
    return <WorkflowStatusIcon status={workspace.status} size={size} />;
  }

  // Only hard errors tint the left icon red; unread never overrides git/PR/CI color.
  const errorClass = displayStatus === "error" ? "text-accent-red" : null;

  const lifecycleClass = match(lifecycle)
    .with("merged", () => "text-status-in-review")
    .with("closed", () => "text-accent-red-muted")
    .with("conflicts", () => "text-accent-gold")
    .with("draft", () => "text-text-tertiary")
    .with("ci_failing", () => "text-accent-red")
    .with("ci_pending", () => "text-accent-gold")
    .with("changes_requested", () => "text-accent-gold")
    .with("open", () => "text-accent-green")
    .with("linked", () => "text-text-muted")
    .with("local", () => "text-text-muted")
    .exhaustive();

  const className = errorClass ?? lifecycleClass;

  return match(lifecycle)
    .with("merged", () => <GitMerge className={className} size={size} />)
    .with("closed", () => <GitPullRequestClosed className={className} size={size} />)
    .with("conflicts", () => <TriangleAlert className={className} size={size} />)
    .with("draft", () => <GitPullRequestDraft className={className} size={size} />)
    .with("ci_failing", () => <GitPullRequest className={className} size={size} />)
    .with("ci_pending", () => <GitPullRequest className={className} size={size} />)
    .with("changes_requested", () => <GitPullRequestArrow className={className} size={size} />)
    .with("open", () => <GitPullRequest className={className} size={size} />)
    .with("linked", () => <GitPullRequest className={className} size={size} />)
    .with("local", () => <GitBranch className={className} size={size} />)
    .exhaustive();
});

export function WorkspaceAttention({
  status,
  attention,
  size,
}: {
  status: DisplayStatus;
  attention: string;
  size?: "sm";
}) {
  return (
    <span
      data-slot="workspace-attention"
      className={cn(
        "shrink-0 rounded-full",
        size === "sm" ? "size-1.5" : "size-2",
        status === "error" ? "bg-accent-red" : "bg-accent-gold"
      )}
      title={attention}
    />
  );
}

export function gitLifecycleLabel(workspace: Workspace, lifecycle = deriveGitLifecycle(workspace)) {
  return match(lifecycle)
    .with("manual", () => WORKFLOW_STATUS_CONFIG[workspace.status].label)
    .with("merged", () => "Merged")
    .with("closed", () => "Closed")
    .with("conflicts", () => "Conflicts")
    .with("draft", () => "Draft")
    .with("ci_failing", () => "Checks failing")
    .with("ci_pending", () => "Checks running")
    .with("changes_requested", () => "Changes requested")
    .with("open", () => {
      if (workspace.pr_review_status === "approved") return "Approved";
      return workspace.pr_ci_status === "passing" ? "Checks passed" : "Open";
    })
    .with("linked", () => "PR")
    .with("local", () => null)
    .exhaustive();
}

export function workspaceGitTooltip(
  workspace: Workspace,
  activity?: { working: boolean; status: DisplayStatus }
): string {
  if (activity?.working) {
    return workspace.state === "initializing" ? "Starting" : "Working";
  }
  const lifecycle = deriveGitLifecycle(workspace);
  const label = gitLifecycleLabel(workspace, lifecycle) ?? "Local branch";
  const isPrState =
    lifecycle !== "manual" && lifecycle !== "local" && typeof workspace.pr_number === "number";
  const base = isPrState ? `PR #${workspace.pr_number} · ${label}` : label;
  if (activity?.status === "error") {
    return workspace.state === "error" ? `Failed · ${base}` : `Error · ${base}`;
  }
  return base;
}
