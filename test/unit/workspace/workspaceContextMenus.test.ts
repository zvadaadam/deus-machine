import { createElement, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, it, expect, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { queryKeys } from "@/shared/api/queryKeys";
import { BoardSidebarWorkspaces } from "@/features/board/BoardSidebarWorkspaces";
import { BoardWorkspaceProvider } from "@/features/board/workspaces";
import { WorkspaceActionsProvider } from "@/features/sidebar/ui/WorkspaceActions";
import { SIDEBAR_WORKSPACE_STATE } from "@/features/workspace/api";
import { useWorkspaceStore } from "@/features/workspace/store";
import { WorkspaceItem } from "@/features/sidebar/ui/WorkspaceItem";
import { ClosedSessionsPopover } from "@/features/session/ui/tabs/ClosedSessionsPopover";
import { SessionTab } from "@/features/session/ui/tabs/SessionTab";
import type { ChatTab } from "@/features/session/ui/tabs/types";
import { api } from "@shared/api";
import type { Workspace } from "@shared/types/workspace";
import { listedBoard } from "../board/fixtures";

const { direct, call, openChat, sidebar, items } = vi.hoisted(() => ({
  direct: vi.fn(),
  call: vi.fn(),
  openChat: vi.fn(),
  sidebar: { isMobile: true, setOpenMobile: vi.fn() },
  items: [] as { text: string; select?: () => void }[],
}));
vi.mock("@/platform/ws", async (original) => ({
  ...(await original<typeof import("@/platform/ws")>()),
  call,
}));
vi.mock("@/platform/ws/useRuntimeClient", () => ({ useRuntimeClient: () => ({ call }) }));
vi.mock("@/features/workspace/lib/workspaceAddress", async (original) => ({
  ...(await original<typeof import("@/features/workspace/lib/workspaceAddress")>()),
  linkToWorkspace: () => "",
}));
vi.mock("@/features/session/lib/openChat", () => ({ openChat }));
vi.mock("@/components/ui/sidebar", async (original) => ({
  ...(await original<typeof import("@/components/ui/sidebar")>()),
  useSidebar: () => sidebar,
}));
vi.mock("@/assets/agents", () => ({ getAgentLogo: () => null }));
vi.mock("@/shared/config/webDirectMode", async (original) => ({
  ...(await original<typeof import("@/shared/config/webDirectMode")>()),
  isCloudDirectWebMode: direct,
}));
vi.mock("@/features/automations", () => ({ useAutomationForWorkspace: () => undefined }));
vi.mock("@/components/ui/popover", async (original) => ({
  ...(await original<typeof import("@/components/ui/popover")>()),
  PopoverContent: ({ children }: { children: ReactNode }) =>
    createElement(Fragment, null, children),
}));
// Render the open menu. Browser coverage checks its trigger, focus, clipboard and positioning.
vi.mock("@/components/ui/context-menu", () => ({
  ContextMenu: ({ trigger, children }: { trigger: ReactNode; children: ReactNode }) =>
    createElement(Fragment, null, trigger, children),
  ContextMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => {
    items.push({
      text: renderToStaticMarkup(createElement(Fragment, null, children)).replace(/<[^>]+>/g, ""),
      select: onSelect,
    });
    return createElement("span", null, children);
  },
  ContextMenuSub: ({ label, children }: { label: ReactNode; children: ReactNode }) =>
    createElement(Fragment, null, label, children),
}));

beforeEach(() => {
  items.length = 0;
  direct.mockReturnValue(false);
});

it.each([
  [false, true, "ready"],
  [true, true, "ready"],
  [true, false, "initializing"],
  [false, false, "initializing"],
  [false, false, "error"],
  [false, false, "archived"],
] as const)(
  "offers links and available actions on web-direct %s with a chat %s in state %s",
  (webDirect, hasChat, state) => {
    direct.mockReturnValue(webDirect);
    const workspace = {
      id: "workspace",
      title: "Review",
      slug: "review",
      state,
      kind: webDirect ? "cloud" : "worktree",
      setup_status: "completed",
      status: "in-progress",
      updated_at: "2026-11-01T13:00:00Z",
      current_session_id: hasChat ? "session" : null,
      start_recoverable: state === "error",
    } as Workspace;
    const base = {
      id: "tab",
      agentHarness: "codex-app-server",
      title: "Review",
      hasStarted: false,
    };
    const tab: ChatTab = hasChat
      ? { ...base, kind: "session", sessionId: "session" }
      : { ...base, kind: "pending" };
    const client = new QueryClient();
    try {
      const html = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            TooltipProvider,
            null,
            createElement(
              WorkspaceActionsProvider,
              null,
              createElement(WorkspaceItem, { workspace, isActive: false, onClick: vi.fn() })
            ),
            createElement(SessionTab, {
              workspaceId: workspace.id,
              tab,
              isActive: false,
              canClose: true,
              onRename: webDirect ? undefined : vi.fn(),
              onClose: vi.fn(),
              isWorking: false,
              isUnread: false,
              onSelect: vi.fn(),
              onKeyDown: vi.fn(),
            })
          )
        )
      );
      const expectedRenames =
        (webDirect || state === "archived" ? 0 : 1) + (webDirect || !hasChat ? 0 : 1);
      expect(html.match(/Copy link/g) ?? []).toHaveLength(hasChat ? 2 : 1);
      expect(html.match(/>Rename</g) ?? []).toHaveLength(expectedRenames);
      expect(html).toContain('data-medium-label="Review">Review</span>');
      expect(html).toContain('aria-label="Close Review tab"');
      expect(html.includes(">Open workspace<")).toBe(true);
      expect(html.includes(">Open chat<")).toBe(hasChat);
      expect(html.includes("Set status")).toBe(!webDirect);
      expect(html.includes(">Archive workspace<")).toBe(!webDirect && state === "ready");
    } finally {
      client.clear();
    }
  }
);

it("gives a board's rows the menu a project's row has, for the coordinator's workspace too", async () => {
  const workspace = (id: string) =>
    ({
      id,
      title: id,
      slug: id,
      state: "ready",
      kind: "worktree",
      status: "backlog",
      updated_at: "2026-11-01T13:00:00Z",
    }) as Workspace;
  const client = new QueryClient();
  client.setQueryData(queryKeys.workspaces.byRepo(SIDEBAR_WORKSPACE_STATE), [
    { repo_id: "repo", workspaces: [workspace("lead"), workspace("worker")] },
  ]);
  const draw = (row: ReactNode) => {
    items.length = 0;
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(TooltipProvider, null, createElement(WorkspaceActionsProvider, null, row))
      )
    );
    return { html, names: items.map(({ text }) => text) };
  };
  const project = draw(
    createElement(WorkspaceItem, {
      workspace: workspace("lead"),
      isActive: false,
      onClick: vi.fn(),
    })
  ).names;
  const statuses = ["Backlog", "In Progress", "In Review", "Done", "Canceled"];
  expect(project).toEqual([
    "Open workspace",
    "Rename",
    "Copy link",
    ...statuses,
    "Archive workspace",
  ]);
  const onOpen = vi.fn();
  const board = {
    ...listedBoard("b", "lead", "worker", "archived"),
    delivery_session_id: "delivery",
  };
  const { html, names } = draw(
    createElement(
      BoardWorkspaceProvider,
      null,
      createElement(BoardSidebarWorkspaces, { board, selectedWorkspaceId: null, onOpen })
    )
  );
  expect(names).toEqual([...project, ...project]);
  expect(html.match(/<button[^>]*title="[^"]*"/g)).toHaveLength(2);

  // The Coordinator row comes first, so the first item of each name is its own.
  const choose = (name: string) => items.find(({ text }) => text === name)!.select!();
  call.mockResolvedValue({});
  const pullRequest = queryKeys.workspaces.prStatus("worker");
  client.setQueryData(pullRequest, { has_pr: true });
  choose("Open workspace");
  expect(openChat).toHaveBeenCalledWith("lead", "delivery");
  expect(onOpen).toHaveBeenCalledOnce();
  choose("Done");
  await vi.waitFor(() =>
    expect(call).toHaveBeenLastCalledWith(api.updateWorkspaceStatus, {
      workspaceId: "lead",
      status: "done",
    })
  );
  // A status says nothing about a pull request, so GitHub is not asked again.
  await vi.waitFor(() => expect(client.isMutating()).toBe(0));
  expect(client.getQueryState(pullRequest)!.isInvalidated).toBe(false);

  // Archiving hides the row at once, so nothing after the click may depend on it.
  useWorkspaceStore.getState().selectWorkspace("lead");
  choose("Archive workspace");
  await vi.waitFor(() => expect(useWorkspaceStore.getState().selectedWorkspaceId).toBeNull());
  expect(call).toHaveBeenLastCalledWith(api.archiveWorkspace, { workspaceId: "lead" });
  expect(sidebar.setOpenMobile).toHaveBeenCalledWith(false);
  client.clear();
});

it("shows the chat title, the unnamed chat's numbered fallback and a bot's tile in Reopen", () => {
  const closed = { agentHarness: "codex-app-server", hasStarted: true, closedAt: 1 };
  const client = new QueryClient();
  client.setQueryData(queryKeys.settings.all, { bots: true });
  client.setQueryData(queryKeys.bots, {
    folder: "/bots",
    bots: [
      { slug: "reviewer", name: "Reviewer", role: "", mark: "eye:green", harness: "claude-code" },
    ],
    skipped: [],
  });
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        TooltipProvider,
        null,
        createElement(ClosedSessionsPopover, {
          closedTabs: [
            { ...closed, id: "a", sessionId: "a", title: "Review", sequence: 1 },
            { ...closed, id: "b", sessionId: "b", sequence: 2 },
            { ...closed, id: "r", sessionId: "r", title: "Reviewer", botId: "reviewer" },
          ],
          onTabRestore: vi.fn(),
        })
      )
    )
  );
  expect(html).toContain(">Review</span>");
  expect(html).toContain(">Codex #2</span>");
  // Agent logos are mocked away here: the one picture is the bot's tile.
  expect(html.match(/rounded-\[25%\]/g) ?? []).toHaveLength(1);
  expect(html).toContain(">Reviewer</span>");
  client.clear();
});
