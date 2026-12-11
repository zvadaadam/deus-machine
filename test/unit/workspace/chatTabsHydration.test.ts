import { act, createElement, startTransition, useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RuntimeClient } from "@/platform/ws/runtime-client";
import { queryKeys } from "@/shared/api/queryKeys";
import { Socket } from "../../../packages/runtime-client/test/socket";
import { create } from "zustand";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { uuidv7 } from "@shared/lib/uuid";
import * as tabSync from "@/app/layouts/chatTabsSync";
import {
  composerStore,
  composerTarget,
  emptyComposer,
  sessionComposerActions,
} from "@/features/session/store/sessionComposerStore";
import { useChatTabs } from "@/app/layouts/useChatTabs";
import { useGlobalSessionNotifications } from "@/features/session/hooks/useGlobalSessionNotifications";
import {
  currentOpenChatRequest,
  openChat,
  useOpenChatStore,
} from "@/features/session/lib/openChat";
import { useUnreadStore } from "@/features/session/store/unreadStore";
import type { Session } from "@/features/session/types";
import { chatTabLabel } from "@/features/session/ui/tabs/types";
import { useSidebarStore } from "@/features/sidebar/store";
import { copyWorkspaceLink, currentChatLink } from "@/features/workspace/lib/workspaceAddress";
import {
  useWorkspaceLayoutStore,
  useWorkspaceStore,
  workspaceLayoutActions,
} from "@/features/workspace/store";
import { sendNotification } from "@/platform/notifications";
import { uiActions, useUIStore } from "@/shared/stores/uiStore";

const useList = create<{ data: Session[] | undefined; dataUpdatedAt: number }>(() => ({
  data: undefined,
  dataUpdatedAt: 0,
}));
vi.hoisted(() => {
  vi.stubGlobal("window", {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  });
});
vi.mock("@/features/session/api/session.queries", () => ({
  useWorkspaceSessions: () => useList(),
  useCreateSession: () => ({ mutateAsync: async () => ({ id: "fresh-choice" }) }),
}));
vi.mock("@/platform/notifications", () => ({ sendNotification: vi.fn() }));
vi.mock("@/platform/capabilities", () => ({ capabilities: { nativeNotifications: true } }));
vi.mock("@/shared/hooks/useWindowFocus", () => ({ isWindowFocused: () => false }));

const chat = (id: string): Session => ({
  id,
  workspace_id: "w",
  agent_harness: "claude-code",
  agent_messages: false,
  status: "idle",
  message_count: 1,
  context_token_count: 0,
  context_used_percent: 0,
  is_hidden: false,
  updated_at: "2026-01-01 00:00:00",
});
let root: Root;
let tabCache: QueryClient;
let view: ReturnType<typeof useChatTabs>;

function Tabs() {
  return createElement(QueryClientProvider, { client: tabCache }, createElement(TabView));
}

function TabView() {
  view = useChatTabs({ workspaceId: "w", activeSessionId: "a" });
  return null;
}

beforeEach(() => {
  tabCache = new QueryClient();
  // This component renders no elements. React needs only a root and window to receive events.
  vi.stubGlobal("window", Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
  useWorkspaceLayoutStore.setState({ layouts: {} });
  useList.setState({ data: undefined, dataUpdatedAt: 0 });
  useOpenChatStore.setState({ requested: {} });
});
afterEach(() => {
  act(() => root.unmount());
  uiActions.closeAllModals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function readList(ids: string[]) {
  act(() => useList.setState({ data: ids.map(chat), dataUpdatedAt: Date.now() }));
}

it("starts a different runner with the exact model and effort chosen in the previous chat’s picker", async () => {
  act(() => root.render(createElement(Tabs)));
  const pick = "gateway:codex-app-server:gen:work";
  const store = composerStore(tabCache);
  await act(() => view.handleTabAdd(pick, "low"));
  expect(view.activeTab?.initialModel).toBe(pick);
  expect(store.getState().composers["fresh-choice"]).toMatchObject({
    model: pick,
    thinkingLevel: "low",
    draft: "",
  });
  expect(store.getState().composers.a).toBeUndefined();

  // A live session read can mount the new chat before creation is acknowledged.
  const early = composerTarget("fresh-choice", store);
  store.setState((s) => {
    delete s.composers[early.id];
  });
  sessionComposerActions.seedIfAbsent(early, emptyComposer(undefined, "medium"));
  sessionComposerActions.setDraft(early, "Keep this draft");
  await act(() => view.handleTabAdd(pick, "high"));
  expect(store.getState().composers[early.id]).toMatchObject({
    model: pick,
    thinkingLevel: "high",
    draft: "Keep this draft",
  });
});

it("keeps a background tab's session detail current until the tab closes", async () => {
  const socket = new Socket();
  const runtime = new RuntimeClient(
    { host: "mac", account: "a", grant: "local" },
    { open: () => socket, queryClient: tabCache, heartbeatIntervalMs: 0 }
  );
  try {
    const connected = runtime.connect();
    await Promise.resolve();
    socket.open();
    socket.message({ type: "connected" });
    await connected;
    workspaceLayoutActions.setChatTabState("w", ["a", "b"], "a", ["a", "b"]);
    act(() => root.render(createElement(Tabs)));
    readList(["a", "b"]);
    const sub = socket
      .frames("q:subscribe")
      .find(
        (f) => f.resource === "session" && (f.params as { sessionId: string }).sessionId === "b"
      );
    expect(sub).toBeDefined();
    const key = queryKeys.sessions.detail("b");
    tabCache.setQueryData(key, { ...chat("b"), status: "working" });
    socket.message({ type: "q:snapshot", id: sub!.id, data: chat("b") });
    expect(tabCache.getQueryData<Session>(key)?.status).toBe("idle");
    act(() => view.handleTabChange("tab-b"));
    expect(socket.frames("q:unsubscribe")).toEqual([]);
    act(() => view.handleTabClose("tab-b"));
    expect(socket.frames("q:unsubscribe")).toContainEqual(expect.objectContaining({ id: sub!.id }));
  } finally {
    runtime.dispose();
  }
});

it.each([
  ["no saved tabs", []],
  ["the first tab saved", ["a"]],
])("opens the requested chat after hydration with %s", (_name, saved) => {
  workspaceLayoutActions.setLayout("w", {
    chatTabSessionIds: saved,
    activeChatTabSessionId: saved[0] ?? null,
  });
  openChat("w", "b");
  useUnreadStore.setState({ unreadSessionIds: { a: true, b: true } });
  const published: (string | null)[] = [];
  const unsubscribeLayout = useWorkspaceLayoutStore.subscribe(({ layouts }) => {
    published.push(layouts.w.activeChatTabSessionId);
  });
  const activeAtAcknowledgment: string[] = [];
  const unsubscribe = useOpenChatStore.subscribe((state, prev) => {
    if (prev.requested.w && !state.requested.w) activeAtAcknowledgment.push(view.activeTabId);
  });
  act(() => root.render(createElement(Tabs)));
  expect(useUnreadStore.getState().unreadSessionIds).toEqual({ a: true, b: true });
  readList(["a", "b"]);
  unsubscribeLayout();
  unsubscribe();
  expect(view.tabs.map((tab) => tab.id)).toEqual(["tab-a", "tab-b"]);
  expect(view.activeTabId).toBe("tab-b");
  expect(useUnreadStore.getState().unreadSessionIds).toEqual({ a: true });
  expect(activeAtAcknowledgment).toEqual(["tab-b"]);
  expect(published[0]).toBe("b");
  expect(published).not.toContain("a");

  const hydrated = view.tabs;
  readList(["a", "b"]);
  expect(view.tabs).toBe(hydrated);
  readList(["a", "b", "c"]);
  expect(view.tabs.map((tab) => tab.id)).toEqual(["tab-a", "tab-b", "tab-c"]);
  expect(view.activeTabId).toBe("tab-b");
});

it("falls back to the remaining tab when the saved active chat was deleted", () => {
  const reconcile = vi.spyOn(tabSync, "reconcileLive");
  workspaceLayoutActions.setLayout("w", {
    chatTabSessionIds: ["a", "deleted"],
    activeChatTabSessionId: "deleted",
  });
  act(() => root.render(createElement(Tabs)));
  readList(["a", "b"]);
  expect(view.tabs.map((tab) => tab.id)).toEqual(["tab-a"]);
  expect(view.activeTabId).toBe("tab-a");

  // Committing hydration runs reconciliation once more, before any later list read.
  expect(reconcile).toHaveBeenCalled();
  for (const [index, [before]] of reconcile.mock.calls.entries()) {
    const after = reconcile.mock.results[index].value;
    expect(after.tabs).toBe(before.tabs);
    expect(after.closed).toBe(before.closed);
  }
});

it("publishes the restored chat once when React replays its tab update", () => {
  workspaceLayoutActions.setChatTabState("w", ["a", "b"], "a");
  act(() => root.render(createElement(Tabs)));
  act(() =>
    useList.setState({
      data: [chat("a"), { ...chat("b"), message_count: 0 }],
      dataUpdatedAt: Date.now(),
    })
  );
  act(() => view.handleTabClose("tab-a"));
  const [closed] = view.closedTabs;
  const published: (string | null)[] = [];
  const stop = useWorkspaceLayoutStore.subscribe(({ layouts }) =>
    published.push(layouts.w.activeChatTabSessionId)
  );

  act(() => {
    // The pending list update makes React apply the restore again after the click commits.
    startTransition(() => view.markChatTabStarted("tab-b"));
    flushSync(() => view.handleTabRestore(closed));
  });
  stop();

  expect(published).toEqual(["a"]);
  expect(useWorkspaceLayoutStore.getState().layouts.w.chatTabSessionIds).toEqual(["b", "a"]);
  act(() => view.handleTabReorder("tab-a", "tab-b"));
  expect(useWorkspaceLayoutStore.getState().layouts.w.chatTabSessionIds).toEqual(["a", "b"]);
});

it("leaves the saved tab active when the request expired before the workspace opened", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  openChat("w", "b");
  expect(currentOpenChatRequest("w")?.sessionId).toBe("b");
  now.mockReturnValue(11_001);
  expect(currentOpenChatRequest("w")).toBeUndefined();
  act(() => root.render(createElement(Tabs)));
  readList(["a", "b"]);
  expect(view.activeTabId).toBe("tab-a");
  expect(useOpenChatStore.getState().requested.w).toBeUndefined();
});

it("copies the saved chat when a pending request expires while the palette is open", async () => {
  vi.useFakeTimers();
  const home = "https://deusmachine.ai/s/local";
  Object.assign(window, { location: new URL(home) });
  const workspaceId = uuidv7();
  const saved = uuidv7();
  const requested = uuidv7();
  workspaceLayoutActions.setChatTabState(workspaceId, [saved], saved);
  openChat(workspaceId, requested);
  uiActions.openAutomations();
  uiActions.openCommandPalette();
  const copy = vi.fn().mockResolvedValue(true);
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  const clickCopyChat = () => copyWorkspaceLink(currentChatLink(workspaceId));
  const pending = useOpenChatStore.getState();
  expect(currentOpenChatRequest(workspaceId)?.sessionId).toBe(requested);
  vi.advanceTimersByTime(10_001);
  await clickCopyChat();

  expect(useOpenChatStore.getState()).toBe(pending);
  expect(copy.mock.calls).toEqual([[`${home}/w/${workspaceId}?session=${saved}`]]);
});

it.each(["openAutomations", "openCustomize", "openSettings", "openCommandPalette"] as const)(
  "reveals a linked chat after %s",
  (openView) => {
    uiActions[openView]();
    workspaceLayoutActions.setPanelMode("w", "content");
    const showPanel = vi.spyOn(workspaceLayoutActions, "setPanelMode").mockImplementation(() => {});
    openChat("w", "b");
    expect(useUIStore.getState()).toMatchObject({
      automationsOpen: false,
      customizeOpen: false,
      settingsOpen: false,
      commandPaletteOpen: false,
    });
    expect(showPanel).toHaveBeenCalledWith("w", "split");
  }
);

it("reveals a workspace under Automations when its failed-start notification is clicked", () => {
  function Notifications() {
    useGlobalSessionNotifications();
    return null;
  }
  const client = new QueryClient();
  const expand = vi.spyOn(useSidebarStore.getState(), "expandRepo").mockImplementation(() => {});
  act(() =>
    root.render(createElement(QueryClientProvider, { client }, createElement(Notifications)))
  );
  uiActions.openAutomations();
  const workspace = { id: "failed", chats: [], repository_id: "repo", slug: "work" };
  for (const state of ["initializing", "error"]) {
    client.setQueryData(
      ["workspaces", "by-repo"],
      [{ repo_name: "Project", workspaces: [{ ...workspace, state }] }]
    );
  }
  const notification = vi.mocked(sendNotification).mock.lastCall?.[0];
  expect(notification?.title).toBe("Workspace didn't start");
  notification?.onClick?.();
  expect(useWorkspaceStore.getState().selectedWorkspaceId).toBe("failed");
  expect(useUIStore.getState().automationsOpen).toBe(false);
  expect(expand).toHaveBeenCalledWith("repo");
});

it("names the usage limit in a background chat's notification", () => {
  function Notifications() {
    useGlobalSessionNotifications();
    return null;
  }
  const client = new QueryClient();
  vi.mocked(sendNotification).mockClear();
  act(() =>
    root.render(createElement(QueryClientProvider, { client }, createElement(Notifications)))
  );
  for (const status of ["working", "error"]) {
    client.setQueryData(
      ["workspaces", "by-repo"],
      [
        {
          repo_name: "Project",
          workspaces: [
            {
              id: "w",
              slug: "work",
              chats: [
                { id: "b", status, error_category: status === "error" ? "usage_limit" : null },
              ],
            },
          ],
        },
      ]
    );
  }
  expect(sendNotification).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Usage limit reached", body: "Project · work" })
  );
});

it.each(["w", "elsewhere"])(
  "marks only unseen finished chats unread with %s selected and counts their workspace once",
  (selectedWorkspaceId) => {
    vi.useFakeTimers();
    vi.mocked(sendNotification).mockClear();
    const client = new QueryClient();
    useUnreadStore.setState({ unreadSessionIds: {} });
    useWorkspaceStore.setState({ selectedWorkspaceId });
    function Notifications() {
      useGlobalSessionNotifications();
      return null;
    }
    act(() =>
      root.render(createElement(QueryClientProvider, { client }, createElement(Notifications)))
    );
    for (const status of ["working", "idle"]) {
      client.setQueryData(
        ["workspaces", "by-repo"],
        [
          {
            repo_name: "Project",
            workspaces: [
              {
                id: "w",
                slug: "work",
                current_session_id: "a",
                session_status: status,
                chats: [
                  { id: "a", status },
                  { id: "b", status },
                  { id: "c", status },
                ],
              },
            ],
          },
        ]
      );
    }
    expect(useUnreadStore.getState().unreadSessionIds).toEqual(
      selectedWorkspaceId === "w" ? { b: true, c: true } : { a: true, b: true, c: true }
    );
    vi.advanceTimersByTime(1500);
    expect(sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "3 agents finished",
        body: "Project · 1 workspace",
        sound: "Glass",
      })
    );
  }
);

it("marks and notifies nothing when a bot's chat answering an ask ends or fails, but asks for its questions", () => {
  vi.useFakeTimers();
  vi.mocked(sendNotification).mockClear();
  const client = new QueryClient();
  useUnreadStore.setState({ unreadSessionIds: {} });
  useWorkspaceStore.setState({ selectedWorkspaceId: "elsewhere" });
  function Notifications() {
    useGlobalSessionNotifications();
    return null;
  }
  act(() =>
    root.render(createElement(QueryClientProvider, { client }, createElement(Notifications)))
  );
  const read = (bot: string, mine: string) =>
    client.setQueryData(
      ["workspaces", "by-repo"],
      [
        {
          repo_name: "Project",
          workspaces: [
            {
              id: "w",
              slug: "work",
              current_session_id: "mine",
              chats: [
                { id: "bot", status: bot, asked: true },
                { id: "mine", status: mine },
              ],
            },
          ],
        },
      ]
    );
  for (const [bot, mine] of [
    ["working", "working"],
    ["idle", "idle"],
    ["working", "working"],
    ["error", "error"],
    ["needs_response", "idle"],
  ])
    read(bot!, mine!);
  vi.advanceTimersByTime(1500);
  expect(useUnreadStore.getState().unreadSessionIds).toEqual({ mine: true });
  expect(vi.mocked(sendNotification).mock.calls.map(([sent]) => sent.title)).toEqual([
    "Agent Error",
    "Agent needs input",
    "Agent finished",
  ]);
});

it("numbers no bot's chat, reopens one with its bot, and restores one with Cmd+Shift+T only if closed here", () => {
  const botChat = (id: string): Session => ({ ...chat(id), bot_id: `bot-${id}`, title: id });
  const unstarted = (id: string): Session => ({ ...botChat(id), message_count: 0 });
  const shortcut = () =>
    act(() => {
      window.dispatchEvent(
        Object.assign(new Event("keydown"), { metaKey: true, shiftKey: true, key: "T" })
      );
    });
  const reopen = (id: string) =>
    act(() => view.handleTabRestore(view.closedTabs.find((tab) => tab.sessionId === id)!));
  const list = (...more: Session[]) =>
    act(() => useList.setState({ data: [chat("a"), ...bots, ...more], dataUpdatedAt: Date.now() }));
  const bots = ["r", "t", "d"].map(botChat);
  workspaceLayoutActions.setChatTabState("w", ["a"], "a", ["a", "r", "t", "d"]);
  act(() => root.render(createElement(Tabs)));
  list();
  // The person's next chat after three bots' chats of the same agent.
  list(chat("b"));
  expect(view.tabs.map(chatTabLabel)).toEqual(["Claude Code #1", "Claude Code #2"]);
  expect(
    view.closedTabs.map(({ sessionId, botId, sequence }) => [sessionId, botId, sequence])
  ).toEqual([
    ["r", "bot-r", undefined],
    ["t", "bot-t", undefined],
    ["d", "bot-d", undefined],
  ]);
  // None was closed here: the shortcut opens none of them.
  shortcut();
  expect(view.tabs.map((tab) => tab.id)).toEqual(["tab-a", "tab-b"]);
  reopen("t");
  act(() => view.handleTabClose("tab-t"));
  shortcut();
  expect(view.activeTab).toMatchObject({ sessionId: "t", botId: "bot-t" });
  // Reopened before it started, then started by the person's send.
  list(chat("b"), unstarted("u"), unstarted("v"));
  reopen("v");
  act(() => view.markChatTabStarted("tab-v"));
  expect(view.activeTab).toMatchObject({ sessionId: "v", hasStarted: true });
  // Closed here before it started, then started by an ask: the shortcut still brings it back.
  reopen("u");
  act(() => view.handleTabClose("tab-u"));
  list(chat("b"), botChat("u"), unstarted("v"));
  shortcut();
  expect(view.activeTab).toMatchObject({ sessionId: "u", botId: "bot-u" });
  expect(view.tabs.map((tab) => [chatTabLabel(tab), tab.sequence])).toEqual([
    ["Claude Code #1", 1],
    ["Claude Code #2", 2],
    ["t", undefined],
    ["v", undefined],
    ["u", undefined],
  ]);
});

it("opens a bot's chat as a tab when it is asked for, though it never opens one by itself", () => {
  workspaceLayoutActions.setChatTabState("w", ["a"], "a", ["a"]);
  act(() => root.render(createElement(Tabs)));
  readList(["a"]);
  const bot = { ...chat("r"), bot_id: "reviewer", title: "Reviewer" };
  act(() => useList.setState({ data: [chat("a"), bot], dataUpdatedAt: Date.now() }));
  expect(view.tabs.map((tab) => tab.id)).toEqual(["tab-a"]);
  act(() => openChat("w", "r"));
  expect(view.activeTab).toMatchObject({ sessionId: "r", botId: "reviewer" });
  expect(view.tabs.map(chatTabLabel)).toEqual(["Claude Code #1", "Reviewer"]);
});

it("can reopen a visible chat whose tab was closed before the workspace remounted", () => {
  workspaceLayoutActions.setChatTabState("w", ["a"], "a", ["a", "b", "c"]);
  act(() => root.render(createElement(Tabs)));
  act(() => useList.setState({ data: [chat("a"), { ...chat("b"), title: "Review" }, chat("c")] }));
  const closed = view.closedTabs.find((tab) => tab.sessionId === "b");
  expect(chatTabLabel(closed!)).toBe("Review");
  act(() => view.handleTabRestore(closed!));
  expect(view.activeTabId).toBe("tab-b");
  expect(chatTabLabel(view.activeTab!)).toBe("Review");
  act(() => view.handleTabClose("tab-b"));
  expect(view.closedTabs.map((tab) => tab.sessionId)).toEqual(["b", "c"]);
  readList(["a", "c"]);
  expect(view.closedTabs.map((tab) => tab.sessionId)).toEqual(["c"]);
});

it("reopens all 23 closed chats in reverse close order", () => {
  const ids = ["a", ...Array.from({ length: 23 }, (_, n) => `s${n}`)];
  workspaceLayoutActions.setChatTabState("w", ids, "a", ids);
  act(() => root.render(createElement(Tabs)));
  readList(ids);
  for (const id of ids.slice(1)) act(() => view.handleTabClose(`tab-${id}`));
  expect(view.closedTabs.map((tab) => tab.sessionId)).toContain("s0");
  expect(view.closedTabs).toHaveLength(23);
  for (const id of ids.slice(1).reverse()) {
    act(() => view.handleTabRestore(view.closedTabs[0]));
    expect(view.activeTabId).toBe(`tab-${id}`);
  }
});

it("reopens a chat with the label it had when closed in this visit", () => {
  workspaceLayoutActions.setChatTabState("w", ["b", "a"], "b");
  act(() => root.render(createElement(Tabs)));
  readList(["a", "b"]);
  const label = chatTabLabel(view.tabs[1]);
  const focusKey = view.focusActiveTabKey;
  expect(label).toMatch(/#2$/);
  act(() => view.handleTabClose("tab-a"));
  expect(view.activeTabId).toBe("tab-b");
  expect(view.focusActiveTabKey).toBe(focusKey + 1);
  expect(chatTabLabel(view.closedTabs[0])).toBe(label);
  act(() => view.handleTabRestore(view.closedTabs[0]));
  expect(chatTabLabel(view.activeTab!)).toBe(label);
});

it("hydrates a saved tab with its live title and follows renames while the tab is closed", () => {
  workspaceLayoutActions.setChatTabState("w", ["b", "a"], "a", ["b", "a"]);
  act(() => root.render(createElement(Tabs)));
  const rename = (title: string | null) =>
    act(() => useList.setState({ data: [{ ...chat("a"), title }, chat("b")] }));
  rename("Named while away");
  expect(chatTabLabel(view.activeTab!)).toBe("Named while away");
  act(() => view.handleTabClose("tab-a"));
  rename("Named while closed");
  expect(chatTabLabel(view.closedTabs[0])).toBe("Named while closed");
  act(() => view.handleTabRestore(view.closedTabs[0]));
  expect(chatTabLabel(view.activeTab!)).toBe("Named while closed");
  rename(null);
  expect(chatTabLabel(view.activeTab!)).toBe("Claude Code #2");
});

it("keeps each started chat's number when its live title arrives, changes and clears", () => {
  workspaceLayoutActions.setChatTabState("w", ["a", "b"], "a");
  act(() => root.render(createElement(Tabs)));
  readList(["a", "b"]);
  const [a, b, c] = ["a", "b", "c"].map(chat);
  const second = view.tabs[1];
  act(() => useList.setState({ data: [{ ...a, title: "First pass" }, b] }));
  expect(view.tabs.map(chatTabLabel)).toEqual(["First pass", "Claude Code #2"]);
  act(() => useList.setState({ data: [{ ...a, title: "Reviewed" }, b, c] }));
  expect(view.tabs.map(chatTabLabel)).toEqual(["Reviewed", "Claude Code #2", "Claude Code #3"]);
  act(() => useList.setState({ data: [{ ...a, title: null }, b, c] }));
  expect(view.tabs.map(chatTabLabel)).toEqual([
    "Claude Code #1",
    "Claude Code #2",
    "Claude Code #3",
  ]);
  expect(view.tabs[1]).toBe(second);
});

it.each(["close", "reorder"])("keeps a live rename batched with a tab %s", (action) => {
  function Workspace() {
    const sessions = useList((state) => state.data);
    // The child queues its reconciliation first. The user's tab action joins that batch.
    useEffect(() => {
      if (sessions?.[0].title !== "Reviewed") return;
      if (action === "close") view.handleTabClose("tab-b");
      else view.handleTabReorder("tab-b", "tab-a");
    }, [sessions]);
    return createElement(Tabs);
  }
  const ids = ["a", "b"];
  workspaceLayoutActions.setChatTabState("w", ids, "a", ids);
  useList.setState({ data: [{ ...chat("a"), title: "First draft" }, chat("b")] });
  act(() => root.render(createElement(Workspace)));
  expect(chatTabLabel(view.activeTab!)).toBe("First draft");
  act(() => useList.setState({ data: [{ ...chat("a"), title: "Reviewed" }, chat("b")] }));
  expect(view.tabs.map((tab) => tab.id)).toEqual(
    action === "close" ? ["tab-a"] : ["tab-b", "tab-a"]
  );
  expect(chatTabLabel(view.activeTab!)).toBe("Reviewed");
  expect(view.tabs.map(chatTabLabel)).toContain("Reviewed");
  readList(ids);
  expect(chatTabLabel(view.activeTab!)).toBe("Claude Code #1");
});

it("reopens a chat that started elsewhere with its live agent and label", () => {
  workspaceLayoutActions.setChatTabState("w", ["a", "b"], "b");
  act(() => root.render(createElement(Tabs)));
  act(() => useList.setState({ data: [chat("a"), { ...chat("b"), message_count: 0 }] }));
  act(() => view.handleTabClose("tab-b"));
  expect(view.closedTabs[0].hasStarted).toBe(false);
  expect(chatTabLabel(view.closedTabs[0])).toBe("New chat");

  act(() =>
    useList.setState({
      data: [
        chat("a"),
        {
          ...chat("b"),
          agent_harness: "codex-app-server",
          message_count: 0,
          gateway_revision: "bound",
        },
      ],
    })
  );
  const started = { agentHarness: "codex-app-server", hasStarted: true, sequence: 1 };
  expect(view.closedTabs[0]).toMatchObject(started);
  expect(chatTabLabel(view.closedTabs[0])).toBe("Codex #1");
  act(() => view.handleTabRestore(view.closedTabs[0]));
  expect(view.activeTab).toMatchObject(started);
});

it("counts a bound chat with a missing echo when numbering reopened and arriving tabs", () => {
  const bound = (id: string): Session => ({
    ...chat(id),
    message_count: 0,
    gateway_revision: "bound",
  });
  workspaceLayoutActions.setChatTabState("w", ["a", "b", "c"], "b");
  act(() => root.render(createElement(Tabs)));
  act(() => useList.setState({ data: [chat("a"), bound("b"), chat("c")] }));
  expect(view.tabs.map(chatTabLabel)).toEqual([
    "Claude Code #1",
    "Claude Code #2",
    "Claude Code #3",
  ]);
  act(() => useList.setState({ data: [chat("a"), bound("b"), chat("c"), bound("d")] }));
  expect(view.tabs[3].hasStarted).toBe(true);
  expect(chatTabLabel(view.tabs[3])).toBe("Claude Code #4");
});

it.each(["close", "reorder"] as const)(
  "keeps a concurrently arriving session and harness update when batched with a tab %s",
  (action) => {
    function Workspace() {
      const sessions = useList((state) => state.data);
      // Child reconciliation runs first; the user's tab action joins the same batch with stale closure tabs.
      useEffect(() => {
        if (!sessions?.some((s) => s.id === "c")) return;
        if (action === "close") view.handleTabClose("tab-b");
        else view.handleTabReorder("tab-b", "tab-a");
      }, [sessions]);
      return createElement(Tabs);
    }
    const ids = ["a", "b"];
    workspaceLayoutActions.setChatTabState("w", ids, "a", ids);
    useList.setState({ data: [{ ...chat("a"), message_count: 0 }, chat("b")] });
    act(() => root.render(createElement(Workspace)));
    expect(view.tabs.map((tab) => tab.id)).toEqual(["tab-a", "tab-b"]);

    act(() =>
      useList.setState({
        data: [
          { ...chat("a"), agent_harness: "codex-app-server", message_count: 1 },
          chat("b"),
          chat("c"),
        ],
      })
    );

    expect(view.tabs.map((tab) => tab.id)).toEqual(
      action === "close" ? ["tab-a", "tab-c"] : ["tab-b", "tab-a", "tab-c"]
    );
    const tabA = view.tabs.find((tab) => tab.id === "tab-a");
    expect(tabA).toMatchObject({ agentHarness: "codex-app-server", hasStarted: true });
  }
);

it("applies two batched tab closes without resurrecting the first or stranding activeTabId", () => {
  workspaceLayoutActions.setChatTabState("w", ["a", "b", "c"], "c", ["a", "b", "c"]);
  act(() => root.render(createElement(Tabs)));
  readList(["a", "b", "c"]);
  expect(view.activeTabId).toBe("tab-c");

  act(() => {
    view.handleTabClose("tab-b");
    view.handleTabClose("tab-c");
  });

  expect(view.tabs.map((tab) => tab.id)).toEqual(["tab-a"]);
  expect(view.activeTabId).toBe("tab-a");
  expect(view.activeTab?.id).toBe("tab-a");
});

it("refuses to empty tabs when closing concurrently with the last other tab being deleted", () => {
  function Workspace() {
    const sessions = useList((state) => state.data);
    useEffect(() => {
      if (sessions?.length === 1) view.handleTabClose("tab-a");
    }, [sessions]);
    return createElement(Tabs);
  }
  workspaceLayoutActions.setChatTabState("w", ["a", "b"], "a", ["a", "b"]);
  useList.setState({ data: [chat("a"), chat("b")] });
  act(() => root.render(createElement(Workspace)));

  act(() => useList.setState({ data: [chat("a")] }));

  expect(view.tabs.map((tab) => tab.id)).toEqual(["tab-a"]);
  expect(view.activeTabId).toBe("tab-a");
  expect(view.activeTab?.id).toBe("tab-a");
});

it("ignores a reorder naming a tab that no longer exists", () => {
  workspaceLayoutActions.setChatTabState("w", ["a", "b"], "a", ["a", "b"]);
  act(() => root.render(createElement(Tabs)));
  readList(["a", "b"]);
  const before = view.tabs;

  act(() => view.handleTabReorder("tab-missing", "tab-a"));

  expect(view.tabs).toBe(before);
});

it("preserves #N tab sequences after drag-reorder and workspace switch remount", () => {
  workspaceLayoutActions.setChatTabState("w", ["a", "b"], "a", ["a", "b"]);
  act(() => root.render(createElement(Tabs)));
  readList(["a", "b"]);
  expect(view.tabs.map(chatTabLabel)).toEqual(["Claude Code #1", "Claude Code #2"]);

  // Drag tab-b before tab-a: order changes, numbers stay attached to their sessions.
  act(() => view.handleTabReorder("tab-b", "tab-a"));
  expect(view.tabs.map((tab) => tab.id)).toEqual(["tab-b", "tab-a"]);
  expect(view.tabs.map(chatTabLabel)).toEqual(["Claude Code #2", "Claude Code #1"]);

  // Simulate switching away to another workspace and remounting this workspace.
  act(() => root.unmount());
  root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
  act(() => root.render(createElement(Tabs)));
  readList(["a", "b"]);

  expect(view.tabs.map((tab) => tab.id)).toEqual(["tab-b", "tab-a"]);
  expect(view.tabs.map(chatTabLabel)).toEqual(["Claude Code #2", "Claude Code #1"]);
});

it("restores a closed tab's prior #N sequence on link navigation (openChat), including after remount", () => {
  workspaceLayoutActions.setChatTabState("w", ["a", "b", "c"], "a", ["a", "b", "c"]);
  act(() => root.render(createElement(Tabs)));
  readList(["a", "b", "c"]);
  expect(view.tabs.map(chatTabLabel)).toEqual([
    "Claude Code #1",
    "Claude Code #2",
    "Claude Code #3",
  ]);

  act(() => view.handleTabClose("tab-b"));
  act(() => view.handleTabClose("tab-c"));
  expect(view.tabs.map(chatTabLabel)).toEqual(["Claude Code #1"]);

  // Link restore c while b is still closed: c must keep #3, not steal #2.
  act(() => openChat("w", "c"));
  expect(view.tabs.map((tab) => tab.id)).toEqual(["tab-a", "tab-c"]);
  expect(view.tabs.map(chatTabLabel)).toEqual(["Claude Code #1", "Claude Code #3"]);
  expect(view.closedTabs.map(chatTabLabel)).toEqual(["Claude Code #2"]);

  // Close c again, remount workspace, and link-restore c across a workspace switch.
  act(() => view.handleTabClose("tab-c"));
  act(() => root.unmount());
  root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
  openChat("w", "c");
  act(() => root.render(createElement(Tabs)));
  readList(["a", "b", "c"]);

  expect(view.tabs.map((tab) => tab.id)).toEqual(["tab-a", "tab-c"]);
  expect(view.tabs.map(chatTabLabel)).toEqual(["Claude Code #1", "Claude Code #3"]);
  expect(view.closedTabs.map(chatTabLabel)).toEqual(["Claude Code #2"]);
});

it("keeps closed tab numbers reserved when new tabs start so Reopen never collides", () => {
  workspaceLayoutActions.setChatTabState("w", ["a", "b", "c"], "c", ["a", "b", "c"]);
  act(() => root.render(createElement(Tabs)));
  act(() =>
    useList.setState({
      data: [chat("a"), chat("b"), { ...chat("c"), message_count: 0 }],
      dataUpdatedAt: Date.now(),
    })
  );
  expect(view.tabs.map(chatTabLabel)).toEqual(["Claude Code #1", "Claude Code #2", "New chat"]);

  // Close #1, then start draft tab c: c must take #3 instead of colliding with closed #1.
  act(() => view.handleTabClose("tab-a"));
  act(() => view.markChatTabStarted("tab-c"));
  expect(view.tabs.map(chatTabLabel)).toEqual(["Claude Code #2", "Claude Code #3"]);
  expect(view.closedTabs.map(chatTabLabel)).toEqual(["Claude Code #1"]);

  // Reopen a: restores as #1 with zero duplicate labels.
  act(() => view.handleTabRestore(view.closedTabs[0]));
  expect(view.tabs.map(chatTabLabel)).toEqual([
    "Claude Code #2",
    "Claude Code #3",
    "Claude Code #1",
  ]);
});

it("never gives restorableClosedTabs duplicate #N labels against open tabs on legacy layouts", () => {
  // Legacy layout with no saved chatTabSequences: b is open, a was closed before remount.
  workspaceLayoutActions.setChatTabState("w", ["b"], "b", ["a", "b"]);
  act(() => root.render(createElement(Tabs)));
  readList(["a", "b"]);

  const openLabels = view.tabs.map(chatTabLabel);
  const closedLabels = view.closedTabs.map(chatTabLabel);
  expect(openLabels).toEqual(["Claude Code #1"]);
  expect(closedLabels).toEqual(["Claude Code #2"]);
  expect(new Set([...openLabels, ...closedLabels]).size).toBe(2);
});
