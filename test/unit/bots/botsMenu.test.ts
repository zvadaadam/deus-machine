// The bots button beside the chat tabs' "+": where it shows, and what choosing a bot does.
import { createElement, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@shared/api";
import type { Bot } from "@shared/bots";
import type { Workspace } from "@shared/types/workspace";
import { ChatArea } from "@/app/layouts/ChatArea";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useOpenChatStore } from "@/features/session/lib/openChat";
import { SessionTabBar } from "@/features/session/ui/tabs/SessionTabBar";
import type { ChatTab } from "@/features/session/ui/tabs/types";
import { queryKeys } from "@/shared/api/queryKeys";

const { call, items, tabBar } = vi.hoisted(() => ({
  call: vi.fn(),
  items: [] as { onSelect?: () => void }[],
  tabBar: vi.fn(),
}));
// The chat area's own decisions, with its tab bar and panel stood in (the bar's own module stays real).
vi.mock("@/features/session", () => ({
  SessionPanel: () => null,
  SessionTabBar: (props: unknown) => {
    tabBar(props);
    return null;
  },
}));
vi.mock("@/app/layouts/useChatTabs", () => ({
  useChatTabs: () => ({ tabs: [], activeTabId: "tab-a", shownSessionId: "a", closedTabs: [] }),
}));
vi.mock("@/platform/ws", () => ({ call }));
vi.mock("@/shared/hooks/useQuerySubscription", () => ({ useQuerySubscription: vi.fn() }));
vi.mock("@/assets/agents", () => ({ getAgentLogo: () => null }));
// The open menu, inline: a static render has no portal. Each row's choice is kept to make.
vi.mock("@/components/ui/dropdown-menu", async (original) => ({
  ...(await original<typeof import("@/components/ui/dropdown-menu")>()),
  DropdownMenuContent: ({ children }: { children: ReactNode }) =>
    createElement(Fragment, null, children),
  DropdownMenuItem: (props: { onSelect?: () => void; children: ReactNode }) => {
    items.push(props);
    return createElement("span", null, props.children);
  },
}));

const client = new QueryClient();
afterEach(() => {
  client.clear();
  items.length = 0;
  vi.clearAllMocks();
});

const reviewer: Bot = {
  slug: "reviewer",
  name: "Reviewer",
  role: "Second opinions.",
  mark: "eye:green",
  harness: "claude-code",
};
const tabs: ChatTab[] = [
  { kind: "session", id: "tab-a", sessionId: "a", agentHarness: "claude-code", hasStarted: true },
];

/** The tab bar as ChatArea draws it: "+" where a chat can be added, `local` for a workspace here. */
function render({ add = true, local = true, on = true, kept = [reviewer] } = {}) {
  client.setQueryData(queryKeys.settings.all, { bots: on });
  client.setQueryData(queryKeys.bots, { folder: "/bots", bots: kept, skipped: [] });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        TooltipProvider,
        null,
        createElement(SessionTabBar, {
          workspaceId: "w",
          tabs,
          activeTabId: "tab-a",
          onTabChange: vi.fn(),
          ...(add && { onTabAdd: vi.fn() }),
          local,
        })
      )
    )
  );
}
const offered = (html: string) => html.includes('aria-label="Talk to a bot"');

it("is offered by the chat area for a workspace on this computer, never a cloud one", () => {
  for (const kind of ["worktree", "cloud"] as const)
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(ChatArea, {
          workspace: { id: "w", kind, current_session_id: "a" } as Workspace,
          onCreatePRHandlerChange: vi.fn(),
          onSendAgentMessageHandlerChange: vi.fn(),
        })
      )
    );
  expect(tabBar.mock.calls.map(([props]) => (props as { local: boolean }).local)).toEqual([
    true,
    false,
  ]);
});

it("offers the bots beside + only in a local workspace, with Bots on and a bot kept", () => {
  expect(offered(render())).toBe(true);
  // A cloud workspace; the hosted web's direct mode or a workspace with no chat yet (no +).
  expect(offered(render({ local: false }))).toBe(false);
  expect(offered(render({ add: false }))).toBe(false);
  // Bots off, though the list is cached; and no bot kept.
  expect(offered(render({ on: false }))).toBe(false);
  expect(offered(render({ kept: [] }))).toBe(false);
});

it("opens the chosen bot's chat as a tab: openBotChat with the workspace and the bot", async () => {
  const html = render();
  expect(html).toContain(">Reviewer<");
  expect(html).toContain(">Second opinions.<");
  expect(html.match(/rounded-\[25%\]/g) ?? []).toHaveLength(1);
  // Its glyph keeps the tile's tint: a menu row colours any glyph that names no colour.
  expect(html).toMatch(/rounded-\[25%\][^>]*><svg[^>]*class="[^"]*text-current/);
  expect(items).toHaveLength(1);
  call.mockResolvedValueOnce({ sessionId: "bot-chat" });
  items[0]!.onSelect!();
  expect(call).toHaveBeenCalledExactlyOnceWith(api.openBotChat, {
    workspaceId: "w",
    slug: "reviewer",
  });
  await vi.waitFor(() =>
    expect(useOpenChatStore.getState().requested.w?.sessionId).toBe("bot-chat")
  );
});
