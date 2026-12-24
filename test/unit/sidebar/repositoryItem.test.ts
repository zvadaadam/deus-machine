import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { mapToRepoGroups } from "@/features/session/cloud/cloudDataAdapter";
import { getCleanRepoName, getRepoDisplayTitle } from "@/features/sidebar/lib/utils";
import { RepositoryItem } from "@/features/sidebar/ui/RepositoryItem";
import type { BoardListItem } from "@shared/boards";
import type { RepoGroup } from "@shared/types/workspace";

vi.mock("@/components/ui/sidebar", async (original) => ({
  ...(await original<typeof import("@/components/ui/sidebar")>()),
  useSidebar: () => ({}),
}));
vi.mock("@/features/automations", () => ({ useAutomationForWorkspace: () => undefined }));

function renderRepository(
  repository: RepoGroup,
  props: Partial<ComponentProps<typeof RepositoryItem>> = {}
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
          createElement(RepositoryItem, {
            dragHandle: {},
            repository,
            isCollapsed: true,
            selectedWorkspaceId: null,
            onToggleCollapse: vi.fn(),
            onWorkspaceClick: vi.fn(),
            onNewWorkspace: vi.fn(),
            place: { location: "cloud", organizationId: null },
            organizations: {
              available: true,
              accountId: "acc_1",
              defaultOrganizationId: "org_1",
              items: [],
            },
            sidebarExpanded: true,
            ...props,
          })
        )
      )
    );
  } finally {
    client.clear();
  }
}

describe("getCleanRepoName", () => {
  it.each([
    ["deus-machine", "deus-machine"],
    ["Cloud", "Cloud"],
    ["zvadaadam/overlay", "overlay"],
    ["zvadaadam/overlay.git", "overlay"],
    ["zvadaadam/overlay/", "overlay"],
    ["zvadaadam/overlay.git/", "overlay"],
    ["org/sub/my-app", "my-app"],
    ["org/sub/my-app.git/", "my-app"],
    ["https://github.com/zvadaadam/deus-machine", "deus-machine"],
    ["https://github.com/zvadaadam/agent-server.git", "agent-server"],
    ["https://github.com/zvadaadam/agent-server/", "agent-server"],
    ["https://github.com/zvadaadam/agent-server.git/", "agent-server"],
    ["HTTPS://GITHUB.COM/ZVADAADAM/DEUS-MACHINE.GIT", "DEUS-MACHINE"],
    ["https://gitlab.com/org/sub/my-app.git", "my-app"],
    ["https://bitbucket.org/team/service.git/", "service"],
    ["http://git.internal.local/team/my-app.git", "my-app"],
    ["git@github.com:zvadaadam/agent-server.git", "agent-server"],
    ["git@gitlab.com:org/sub/my-app.git", "my-app"],
    ["ssh://git@github.com/zvadaadam/agent-server.git", "agent-server"],
    ["ssh://git.example.com:2222/acme/widget.git/", "widget"],
    ["acme/.github", ".github"],
    [".git", ".git"],
    ["", ""],
  ])("cleans %j -> %j", (input, expected) => {
    expect(getCleanRepoName(input)).toBe(expected);
  });

  it.each([
    ["zvadaadam/demo", "zvadaadam/demo"],
    ["zvadaadam/demo.git", "zvadaadam/demo"],
    ["org/sub/demo", "org/sub/demo"],
    ["github.com/acme/demo", "github.com/acme/demo"],
    ["https://github.com/zvadaadam/demo.git", "zvadaadam/demo"],
    ["git@github.com:zvadaadam/demo.git", "zvadaadam/demo"],
  ])("preserves owner/namespace when preserveOwner is true (%j -> %j)", (input, expected) => {
    expect(getCleanRepoName(input, { preserveOwner: true })).toBe(expected);
  });
});

describe("getRepoDisplayTitle", () => {
  it("prefers owner/repo from git_origin_url, repo_name, or normalized repo_id", () => {
    expect(
      getRepoDisplayTitle({
        repo_id: "0195a1b2",
        repo_name: "deus-machine",
        git_origin_url: "https://github.com/zvadaadam/deus-machine.git",
      })
    ).toBe("zvadaadam/deus-machine");

    expect(
      getRepoDisplayTitle({
        repo_id: "https://gitlab.com/org/sub/my-app",
        repo_name: "my-app",
      })
    ).toBe("org/sub/my-app");

    expect(
      getRepoDisplayTitle({
        repo_id: "0195a1b2",
        repo_name: "zvadaadam/overlay",
        git_origin_url: null,
      })
    ).toBe("zvadaadam/overlay");

    expect(
      getRepoDisplayTitle({
        repo_id: "Cloud",
        repo_name: "Cloud",
      })
    ).toBe("Cloud");
  });
});

describe("RepositoryItem", () => {
  it("neither shows nor counts the workspaces listed under a board", () => {
    const [group] = mapToRepoGroups([
      session("1", "acme/demo"),
      session("2", "acme/demo"),
      session("3", "acme/demo"),
    ] as never);
    const [mine, worker, lead] = group!.workspaces;
    const board = { id: "b", name: "Live playback", workspace_id: lead!.id };
    const render = (listed?: object[], isCollapsed = false) => {
      const html = renderRepository(group!, { boards: listed as BoardListItem[], isCollapsed });
      return [
        ...[mine, worker, lead].map((w) => html.includes(`data-workspace-id="${w!.id}"`)),
        html.match(/tabular-nums[^>]*>(\d+)</)?.[1],
        html.includes(">New workspace<"),
      ];
    };
    const boards = [{ ...board, workspace_ids: [worker!.id] }];
    expect(render(boards)).toEqual([true, false, false, "1", false]);
    expect(render(boards, true)[3]).toBe("1");
    // All on the board: the project is empty, and offers a workspace of its own.
    const all = [{ ...board, workspace_ids: [worker!.id, mine!.id] }];
    expect(render(all)).toEqual([false, false, false, undefined, true]);
    // No Boards section here, or the board is not on its list.
    for (const listed of [undefined, []])
      expect(render(listed)).toEqual([true, true, true, "3", false]);
  });

  const session = (id: string, repo: string | null) => ({
    id,
    status: "ready",
    workspace_id: `ws_${id}`,
    workspace_status: "running",
    sandbox_id: `sb_${id}`,
    title: "Work",
    repo,
    branch: "main",
    created_at: "2026-08-30T00:00:00Z",
    updated_at: "2026-08-31T00:00:00Z",
  });

  it("renders clean repo names and full owner/repo tooltips for cloud groups", () => {
    const [group] = mapToRepoGroups([
      session("1", "https://github.com/zvadaadam/deus-machine"),
    ] as never);
    const html = renderRepository(group);
    expect(html).toContain('title="zvadaadam/deus-machine"');
    expect(html).toContain(">deus-machine</span>");
    expect(html).not.toContain("https://");
  });

  it("keeps owner/repo visible for colliding cloud groups", () => {
    const groups = mapToRepoGroups([
      session("1", "https://github.com/zvadaadam/demo"),
      session("2", "https://github.com/octocat/demo"),
    ] as never);
    const firstHtml = renderRepository(groups[0]);
    const secondHtml = renderRepository(groups[1]);

    expect(firstHtml).toContain('title="zvadaadam/demo"');
    expect(firstHtml).toContain(">zvadaadam/demo</span>");
    expect(secondHtml).toContain('title="octocat/demo"');
    expect(secondHtml).toContain(">octocat/demo</span>");
  });

  it("strips raw URLs as defense-in-depth and preserves desktop owner/repo cleaning", () => {
    const rawUrlHtml = renderRepository({
      repo_id: "r1",
      repo_name: "https://github.com/zvadaadam/agent-server.git",
      sort_order: 0,
      workspaces: [],
    });
    expect(rawUrlHtml).toContain('title="zvadaadam/agent-server"');
    expect(rawUrlHtml).toContain(">agent-server</span>");
    expect(rawUrlHtml).not.toContain("https://");

    const desktopHtml = renderRepository({
      repo_id: "r2",
      repo_name: "zvadaadam/overlay",
      sort_order: 0,
      workspaces: [],
    });
    expect(desktopHtml).toContain('title="zvadaadam/overlay"');
    expect(desktopHtml).toContain(">overlay</span>");
  });
});
