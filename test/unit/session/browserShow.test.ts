import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyConversation } from "@zvada/agent-server/protocol";
import type { SessionEvent } from "@shared/api/sessions";
import type { ToolPart } from "@shared/protocol-types";
import type { Session } from "@shared/types/session";
import { queryKeys } from "@/shared/api/queryKeys";
import {
  agentBrowserPage,
  browserPageOf,
  formatBrowserChipLabel,
  isLoopbackHttpUrl,
  selectActiveAgentBrowserPage,
} from "@/features/session/lib/browserShow";
import { computeNavigatedTabUpdate } from "@/features/browser/types";
import { extractChatResources } from "@/features/session/lib/chatResources";
import { staysAtEnd } from "@/features/session/lib/assistantTurnContent";
import {
  clearTabUnseenState,
  showUrlInBrowserTabState,
  type TabListState,
} from "@/features/workspace-tabs/lib/tabOperations";
import {
  resolveWorkspaceTabs,
  useWorkspaceLayoutStore,
  workspaceLayoutActions,
} from "@/features/workspace/store/workspaceLayoutStore";
import { createBrowserTabItem, DEFAULT_NEW_TAB } from "@/features/workspace-tabs/types";
import { webviewManager } from "@/features/browser/webview-manager";
import {
  flushReplayedBrowserShows,
  handleLiveBrowserShow,
  resetLiveBrowserShowState,
} from "@/features/browser/liveShow";
import {
  localPreviewActions,
  useLocalPreviewStore,
} from "@/features/browser/local/localPreviewStore";
import * as openFromChat from "@/features/session/lib/openFromChat";
import { stubWindow } from "../browser/fakeWindow";

function toolPart(
  id: string,
  name: string,
  input: Record<string, unknown>,
  text: string,
  status: "completed" | "in_progress" = "completed"
): ToolPart {
  return {
    id,
    sessionId: "sess-1",
    messageId: "msg-1",
    type: "tool",
    toolCallId: `call-${id}`,
    toolName: name,
    mcp: { server: "deus_chat_tools", tool: name },
    state:
      status === "completed"
        ? {
            status: "completed",
            input,
            output: text,
            time: { start: 1, end: 2 },
            content: [{ type: "text", text }],
          }
        : {
            status: "in_progress",
            input,
            time: { start: 1 },
          },
  };
}

function livePartEvent(part: ToolPart): SessionEvent {
  return {
    type: "event",
    envelope: {
      seq: 1,
      sessionId: part.sessionId,
      event: {
        type: "message.part",
        sessionId: part.sessionId,
        turnId: "turn-1",
        messageId: part.messageId,
        timestamp: Date.now(),
        part,
      },
    },
  };
}

describe("browserShow canonical reader", () => {
  it("classifies loopback vs external origins strictly", () => {
    expect(isLoopbackHttpUrl("http://localhost:3000/app")).toBe(true);
    expect(isLoopbackHttpUrl("http://127.0.0.1:5173/")).toBe(true);
    expect(isLoopbackHttpUrl("http://[::1]:8080/")).toBe(true);
    expect(isLoopbackHttpUrl("http://demo.localhost:3000/")).toBe(true);
    expect(isLoopbackHttpUrl("https://example.com/")).toBe(false);
    expect(isLoopbackHttpUrl("https://evil-localhost.com/")).toBe(false);
    expect(isLoopbackHttpUrl("http://127.0.0.2/")).toBe(false);
    expect(isLoopbackHttpUrl("javascript:alert(1)")).toBe(false);
  });

  it("reads URL, title, isShow, and isLoopback from BrowserShow parts", () => {
    const part = toolPart(
      "p1",
      "BrowserShow",
      { url: "localhost:3000/settings" },
      "Sent to the Browser tab in Deus: http://localhost:3000/settings\n- Page URL: http://localhost:3000/settings\n- Page Title: Settings"
    );
    expect(browserPageOf(part)).toEqual({
      tool: "BrowserShow",
      url: "http://localhost:3000/settings",
      title: "Settings",
      isShow: true,
      isLoopback: true,
    });
  });

  it("ignores incomplete parts and unsafe schemes", () => {
    const pending = toolPart(
      "p1",
      "BrowserShow",
      { url: "http://localhost:3000" },
      "",
      "in_progress"
    );
    expect(browserPageOf(pending)).toBeNull();

    const bad = toolPart("p2", "BrowserShow", { url: "javascript:alert(1)" }, "Cannot show");
    expect(browserPageOf(bad)).toBeNull();
    expect(
      browserPageOf(
        toolPart(
          "p3",
          "BrowserShow",
          { url: "http://localhost" },
          "Cannot show this URL\n- Page URL: http://localhost"
        )
      )
    ).toBeNull();
  });

  it("requires a successful part even when the output is a valid handoff receipt", () => {
    const part = toolPart("failed", "BrowserShow", {}, "");
    part.state = {
      status: "failed",
      input: {},
      error: JSON.stringify({ browserShow: { url: "http://localhost" } }),
      time: { start: 1, end: 2 },
    };
    expect(browserPageOf(part)).toBeNull();
  });

  it("derives the latest active agent browser page from turn parts", () => {
    const parts = [
      toolPart(
        "p1",
        "BrowserNavigate",
        { url: "http://localhost:3000/" },
        "### Page state\n- Page URL: http://localhost:3000/"
      ),
      toolPart("p2", "BrowserScreenshot", {}, "Screenshot of http://localhost:3000/settings"),
    ];
    expect(agentBrowserPage(parts)).toEqual({
      url: "http://localhost:3000/settings",
      label: "localhost:3000/settings",
    });
    expect(
      formatBrowserChipLabel("https://www.example.com/a/very/long/path/that/truncates")
    ).toMatch(/^example\.com\/.+…$/);
  });

  it("keeps completed BrowserShow cards visible in bubbles view", () => {
    const show = toolPart(
      "p-show",
      "BrowserShow",
      { url: "http://localhost:3000/" },
      JSON.stringify({ browserShow: { url: "http://localhost:3000/" } })
    );
    const nav = toolPart(
      "p-nav",
      "BrowserNavigate",
      { url: "http://localhost:3000/" },
      "- Page URL: http://localhost:3000/"
    );
    const stays = staysAtEnd([
      nav,
      show,
      {
        id: "t1",
        sessionId: "sess-1",
        messageId: "msg-1",
        type: "text",
        text: "Done.",
        state: "complete",
      },
    ]);
    expect(stays.has("p-show")).toBe(true);
    expect(stays.has("p-nav")).toBe(false);
  });

  it("feeds BrowserShow and local BrowserNavigate URLs into end-of-turn resource cards", () => {
    const show = toolPart(
      "p-show",
      "BrowserShow",
      { url: "https://example.com/demo", title: "Demo Page" },
      JSON.stringify({ browserShow: { url: "https://example.com/demo", title: "Demo Page" } })
    );
    const fromShow = extractChatResources({ parts: [show], isComplete: true });
    expect(fromShow).toHaveLength(1);
    expect(fromShow[0]).toMatchObject({
      type: "website",
      title: "Demo Page",
      url: "https://example.com/demo",
    });

    const nav = toolPart(
      "p-nav",
      "BrowserNavigate",
      { url: "http://localhost:5173/preview" },
      "- Page URL: http://localhost:5173/preview"
    );
    const fromNav = extractChatResources({ parts: [nav], isComplete: true });
    expect(fromNav).toHaveLength(1);
    expect(fromNav[0]).toMatchObject({
      type: "website",
      url: "http://localhost:5173/preview",
    });
  });

  it("selectActiveAgentBrowserPage scans earlier assistant messages in the same turn and stops at user/prior turn", () => {
    const navPart = toolPart(
      "p-nav-1",
      "BrowserNavigate",
      { url: "http://localhost:3000/dashboard" },
      "- Page URL: http://localhost:3000/dashboard"
    );
    const oldNavPart = toolPart(
      "p-nav-old",
      "BrowserNavigate",
      { url: "http://localhost:3000/old" },
      "- Page URL: http://localhost:3000/old"
    );
    const textPart = {
      id: "t-follow",
      sessionId: "sess-1",
      messageId: "msg-2",
      type: "text" as const,
      text: "Checking the logs next...",
      state: "complete" as const,
    };

    // Follow-up assistant message in the SAME turn without browser tools preserves the chip.
    expect(
      selectActiveAgentBrowserPage({
        messages: [
          { id: "u1", session_id: "sess-1", seq: 1, role: "user", parts: [] },
          {
            id: "m1",
            session_id: "sess-1",
            seq: 2,
            role: "assistant",
            turn_id: "t2",
            parts: [navPart],
          },
          {
            id: "m2",
            session_id: "sess-1",
            seq: 3,
            role: "assistant",
            turn_id: "t2",
            parts: [textPart],
          },
        ],
        turns: [],
        compactions: [],
        has_older: false,
        has_newer: false,
      })
    ).toEqual({
      url: "http://localhost:3000/dashboard",
      label: "localhost:3000/dashboard",
    });

    // Does NOT bleed across a user message or an earlier turn_id.
    expect(
      selectActiveAgentBrowserPage({
        messages: [
          {
            id: "m0",
            session_id: "sess-1",
            seq: 1,
            role: "assistant",
            turn_id: "t1",
            parts: [oldNavPart],
          },
          {
            id: "m2",
            session_id: "sess-1",
            seq: 2,
            role: "assistant",
            turn_id: "t2",
            parts: [textPart],
          },
        ],
        turns: [],
        compactions: [],
        has_older: false,
        has_newer: false,
      })
    ).toBeNull();
  });
});

describe("showUrlInBrowserTabState & store unseen clearing", () => {
  beforeEach(() => {
    workspaceLayoutActions.resetAll();
  });

  it("navigates active blank, agentShown, or same-origin Browser tabs in place when panel is visible", () => {
    const blank: TabListState = {
      tabs: [{ id: "b1", kind: "browser", url: "", title: "Browser" }],
      activeTabId: "b1",
    };
    const nextBlank = showUrlInBrowserTabState(blank, "ws-1", "http://localhost:3000/home", {
      panelVisible: true,
      title: "Home",
    });
    expect(nextBlank.reusedExisting).toBe(true);
    expect(nextBlank.tabs).toHaveLength(1);
    expect(nextBlank.activeTabId).toBe("b1");
    expect(nextBlank.tabs[0]).toMatchObject({
      id: "b1",
      url: "http://localhost:3000/home",
      title: "Home",
      agentShown: true,
    });

    const sameOrigin: TabListState = {
      tabs: [{ id: "b2", kind: "browser", url: "http://localhost:3000/a", title: "A" }],
      activeTabId: "b2",
    };
    const nextSame = showUrlInBrowserTabState(sameOrigin, "ws-1", "http://localhost:3000/b", {
      panelVisible: true,
    });
    expect(nextSame.reusedExisting).toBe(true);
    expect(nextSame.activeTabId).toBe("b2");
    expect(nextSame.tabs[0]).toMatchObject({ url: "http://localhost:3000/b" });
  });

  it("never steals focus when the user is on a different origin in the visible Browser tab", () => {
    const state: TabListState = {
      tabs: [{ id: "b1", kind: "browser", url: "https://docs.example.com", title: "Docs" }],
      activeTabId: "b1",
    };
    const next = showUrlInBrowserTabState(state, "ws-1", "http://localhost:3000/", {
      panelVisible: true,
    });
    expect(next.reusedExisting).toBe(false);
    expect(next.tabs).toHaveLength(2);
    expect(next.activeTabId).toBe("b1");
    expect(next.tabs[1]).toMatchObject({
      kind: "browser",
      url: "http://localhost:3000/",
      unseen: true,
      agentShown: true,
    });
  });

  it("opens and reuses a background tab with unseen dot when panel is hidden or on another tab", () => {
    const state: TabListState = {
      tabs: [{ id: "c1", kind: "changes" }],
      activeTabId: "c1",
    };
    const first = showUrlInBrowserTabState(state, "ws-1", "http://localhost:3000/a", {
      panelVisible: false,
    });
    expect(first.reusedExisting).toBe(false);
    expect(first.activeTabId).toBe("c1");
    expect(first.tabs[1]).toMatchObject({ url: "http://localhost:3000/a", unseen: true });

    const second = showUrlInBrowserTabState(first, "ws-1", "http://localhost:3000/b", {
      panelVisible: false,
    });
    expect(second.reusedExisting).toBe(true);
    expect(second.tabs).toHaveLength(2);
    expect(second.activeTabId).toBe("c1");
    expect(second.tabs[1]).toMatchObject({
      id: first.tabId,
      url: "http://localhost:3000/b",
      unseen: true,
    });

    const cleared = clearTabUnseenState(second.tabs, first.tabId);
    expect(cleared).not.toBeNull();
    expect(
      (cleared![1] as Extract<(typeof second.tabs)[number], { kind: "browser" }>).unseen
    ).toBeUndefined();
  });

  it("preserves the New Tab launcher as active on first background handoff into an empty layout", () => {
    const empty: TabListState = { tabs: [], activeTabId: null };
    const next = showUrlInBrowserTabState(empty, "ws-empty", "http://localhost:3000/first", {
      panelVisible: true,
      title: "First",
    });
    expect(next.reusedExisting).toBe(false);
    expect(next.tabs).toHaveLength(2);
    expect(next.tabs[0]).toEqual(DEFAULT_NEW_TAB);
    expect(next.tabs[1]).toMatchObject({
      kind: "browser",
      url: "http://localhost:3000/first",
      title: "First",
      agentShown: true,
      unseen: true,
    });
    expect(next.activeTabId).toBe(DEFAULT_NEW_TAB.id);

    const resolved = resolveWorkspaceTabs({
      workspaceTabs: next.tabs,
      activeWorkspaceTabId: next.activeTabId,
    });
    expect(resolved.activeTab).toEqual(DEFAULT_NEW_TAB);
  });

  it("clears unseen dot on selectWorkspaceTab and setPanelMode reveal, and updates an unmounted tab", () => {
    workspaceLayoutActions.setPanelMode("ws-store", "chat");
    const tabId = workspaceLayoutActions.showUrlInBrowserTab(
      "ws-store",
      "http://localhost:3000/one"
    );

    // An unmounted tab carries its target until first mount.
    const sameId = workspaceLayoutActions.showUrlInBrowserTab(
      "ws-store",
      "http://localhost:3000/two"
    );
    expect(sameId).toBe(tabId);
    expect(
      workspaceLayoutActions.getLayout("ws-store").workspaceTabs.find((t) => t.id === tabId)
    ).toMatchObject({ url: "http://localhost:3000/two" });

    // Revealing panel clears unseen on the active tab when that tab is active.
    workspaceLayoutActions.selectWorkspaceTab("ws-store", tabId);
    let tab = useWorkspaceLayoutStore
      .getState()
      .getLayout("ws-store")
      .workspaceTabs.find((t) => t.id === tabId);
    expect(tab?.kind === "browser" && tab.unseen).toBeUndefined();

    // Mark unseen again while panel is closed, then reveal via setPanelMode.
    workspaceLayoutActions.showUrlInBrowserTab("ws-store", "http://localhost:3000/three");
    tab = useWorkspaceLayoutStore
      .getState()
      .getLayout("ws-store")
      .workspaceTabs.find((t) => t.id === tabId);
    expect(tab?.kind === "browser" && tab.unseen).toBe(true);

    workspaceLayoutActions.setPanelMode("ws-store", "split");
    tab = useWorkspaceLayoutStore
      .getState()
      .getLayout("ws-store")
      .workspaceTabs.find((t) => t.id === tabId);
    expect(tab?.kind === "browser" && tab.unseen).toBeUndefined();
  });

  it("excludes tabs relinquished by explicit user navigation from active different-origin and fallback reuse", () => {
    const shown = showUrlInBrowserTabState(
      { tabs: [{ id: "c1", kind: "changes" }], activeTabId: "c1" },
      "ws-own",
      "http://localhost:3000/app",
      { panelVisible: true }
    );
    const shownId = shown.tabId;
    expect(shown.tabs[1]).toMatchObject({ id: shownId, agentShown: true });

    // User manually navigates that tab to https://docs.example.com -> clears agentShown.
    const userOwned: TabListState = {
      tabs: shown.tabs.map((t) =>
        t.id === shownId && t.kind === "browser"
          ? {
              ...t,
              url: "https://docs.example.com/guide",
              agentShown: undefined,
            }
          : t
      ),
      activeTabId: shownId,
    };

    // Subsequent BrowserShow must NOT overwrite the user's visible external page AND must NOT reuse it via fallback.
    const nextWhileActive = showUrlInBrowserTabState(
      userOwned,
      "ws-own",
      "http://localhost:3000/next",
      { panelVisible: true }
    );
    expect(nextWhileActive.reusedExisting).toBe(false);
    expect(nextWhileActive.activeTabId).toBe(shownId);
    expect(nextWhileActive.tabs.find((t) => t.id === shownId)).toMatchObject({
      url: "https://docs.example.com/guide",
    });

    const nextWhileHidden = showUrlInBrowserTabState(
      { ...userOwned, activeTabId: "c1" },
      "ws-own",
      "http://localhost:3000/next",
      { panelVisible: false }
    );
    expect(nextWhileHidden.reusedExisting).toBe(false);
    expect(nextWhileHidden.tabId).not.toBe(shownId);
  });

  it("keeps a shown tab reusable while its page stays on its origin, and not after it leaves", () => {
    const shown = { currentUrl: "http://localhost:3000/", agentShown: true };
    // A dev server that asks for a sign-in first.
    const redirected = computeNavigatedTabUpdate(shown, "http://localhost:3000/login");
    expect(redirected).toMatchObject({ currentUrl: "http://localhost:3000/login" });
    expect(redirected).not.toHaveProperty("agentShown");
    for (const url of ["https://example.com/docs", "http://localhost:4000/"]) {
      expect(computeNavigatedTabUpdate(shown, url).agentShown).toBe(false);
    }
  });

  it("never navigates a tab whose page has the person's focus, shown or on the same origin", () => {
    const first = showUrlInBrowserTabState(
      { tabs: [{ id: "c1", kind: "changes" }], activeTabId: "c1" },
      "ws-form",
      "http://localhost:3000/form",
      { panelVisible: true }
    );
    const inForm = { tabs: first.tabs, activeTabId: first.tabId };
    const next = showUrlInBrowserTabState(inForm, "ws-form", "http://localhost:3000/next", {
      panelVisible: true,
      focusedTabId: first.tabId,
    });
    expect(next.activeTabId).toBe(first.tabId);
    expect(next.tabs.slice(0, 2)).toEqual(first.tabs);
    expect(next.tabs[2]).toMatchObject({ url: "http://localhost:3000/next", unseen: true });
  });

  it("never reuses an agent's own tab as a fallback, even if marked shown", () => {
    const tab = createBrowserTabItem("ws", "http://localhost:3000/form", {
      ownerSessionId: "chat",
      agentShown: true,
    });
    const next = showUrlInBrowserTabState(
      { tabs: [tab], activeTabId: tab.id },
      "ws",
      "http://localhost:3000/next",
      { panelVisible: true }
    );
    expect(next.reusedExisting).toBe(false);
    expect(next.tabs[0]).toBe(tab);
  });
});

describe("handleLiveBrowserShow (liveShow.ts)", () => {
  let qc: QueryClient;

  beforeEach(() => {
    resetLiveBrowserShowState();
    workspaceLayoutActions.resetAll();
    qc = new QueryClient();
    qc.setQueryData<Partial<Session>>(queryKeys.sessions.detail("sess-1"), {
      id: "sess-1",
      workspace_id: "ws-live",
      provider_session_id: null,
    });
    vi.spyOn(openFromChat, "chatPlaceNow").mockReturnValue({
      cloud: false,
      folder: null,
      browserTab: true,
      fileTab: true,
    });
  });

  afterEach(() => {
    resetLiveBrowserShowState();
    vi.restoreAllMocks();
  });

  it("auto-opens loopback URLs immediately on a live turn and deduplicates by part id", () => {
    const part = toolPart(
      "show-1",
      "BrowserShow",
      { url: "http://localhost:3000/preview" },
      JSON.stringify({ browserShow: { url: "http://localhost:3000/preview", title: "Preview" } })
    );
    const fold = { state: emptyConversation(), dirtyMessages: new Set<string>() };

    handleLiveBrowserShow(qc, "sess-1", livePartEvent(part), () => fold);
    const layout = useWorkspaceLayoutStore.getState().getLayout("ws-live");
    const resolved = resolveWorkspaceTabs(layout);
    expect(resolved.activeTab.kind).toBe("new-tab");
    const browserTabs = layout.workspaceTabs.filter((t) => t.kind === "browser");
    expect(browserTabs).toHaveLength(1);
    expect(browserTabs[0]).toMatchObject({
      kind: "browser",
      url: "http://localhost:3000/preview",
      title: "Preview",
      unseen: true,
    });

    // Replay of the exact same part id is ignored.
    const spy = vi.spyOn(workspaceLayoutActions, "showUrlInBrowserTab");
    handleLiveBrowserShow(qc, "sess-1", livePartEvent(part), () => fold);
    expect(spy).not.toHaveBeenCalled();
  });

  it("preserves a live BrowserShow handoff even when turn.ended arrives immediately afterward", () => {
    const part = toolPart(
      "show-live-fast-end",
      "BrowserShow",
      { url: "http://localhost:3000/fast-finish" },
      JSON.stringify({
        browserShow: { url: "http://localhost:3000/fast-finish", title: "Fast Finish" },
      })
    );
    const state = emptyConversation();
    state.turns.push({
      turnId: "turn-fast",
      status: "running",
      startedAt: 1,
      messageIds: ["msg-1"],
    });
    const fold = { state, dirtyMessages: new Set<string>() };

    const partEvent: SessionEvent = {
      type: "event",
      envelope: {
        seq: 1,
        sessionId: "sess-1",
        event: {
          type: "message.part",
          sessionId: "sess-1",
          turnId: "turn-fast",
          messageId: "msg-1",
          timestamp: Date.now(),
          part,
        },
      },
    };
    handleLiveBrowserShow(qc, "sess-1", partEvent, () => fold);

    // Turn finishes immediately after BrowserShow on the live stream.
    state.turns[0] = { ...state.turns[0], status: "ended", endedAt: 2, stopReason: "end_turn" };
    const endEvent: SessionEvent = {
      type: "event",
      envelope: {
        seq: 2,
        sessionId: "sess-1",
        event: {
          type: "turn.ended",
          sessionId: "sess-1",
          turnId: "turn-fast",
          timestamp: Date.now(),
          stopReason: "end_turn",
        },
      },
    };
    handleLiveBrowserShow(qc, "sess-1", endEvent, () => fold);

    const browserTabs = useWorkspaceLayoutStore
      .getState()
      .getLayout("ws-live")
      .workspaceTabs.filter((t) => t.kind === "browser");
    expect(browserTabs).toHaveLength(1);
    expect(browserTabs[0]).toMatchObject({
      url: "http://localhost:3000/fast-finish",
      title: "Fast Finish",
    });
  });

  it("still auto-opens when Claude marks message.endedAt before tool result arrives while turn is open", () => {
    const part = toolPart(
      "show-claude-mid-turn",
      "BrowserShow",
      { url: "http://localhost:3000/claude-live" },
      JSON.stringify({ browserShow: { url: "http://localhost:3000/claude-live", title: "Live" } })
    );
    const state = emptyConversation();
    state.turns.push({
      turnId: "turn-1",
      status: "running",
      startedAt: 1,
      messageIds: ["msg-1"],
    });
    state.timeline.push({
      kind: "message",
      messageId: "msg-1",
      sessionId: "sess-1",
      turnId: "turn-1",
      role: "assistant",
      startedAt: 1,
      endedAt: 2,
      parts: [part],
    });

    handleLiveBrowserShow(qc, "sess-1", livePartEvent(part), () => ({
      state,
      dirtyMessages: new Set(),
    }));
    const browserTabs = useWorkspaceLayoutStore
      .getState()
      .getLayout("ws-live")
      .workspaceTabs.filter((t) => t.kind === "browser");
    expect(browserTabs).toHaveLength(1);
    expect(browserTabs[0]).toMatchObject({
      url: "http://localhost:3000/claude-live",
      title: "Live",
    });
  });

  it("suppresses replayed BrowserShow when replayed turn.ended arrives before q:subscribed", () => {
    const part = toolPart(
      "show-replay-ended",
      "BrowserShow",
      { url: "http://localhost:3000/stale-replay" },
      JSON.stringify({ browserShow: { url: "http://localhost:3000/stale-replay" } })
    );
    const state = emptyConversation();
    state.turns.push({
      turnId: "turn-replay",
      status: "running",
      startedAt: 1,
      messageIds: ["msg-1"],
    });
    const fold = { state, dirtyMessages: new Set<string>() };

    // 1. Replayed BrowserShow arrives before q:subscribed while fold still thinks turn-replay is running.
    const partEvent: SessionEvent = {
      type: "event",
      envelope: {
        seq: 10,
        sessionId: "sess-1",
        event: {
          type: "message.part",
          sessionId: "sess-1",
          turnId: "turn-replay",
          messageId: "msg-1",
          timestamp: Date.now(),
          part,
        },
      },
    };
    handleLiveBrowserShow(qc, "sess-1", partEvent, () => fold, { replay: true });
    expect(useWorkspaceLayoutStore.getState().getLayout("ws-live").workspaceTabs).toHaveLength(0);

    // 2. Replayed turn.ended arrives immediately behind it before q:subscribed.
    state.turns[0] = { ...state.turns[0], status: "ended", endedAt: 2, stopReason: "end_turn" };
    const endEvent: SessionEvent = {
      type: "event",
      envelope: {
        seq: 11,
        sessionId: "sess-1",
        event: {
          type: "turn.ended",
          sessionId: "sess-1",
          turnId: "turn-replay",
          timestamp: Date.now(),
          stopReason: "end_turn",
        },
      },
    };
    handleLiveBrowserShow(qc, "sess-1", endEvent, () => fold, { replay: true });

    // 3. q:subscribed flushes replay backlog — nothing opens because the turn ended inside replay.
    flushReplayedBrowserShows("sess-1");
    expect(useWorkspaceLayoutStore.getState().getLayout("ws-live").workspaceTabs).toHaveLength(0);
  });

  it("delivers replayed BrowserShow on q:subscribed when the turn is still running", () => {
    const part = toolPart(
      "show-replay-running",
      "BrowserShow",
      { url: "http://localhost:3000/still-running" },
      JSON.stringify({
        browserShow: { url: "http://localhost:3000/still-running", title: "Running" },
      })
    );
    const state = emptyConversation();
    state.turns.push({
      turnId: "turn-running",
      status: "running",
      startedAt: 1,
      messageIds: ["msg-1"],
    });
    const fold = { state, dirtyMessages: new Set<string>() };

    const partEvent: SessionEvent = {
      type: "event",
      envelope: {
        seq: 20,
        sessionId: "sess-1",
        event: {
          type: "message.part",
          sessionId: "sess-1",
          turnId: "turn-running",
          messageId: "msg-1",
          timestamp: Date.now(),
          part,
        },
      },
    };
    handleLiveBrowserShow(qc, "sess-1", partEvent, () => fold, { replay: true });
    // Buffered until q:subscribed confirms the turn did not already end in the replay backlog.
    expect(useWorkspaceLayoutStore.getState().getLayout("ws-live").workspaceTabs).toHaveLength(0);

    flushReplayedBrowserShows("sess-1");
    const browserTabs = useWorkspaceLayoutStore
      .getState()
      .getLayout("ws-live")
      .workspaceTabs.filter((t) => t.kind === "browser");
    expect(browserTabs).toHaveLength(1);
    expect(browserTabs[0]).toMatchObject({
      url: "http://localhost:3000/still-running",
      title: "Running",
    });
  });

  it("NEVER auto-opens external origins (security boundary for cookie-bearing Browser tab)", () => {
    const part = toolPart(
      "show-ext",
      "BrowserShow",
      { url: "https://mail.google.com/mail/u/0/" },
      JSON.stringify({ browserShow: { url: "https://mail.google.com/mail/u/0/" } })
    );
    const fold = { state: emptyConversation(), dirtyMessages: new Set<string>() };

    handleLiveBrowserShow(qc, "sess-1", livePartEvent(part), () => fold);
    expect(useWorkspaceLayoutStore.getState().getLayout("ws-live").workspaceTabs).toHaveLength(0);
  });

  describe("when the chat's agent has the page open in a tab of its own", () => {
    const url = "https://example.com/members";
    const show = (id: string, options?: { replay: boolean }) =>
      handleLiveBrowserShow(
        qc,
        "sess-1",
        livePartEvent(
          toolPart(id, "BrowserShow", { url }, JSON.stringify({ browserShow: { url } }))
        ),
        () => ({ state: emptyConversation(), dirtyMessages: new Set<string>() }),
        options
      );
    const layout = () => useWorkspaceLayoutStore.getState().getLayout("ws-live");
    beforeEach(() => void vi.stubGlobal("document", { activeElement: null }));
    afterEach(() => void vi.unstubAllGlobals());

    function openAgentTab(ownerSessionId: string): string {
      const tab = createBrowserTabItem("ws-live", "", { ownerSessionId, unseen: true });
      workspaceLayoutActions.addBackgroundBrowserTab("ws-live", tab);
      vi.spyOn(webviewManager, "get").mockReturnValue({ address: () => url } as never);
      return tab.id;
    }

    it("brings that tab forward, whatever its origin, and opens no second one", () => {
      const tabId = openAgentTab("sess-1");
      show("show-own");
      expect(layout().workspaceTabs.filter((tab) => tab.kind === "browser")).toHaveLength(1);
      expect(layout().activeWorkspaceTabId).toBe(tabId);
      expect(layout().panelMode).toBe("split");
    });

    it("waits for the end of a replay", () => {
      const tabId = openAgentTab("sess-1");
      show("show-replayed", { replay: true });
      expect(layout().activeWorkspaceTabId).not.toBe(tabId);
      flushReplayedBrowserShows("sess-1");
      expect(layout().activeWorkspaceTabId).toBe(tabId);
    });

    it("still opens nothing for an external page only another chat's agent has", () => {
      openAgentTab("sess-2");
      const before = layout();
      show("show-other");
      expect(layout()).toEqual(before);
    });
  });

  it("ignores BrowserShow parts belonging to an already-ended turn", () => {
    const part = toolPart(
      "show-ended",
      "BrowserShow",
      { url: "http://localhost:3000/old" },
      JSON.stringify({ browserShow: { url: "http://localhost:3000/old" } })
    );
    const state = emptyConversation();
    state.turns.push({
      turnId: "turn-1",
      status: "ended",
      startedAt: 1,
      endedAt: 2,
      stopReason: "end_turn",
      messageIds: ["msg-1"],
    });
    state.timeline.push({
      kind: "message",
      messageId: "msg-1",
      sessionId: "sess-1",
      turnId: "turn-1",
      role: "assistant",
      startedAt: 1,
      endedAt: 2,
      parts: [part],
    });

    handleLiveBrowserShow(qc, "sess-1", livePartEvent(part), () => ({
      state,
      dirtyMessages: new Set(),
    }));
    expect(useWorkspaceLayoutStore.getState().getLayout("ws-live").workspaceTabs).toHaveLength(0);
  });

  it("delivers live BrowserShow handoffs into localPreviewStore on relayed web and mobile", () => {
    resetLiveBrowserShowState();
    workspaceLayoutActions.resetAll();
    localPreviewActions.reset();

    const qc = new QueryClient();
    qc.setQueryData<Partial<Session>>(queryKeys.sessions.detail("sess-remote"), {
      id: "sess-remote",
      workspace_id: "ws-remote",
      provider_session_id: null,
    });
    const fold = { state: emptyConversation(), dirtyMessages: new Set<string>() };

    // Desktop relayed web: queues localPreviewStore + creates singleton background browser tab.
    vi.spyOn(openFromChat, "chatPlaceNow").mockReturnValueOnce({
      cloud: false,
      folder: null,
      browserTab: false,
      remoteLocalPreview: true,
      localPreviewTab: true,
      fileTab: true,
    });
    const desktopPart = toolPart(
      "remote-desktop-show",
      "BrowserShow",
      { url: "http://localhost:5173/dashboard" },
      JSON.stringify({
        browserShow: { url: "http://localhost:5173/dashboard", title: "Dashboard" },
      })
    );
    desktopPart.sessionId = "sess-remote";
    handleLiveBrowserShow(qc, "sess-remote", livePartEvent(desktopPart), () => fold);

    expect(useLocalPreviewStore.getState().pendingByWorkspace["ws-remote"]).toMatchObject({
      workspaceId: "ws-remote",
      port: 5173,
      rest: "/dashboard",
      focusTab: false,
    });
    expect(useLocalPreviewStore.getState().unseenByWorkspace["ws-remote"]).toBe(true);
    const tabs = useWorkspaceLayoutStore.getState().getLayout("ws-remote").workspaceTabs;
    expect(tabs.filter((t) => t.kind === "browser")).toHaveLength(1);
    expect(tabs.find((t) => t.kind === "browser")).toMatchObject({
      url: "http://localhost:5173/dashboard",
      title: "Dashboard",
      unseen: true,
    });

    // Explicitly focusing the singleton browser tab clears its unseen indicator.
    workspaceLayoutActions.openBrowserTab("ws-remote", "", { singleton: true });
    const focused = useWorkspaceLayoutStore
      .getState()
      .getLayout("ws-remote")
      .workspaceTabs.find((t) => t.kind === "browser");
    expect(focused?.kind === "browser" && focused.unseen).toBeUndefined();

    // Mobile relayed web: queues localPreviewStore + marks unseen without creating desktop tabs.
    workspaceLayoutActions.resetAll();
    localPreviewActions.reset();
    vi.spyOn(openFromChat, "chatPlaceNow").mockReturnValueOnce({
      cloud: false,
      folder: null,
      browserTab: false,
      remoteLocalPreview: true,
      localPreviewTab: true,
      fileTab: false,
    });
    const mobilePart = toolPart(
      "remote-mobile-show",
      "BrowserShow",
      { url: "http://localhost:3000/mobile-view" },
      JSON.stringify({
        browserShow: { url: "http://localhost:3000/mobile-view", title: "Mobile View" },
      })
    );
    mobilePart.sessionId = "sess-remote";
    handleLiveBrowserShow(qc, "sess-remote", livePartEvent(mobilePart), () => fold);

    expect(useLocalPreviewStore.getState().pendingByWorkspace["ws-remote"]).toMatchObject({
      workspaceId: "ws-remote",
      port: 3000,
      rest: "/mobile-view",
      focusTab: false,
    });
    expect(useLocalPreviewStore.getState().unseenByWorkspace["ws-remote"]).toBe(true);
    expect(useWorkspaceLayoutStore.getState().getLayout("ws-remote").workspaceTabs).toEqual([]);

    vi.restoreAllMocks();
    resetLiveBrowserShowState();
    localPreviewActions.reset();
  });
});

describe("a shown address", () => {
  afterEach(() => {
    webviewManager.disposeAll();
    vi.unstubAllGlobals();
  });

  it("loads in the page of the tab it reuses, once that page is attached", async () => {
    const { webviews } = stubWindow();
    const id = workspaceLayoutActions.openBrowserTab("ws-reuse", "http://localhost:3000/old");
    webviewManager.getOrCreate(id, "http://localhost:3000/old");
    const loadURL = vi.fn(async () => {});
    Object.assign(webviews[0], { loadURL });
    const url = "http://localhost:3000/new";
    const show = () =>
      workspaceLayoutActions.showUrlInBrowserTab("ws-reuse", url, { title: "New page" });
    expect(show()).toBe(id);
    expect(workspaceLayoutActions.getLayout("ws-reuse").workspaceTabs).toMatchObject([
      { url, title: "New page", agentShown: true },
    ]);
    await Promise.resolve();
    expect(loadURL).not.toHaveBeenCalled();
    webviews[0].dispatchEvent(new Event("did-attach"));
    await vi.waitFor(() => expect(loadURL).toHaveBeenCalledExactlyOnceWith(url));

    // The person is in the page now.
    webviews[0].focus();
    expect(show()).not.toBe(id);
    await Promise.resolve();
    expect(loadURL).toHaveBeenCalledOnce();
  });
});
