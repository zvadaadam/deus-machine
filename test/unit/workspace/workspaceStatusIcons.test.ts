import { createElement, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarProvider } from "@/components/ui/sidebar";
import {
  WorkspaceGitIcon,
  deriveGitLifecycle,
  derivePrLifecycle,
  gitLifecycleLabel,
  workspaceGitTooltip,
} from "@/features/sidebar/ui/WorkspaceGitIcon";
import { WorkspaceActionsProvider } from "@/features/sidebar/ui/WorkspaceActions";
import { WorkspaceItem } from "@/features/sidebar/ui/WorkspaceItem";
import { WorkspaceHeader } from "@/features/workspace/ui/WorkspaceHeader";
import type { Workspace } from "@shared/types/workspace";

const unreadState = vi.hoisted(() => ({ current: {} as Record<string, true> }));

vi.mock("@/features/session/store/unreadStore", () => ({
  useUnreadStore: (selector: (state: { unreadSessionIds: Record<string, true> }) => unknown) =>
    selector({ unreadSessionIds: unreadState.current }),
}));

vi.mock("@/platform/ws/useRuntimeClient", () => ({ useRuntimeClient: () => ({}) }));
vi.mock("@/features/automations", () => ({ useAutomationForWorkspace: () => undefined }));
vi.mock("@/components/ui/context-menu", () => ({
  ContextMenu: ({ trigger, children }: { trigger: ReactNode; children: ReactNode }) =>
    createElement(Fragment, null, trigger, children),
  ContextMenuItem: ({ children }: { children: ReactNode }) => createElement("span", null, children),
  ContextMenuSub: ({ label, children }: { label: ReactNode; children: ReactNode }) =>
    createElement(Fragment, null, label, children),
}));
vi.mock("@/platform", () => ({
  native: {
    apps: {
      getInstalled: vi.fn(async () => []),
      openIn: vi.fn(async () => {}),
    },
  },
}));

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  const sessionId = overrides.current_session_id ?? "session-1";
  return {
    id: "ws-1",
    repository_id: "repo-1",
    slug: "feature-auth",
    title: "Refactor Auth",
    git_branch: "feature-auth",
    git_target_branch: "main",
    kind: "worktree",
    provider_workspace_id: null,
    organization_id: null,
    state: "ready",
    status: "in-progress",
    current_session_id: sessionId,
    chats: sessionId
      ? [{ id: sessionId, status: "idle", error_category: null, last_user_message_at: null }]
      : [],
    session_status: "idle",
    latest_message_sent_at: null,
    updated_at: "2026-11-01T13:00:00Z",
    repo_name: "deus-machine",
    root_path: "/tmp/repo",
    workspace_path: "/tmp/repo/.deus/feature-auth",
    setup_status: "completed",
    error_message: null,
    ...overrides,
  };
}

afterEach(() => {
  unreadState.current = {};
});

describe("derivePrLifecycle, deriveGitLifecycle, gitLifecycleLabel & WorkspaceGitIcon", () => {
  it.each([
    ["local branch", {}, "local", null, "Local branch", "text-text-muted"],
    [
      "linked PR before refresh",
      { pr_url: "https://github.com/org/repo/pull/12" },
      "linked",
      "PR",
      "PR",
      "text-text-muted",
    ],
    [
      "open PR",
      { pr_state: "open", pr_number: 42 },
      "open",
      "Open",
      "PR #42 · Open",
      "text-accent-green",
    ],
    [
      "open PR whose checks passed",
      { pr_state: "open", pr_number: 42, pr_ci_status: "passing" },
      "open",
      "Checks passed",
      "PR #42 · Checks passed",
      "text-accent-green",
    ],
    [
      "approved open PR",
      { pr_state: "open", pr_number: 42, pr_review_status: "approved", pr_ci_status: "passing" },
      "open",
      "Approved",
      "PR #42 · Approved",
      "text-accent-green",
    ],
    [
      "CI pending PR",
      { pr_state: "open", pr_number: 42, pr_ci_status: "pending" },
      "ci_pending",
      "Checks running",
      "PR #42 · Checks running",
      "text-accent-gold",
    ],
    [
      "CI failing PR",
      { pr_state: "open", pr_number: 42, pr_ci_status: "failing" },
      "ci_failing",
      "Checks failing",
      "PR #42 · Checks failing",
      "text-accent-red",
    ],
    [
      "conflicts win over draft and CI",
      {
        pr_state: "open",
        pr_number: 42,
        pr_has_conflicts: 1,
        pr_is_draft: 1,
        pr_ci_status: "failing",
      },
      "conflicts",
      "Conflicts",
      "PR #42 · Conflicts",
      "text-accent-gold",
    ],
    [
      "draft PR wins over CI",
      { pr_state: "open", pr_number: 42, pr_is_draft: 1, pr_ci_status: "failing" },
      "draft",
      "Draft",
      "PR #42 · Draft",
      "text-text-tertiary",
    ],
    [
      "changes requested PR",
      { pr_state: "open", pr_number: 42, pr_review_status: "changes_requested" },
      "changes_requested",
      "Changes requested",
      "PR #42 · Changes requested",
      "text-accent-gold",
    ],
    [
      "merged PR",
      { pr_state: "merged", pr_number: 42, pr_ci_status: "failing" },
      "merged",
      "Merged",
      "PR #42 · Merged",
      "text-status-in-review",
    ],
    [
      "closed PR",
      { pr_state: "closed", pr_number: 42 },
      "closed",
      "Closed",
      "PR #42 · Closed",
      "text-accent-red-muted",
    ],
  ] as const)(
    "maps %s to lifecycle %s with expected label, tooltip and color",
    (_name, fields, expectedLifecycle, expectedLabel, expectedTooltip, expectedClass) => {
      const ws = makeWorkspace(fields);
      expect(derivePrLifecycle(ws)).toBe(expectedLifecycle);
      expect(deriveGitLifecycle(ws)).toBe(expectedLifecycle);
      expect(gitLifecycleLabel(ws)).toBe(expectedLabel);
      expect(workspaceGitTooltip(ws, { working: false, status: "idle" })).toBe(expectedTooltip);

      const html = renderToStaticMarkup(
        createElement(WorkspaceGitIcon, { workspace: ws, displayStatus: "idle", working: false })
      );
      expect(html).toContain(expectedClass);
    }
  );

  it("never overrides the left icon color to gold when displayStatus is unread", () => {
    const cases: Array<[string, Partial<Workspace>, string]> = [
      ["local branch", {}, "text-text-muted"],
      ["open PR", { pr_state: "open", pr_number: 10 }, "text-accent-green"],
      ["merged PR", { pr_state: "merged", pr_number: 10 }, "text-status-in-review"],
      ["draft PR", { pr_state: "open", pr_number: 10, pr_is_draft: 1 }, "text-text-tertiary"],
      ["closed PR", { pr_state: "closed", pr_number: 10 }, "text-accent-red-muted"],
    ];

    for (const [, fields, expectedClass] of cases) {
      const ws = makeWorkspace(fields);
      const html = renderToStaticMarkup(
        createElement(WorkspaceGitIcon, { workspace: ws, displayStatus: "unread", working: false })
      );
      expect(html).toContain(expectedClass);
      expect(html).not.toContain("text-accent-gold");
    }
  });

  it("keeps explicit backlog and canceled overrides as workflow glyphs", () => {
    for (const status of ["backlog", "canceled"] as const) {
      const ws = makeWorkspace({ status, pr_state: "open", pr_number: 7 });
      expect(deriveGitLifecycle(ws)).toBe("manual");
      expect(derivePrLifecycle(ws)).toBe("open");
      const html = renderToStaticMarkup(
        createElement(WorkspaceGitIcon, { workspace: ws, displayStatus: "unread", working: false })
      );
      expect(html).toContain(`aria-label="${status}"`);
      expect(html).not.toContain("text-accent-gold");
    }
  });

  it("renders the live pixel grid while working and keeps red tint on errors", () => {
    const ws = makeWorkspace({ pr_state: "open", pr_number: 5 });
    const workingHtml = renderToStaticMarkup(
      createElement(WorkspaceGitIcon, { workspace: ws, displayStatus: "working", working: true })
    );
    expect(workingHtml).toContain("<canvas");
    expect(workspaceGitTooltip(ws, { working: true, status: "working" })).toBe("Working");
    expect(
      workspaceGitTooltip(makeWorkspace({ state: "initializing" }), {
        working: true,
        status: "working",
      })
    ).toBe("Starting");

    const errorHtml = renderToStaticMarkup(
      createElement(WorkspaceGitIcon, { workspace: ws, displayStatus: "error", working: false })
    );
    expect(errorHtml).toContain("text-accent-red");
  });
});

describe("WorkspaceItem unread highlight, diff + attention dot & no click-intercepting icon menu", () => {
  function renderItem(
    workspace: Workspace,
    opts: { isActive?: boolean; diffStats?: { additions: number; deletions: number } } = {}
  ) {
    const client = new QueryClient();
    try {
      return renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            TooltipProvider,
            null,
            createElement(
              SidebarProvider,
              null,
              createElement(
                WorkspaceActionsProvider,
                null,
                createElement(WorkspaceItem, {
                  workspace,
                  isActive: opts.isActive ?? false,
                  diffStats: opts.diffStats,
                  onClick: vi.fn(),
                })
              )
            )
          )
        )
      );
    } finally {
      client.clear();
    }
  }

  it("highlights unread rows with font-medium text-text-primary, shows diff + right-side gold dot, and leaves left git icon uncolored by unread", () => {
    const ws = makeWorkspace({
      id: "ws-unread",
      title: "Unread With Changes",
      current_session_id: "s-unread",
      chats: [{ id: "s-unread", status: "idle", error_category: null, last_user_message_at: null }],
      pr_state: "open",
      pr_number: 88,
    });
    unreadState.current = { "s-unread": true };

    const html = renderItem(ws, { diffStats: { additions: 42, deletions: 7 } });

    // Title highlighted as unread
    expect(html).toContain('class="truncate text-base text-text-primary font-medium"');
    // Left icon keeps open PR green, never overridden to gold
    expect(html).toContain("text-accent-green");
    expect(html).not.toContain("text-accent-gold");
    // Right side shows BOTH diff stats and the gold attention dot
    expect(html).toContain("42");
    expect(html).toContain("7");
    expect(html).toContain('data-slot="workspace-attention"');
    expect(html).toContain("bg-accent-gold");
    expect(html).toContain('title="unread activity"');
    // Left icon is NOT a status menu button, while right-click context menu keeps Set status
    expect(html).not.toContain('aria-label="Status:');
    expect(html).toContain("Set status");
  });

  it("keeps idle inactive rows quiet (text-text-tertiary font-normal) with no attention dot", () => {
    const ws = makeWorkspace({ title: "Read Idle Row" });
    const html = renderItem(ws, { diffStats: { additions: 5, deletions: 2 } });

    expect(html).toContain('class="truncate text-base text-text-tertiary font-normal"');
    expect(html).not.toContain('data-slot="workspace-attention"');
  });

  it("always displays the right-side waiting dot beside diff stats when waiting for input", () => {
    const ws = makeWorkspace({
      title: "Waiting Row",
      chats: [
        {
          id: "session-1",
          status: "needs_response",
          error_category: null,
          last_user_message_at: null,
        },
      ],
    });
    const html = renderItem(ws, { diffStats: { additions: 9, deletions: 1 } });

    expect(html).toContain('class="truncate text-base text-text-primary font-medium"');
    expect(html).toContain('data-slot="workspace-attention"');
    expect(html).toContain('title="waiting for your answer"');
  });
});

describe("WorkspaceHeader unified icon & quiet manual task status menu", () => {
  function renderHeader(workspace: Workspace, opts: { mobile?: boolean } = {}) {
    const client = new QueryClient();
    try {
      return renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            TooltipProvider,
            null,
            createElement(
              SidebarProvider,
              null,
              createElement(WorkspaceHeader, {
                workspace,
                workspaceId: workspace.id,
                repositoryId: workspace.repository_id,
                title: workspace.title ?? undefined,
                repositoryName: workspace.repo_name,
                branch: workspace.git_branch ?? undefined,
                workspaceStatus: workspace.status,
                onStatusChange: vi.fn(),
                mobile: opts.mobile,
              })
            )
          )
        )
      );
    } finally {
      client.clear();
    }
  }

  it("renders WorkspaceGitIcon (not yellow in-progress WorkflowStatusIcon) on a default local workspace", () => {
    const ws = makeWorkspace({ status: "in-progress" });
    const html = renderHeader(ws);

    expect(html).toContain('data-slot="workspace-header-icon"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-label="Local branch"');
    expect(html).toContain("text-text-muted");
    // No fake yellow half-circle in the header
    expect(html).not.toContain("--status-in-progress");
    expect(html).not.toContain('aria-label="in-progress"');
    // Quiet hover-revealed status trigger remains 1 click away
    expect(html).toContain('data-slot="workspace-status-trigger"');
    expect(html).toContain('aria-label="Task status: In Progress"');
    expect(html).toContain(">Status<");
  });

  it("mirrors PR/CI lifecycle and working states in the header icon", () => {
    const ciPending = renderHeader(
      makeWorkspace({ pr_state: "open", pr_number: 19, pr_ci_status: "pending" })
    );
    expect(ciPending).toContain('aria-label="PR #19 · Checks running"');
    expect(ciPending).toContain("text-accent-gold");

    const merged = renderHeader(
      makeWorkspace({ pr_state: "merged", pr_number: 20, status: "done" })
    );
    expect(merged).toContain('aria-label="PR #20 · Merged"');
    expect(merged).toContain("text-status-in-review");
    // Non-default manual status shows subtle status pill with its label
    expect(merged).toContain('aria-label="Task status: Done"');
    expect(merged).toContain(">Done<");

    const working = renderHeader(
      makeWorkspace({
        chats: [
          {
            id: "session-1",
            status: "working",
            error_category: null,
            last_user_message_at: "2026-11-01T13:00:00Z",
          },
        ],
      })
    );
    expect(working).toContain('aria-label="Working"');
    expect(working).toContain("<canvas");
  });
});
