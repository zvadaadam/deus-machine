import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_TAB_OPEN_TIMEOUT_MS, agentTabSrc } from "@shared/browser";

const native = vi.hoisted(() => ({
  ready: vi.fn(async () => {}),
  tabReady: vi.fn(async (_tab: Record<string, unknown>): Promise<unknown> => ({ ok: true })),
  tabFailed: vi.fn(async (_requestId: string, _reason: string) => {}),
  setHeld: vi.fn(async (_tabId: string, _held: boolean) => {}),
  setPersonIn: vi.fn(async (_tabId: string, _isIn: boolean) => {}),
  onPersonIn: (listener: (event: { tabId: string }) => void) => {
    main.handlers.set("agent-browser:person-in", listener as never);
    return () => main.handlers.delete("agent-browser:person-in");
  },
}));
const main = vi.hoisted(() => ({ handlers: new Map<string, (event: never) => void>() }));
vi.mock("@/platform/native/agent-browser", () => native);
vi.mock("@/platform/native/events", () => ({
  on: (name: string, handler: (event: never) => void) => {
    main.handlers.set(name, handler);
    return () => main.handlers.delete(name);
  },
}));
vi.mock("@/shared/hooks/useQuerySubscription", () => ({ useQuerySubscription: () => {} }));

import { AgentTabs } from "@/features/browser/agent/AgentTabs";
import { showOwnTab } from "@/features/browser/agent/tabs";
import { ownerWords } from "@/features/browser/agent/words";
import { browserRuntimeActions } from "@/features/browser/store/browserRuntimeStore";
import { webviewManager } from "@/features/browser/webview-manager";
import { SIDEBAR_WORKSPACE_STATE, useWorkspacesByRepo } from "@/features/workspace/api";
import {
  useWorkspaceLayoutStore,
  useWorkspaceStore,
  workspaceLayoutActions,
} from "@/features/workspace/store";
import { isAgentTab } from "@/features/workspace-tabs/types";
import { queryKeys } from "@/shared/api/queryKeys";
import { stubWindow } from "./fakeWindow";

const win = stubWindow();
let root: Root;
let client: QueryClient;
const list = queryKeys.workspaces.byRepo(SIDEBAR_WORKSPACE_STATE);

const isHeld = (tab: { id: string }) => webviewManager.get(tab.id)!.held;
const show = (tab: { id: string }) =>
  webviewManager
    .get(tab.id)!
    .sync({ bounds: { x: 0, y: 0, width: 640, height: 400 }, isVisible: true });
const settle = () => new Promise<void>((done) => setTimeout(done));
const render = (sidebar?: ReactElement) =>
  act(() =>
    root.render(createElement(QueryClientProvider, { client }, createElement(AgentTabs), sidebar))
  );
const emit = (name: string, event: Record<string, unknown>) =>
  main.handlers.get(name)!(event as never);
const tabsOf = (workspaceId = "w1") =>
  workspaceLayoutActions.getLayout(workspaceId).workspaceTabs.filter(isAgentTab);

/** Main asks for a tab and its page becomes ready. */
async function open(requestId: string, sessionId = "s1", workspaceId = "w1", openerTabId?: string) {
  const before = win.webviews.length;
  emit("agent-browser:open-tab", { requestId, workspaceId, sessionId, openerTabId });
  win.webviews[before]?.dispatchEvent(new Event("dom-ready"));
  await settle();
  return tabsOf(workspaceId).at(-1)!;
}
beforeEach(() => {
  win.webviews.length = 0;
  win.createElement("button").focus();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  webviewManager.disposeAll();
  workspaceLayoutActions.resetAll();
  useWorkspaceStore.getState().selectWorkspace("w1");
  browserRuntimeActions.resetAll();
  client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  client.setQueryData(list, [
    {
      workspaces: [
        { id: "w1", kind: "worktree" },
        { id: "w2", kind: "worktree" },
        { id: "c1", kind: "cloud" },
      ],
    },
  ]);
  root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as never);
  render();
  vi.clearAllMocks();
});

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  vi.restoreAllMocks();
});

afterAll(() => vi.unstubAllGlobals());

it("tells main it can open tabs once the workspaces are read, and only then", () => {
  act(() => root.unmount());
  root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as never);
  const groups = client.getQueryData(list);
  client.clear();
  render();
  expect(native.ready).not.toHaveBeenCalled();
  client.setQueryData(list, groups);
  render();
  client.setQueryData(list, []);
  render();
  expect(native.ready).toHaveBeenCalledOnce();
});

describe("a tab an agent asks for", () => {
  it("opens blank behind the tab in front, and is offered with its page", async () => {
    workspaceLayoutActions.openToolTab("w1", "changes");
    workspaceLayoutActions.setPanelMode("w1", "chat");
    const { activeWorkspaceTabId } = workspaceLayoutActions.getLayout("w1");
    const tab = await open("r1");
    expect(tab).toMatchObject({ url: "", ownerSessionId: "s1", unseen: true });
    expect(workspaceLayoutActions.getLayout("w1")).toMatchObject({
      activeWorkspaceTabId,
      panelMode: "chat",
    });
    // The page is marked as an agent's by its first address, which the tab never stores.
    expect(win.webviews[0].attributes.get("src")).toBe(agentTabSrc("r1"));
    expect(native.tabReady).toHaveBeenCalledExactlyOnceWith({
      requestId: "r1",
      workspaceId: "w1",
      sessionId: "s1",
      tabId: tab.id,
      webContentsId: 1,
    });
    // Main hears how a tab stands once it knows the tab.
    expect(native.setHeld).toHaveBeenCalledExactlyOnceWith(tab.id, false);
    expect(native.setPersonIn).toHaveBeenCalledExactlyOnceWith(tab.id, false);
  });

  it("is refused in words for an unknown workspace and a cloud one", async () => {
    await open("r1", "s1", "gone");
    await open("r2", "s1", "c1");
    expect(native.tabFailed.mock.calls).toEqual([
      ["r1", "This chat's workspace is not open in Deus."],
      ["r2", "A cloud workspace has no tabs in this window."],
    ]);
    expect(win.webviews).toHaveLength(0);
  });

  it("goes when main refuses it, and says so when it closed before its page was ready", async () => {
    native.tabReady.mockResolvedValueOnce({ ok: false, reason: "This chat has six tabs." });
    await open("r1");
    expect(tabsOf()).toEqual([]);

    emit("agent-browser:open-tab", { requestId: "r2", workspaceId: "w1", sessionId: "s1" });
    workspaceLayoutActions.closeWorkspaceTab("w1", tabsOf()[0].id);
    await settle();
    expect(native.tabFailed).toHaveBeenCalledExactlyOnceWith("r2", expect.any(String));
    expect(native.tabReady).toHaveBeenCalledTimes(1);
  });

  it("is given up, and closed, when its page is not ready in time", async () => {
    vi.useFakeTimers();
    try {
      emit("agent-browser:open-tab", { requestId: "r1", workspaceId: "w1", sessionId: "s1" });
      await vi.advanceTimersByTimeAsync(AGENT_TAB_OPEN_TIMEOUT_MS - 1);
      expect(tabsOf()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(tabsOf()).toEqual([]);
      expect(native.tabFailed).toHaveBeenCalledExactlyOnceWith("r1", expect.any(String));
      expect(native.tabReady).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes on the agent's request or a confirmed archive, never a pending or refused one", async () => {
    const [first, second] = [await open("r1"), await open("r2")];
    emit("agent-browser:close-tab", { tabId: first.id });
    expect(tabsOf()).toEqual([second]);
    expect(webviewManager.get(first.id)).toBeNull();

    const page = webviewManager.get(second.id);
    let visible: string[] = [];
    function Sidebar() {
      visible = useWorkspacesByRepo().data![0].workspaces.map((w) => w.id);
      return null;
    }
    render(createElement(Sidebar));
    const archive = Promise.withResolvers<void>();
    const mutation = client.getMutationCache().build(client, {
      mutationKey: ["removeWorkspace"],
      mutationFn: (_ids: string[]) => archive.promise,
    });
    const pending = mutation.execute(["w1", "w2"]);
    await act(settle);
    expect(visible).not.toContain("w1");
    expect(webviewManager.get(second.id)).toBe(page);
    await act(async () => {
      archive.reject(new Error("Workspace list changed"));
      await expect(pending).rejects.toThrow("Workspace list changed");
      await settle();
    });
    expect(visible).toContain("w1");
    expect(webviewManager.get(second.id)).toBe(page);
    client.setQueryData(list, [{ workspaces: [{ id: "w2", kind: "worktree" }] }]);
    render();
    expect(tabsOf()).toEqual([]);
    expect(webviewManager.get(second.id)).toBeNull();
  });

  it("goes with its agent, unless the person looks at it, is in it or inspects it", async () => {
    const [parked, shown, front] = [await open("r1"), await open("r2"), await open("r6")];
    const [entered, held] = [await open("r3"), await open("r5")];
    const other = await open("r4", "s2");
    // On screen while the layout names a tab that is gone, as after a terminal closed elsewhere.
    show(shown);
    // In front with no page to see yet, as a popup the person asked for is.
    workspaceLayoutActions.selectWorkspaceTab("w1", front.id);
    show(entered);
    webviewManager.enter(entered.id);
    vi.spyOn(webviewManager.get(entered.id)!, "isOnScreen").mockReturnValue(false);
    browserRuntimeActions.updateTab(held.id, { selectorActive: true });
    emit("agent-browser:link-closed", { workspaceId: "w1", sessionId: "s1" });
    expect(tabsOf().map((tab) => tab.id)).toEqual(
      [shown, front, entered, held, other].map((tab) => tab.id)
    );
    expect(webviewManager.get(parked.id)).toBeNull();
  });
});

describe("a page the chat's agent already has open", () => {
  /** Where a tab's page is, as its <webview> says. */
  const at = (tab: { id: string }, url: string) =>
    Object.assign(webviewManager.get(tab.id)!.webview, { getURL: () => url });
  const layout = () => workspaceLayoutActions.getLayout("w1");

  it("comes forward in a visible panel, at any origin, as it stands", async () => {
    const tab = await open("r1");
    const loadURL = vi.fn();
    Object.assign(at(tab, "https://example.com/"), { loadURL });
    workspaceLayoutActions.openBrowserTab("w1", "http://localhost:3000/");
    workspaceLayoutActions.setPanelMode("w1", "chat");
    const { workspaceTabs } = layout();
    const loaded = win.webviews.length;

    // The same address, written another way.
    expect(showOwnTab("w1", "s1", "https://EXAMPLE.com:443")).toBe(true);
    expect(layout().activeWorkspaceTabId).toBe(tab.id);
    expect(layout().panelMode).toBe("split");
    expect(layout().workspaceTabs.map((t) => t.id)).toEqual(workspaceTabs.map((t) => t.id));
    expect(layout().workspaceTabs.find((t) => t.id === tab.id)).not.toHaveProperty("unseen", true);
    expect(win.webviews).toHaveLength(loaded);
    expect(loadURL).not.toHaveBeenCalled();
  });

  it("keeps a panel that fills the window", async () => {
    at(await open("r1"), "https://example.com/");
    workspaceLayoutActions.setPanelMode("w1", "content");
    expect(showOwnTab("w1", "s1", "https://example.com/")).toBe(true);
    expect(layout().panelMode).toBe("content");
  });

  it("waits behind, marked unseen, while the person is in another page", async () => {
    const tab = await open("r1");
    at(tab, "https://example.com/");
    const own = workspaceLayoutActions.openBrowserTab("w1", "http://localhost:3000/")!;
    webviewManager.getOrCreate(own, "").webview.focus();
    // Handled all the same: no second copy opens.
    expect(showOwnTab("w1", "s1", "https://example.com/")).toBe(true);
    expect(layout()).toMatchObject({ activeWorkspaceTabId: own, panelMode: "split" });
    expect(layout().workspaceTabs.find((t) => t.id === tab.id)).toMatchObject({ unseen: true });

    // A press on the card's Open takes the focus out of the page.
    win.createElement("button").focus();
    showOwnTab("w1", "s1", "https://example.com/");
    expect(layout().activeWorkspaceTabId).toBe(tab.id);
    // In the shown page itself nothing changes, and it is not unseen.
    webviewManager.get(tab.id)!.webview.focus();
    showOwnTab("w1", "s1", "https://example.com/");
    expect(layout().activeWorkspaceTabId).toBe(tab.id);
    expect(layout().workspaceTabs.find((t) => t.id === tab.id)).not.toHaveProperty("unseen", true);
  });

  it("is the one used last when two tabs are there", async () => {
    const first = await open("r1");
    const second = await open("r2");
    for (const tab of [first, second]) at(tab, "https://example.com/");
    emit("agent-browser:tab-used", { sessionId: "s1", tabId: first.id });
    showOwnTab("w1", "s1", "https://example.com/");
    expect(layout().activeWorkspaceTabId).toBe(first.id);

    // A replacement page cannot inherit a closed page's priority, even under the same id.
    workspaceLayoutActions.closeWorkspaceTab("w1", first.id);
    workspaceLayoutActions.addBackgroundBrowserTab("w1", first);
    webviewManager.getOrCreate(first.id, "", { isAgentPage: true });
    at(first, "https://example.com/").dispatchEvent(new Event("dom-ready"));
    const last = await open("r3");
    at(last, "https://example.com/");
    showOwnTab("w1", "s1", "https://example.com/");
    expect(layout().activeWorkspaceTabId).toBe(last.id);
  });

  it("is not another address, another chat's page or the person's own", async () => {
    at(await open("r1"), "https://example.com/a");
    at(await open("r2", "s2"), "https://example.com/b");
    workspaceLayoutActions.openBrowserTab("w1", "https://example.com/c");
    const before = layout();
    for (const path of ["b", "c", "a?page=2", "a#top"]) {
      expect(showOwnTab("w1", "s1", `https://example.com/${path}`)).toBe(false);
    }
    expect(showOwnTab("w1", "s1", "not an address")).toBe(false);
    expect(layout()).toEqual(before);
    at(tabsOf()[0], "not an address");
    expect(showOwnTab("w1", "s1", "https://example.com/")).toBe(false);
  });
});

describe("a tab held for the person", () => {
  it("does not look through layouts or pages as the person types an address", async () => {
    const tab = await open("r1");
    const layouts = vi.spyOn(useWorkspaceLayoutStore, "getState");
    const page = vi.spyOn(webviewManager, "get");
    browserRuntimeActions.updateTab(tab.id, { url: "draft" });
    browserRuntimeActions.updateTab(tab.id, { selectorActive: false });
    expect(layouts).not.toHaveBeenCalled();
    expect(page).not.toHaveBeenCalled();
  });

  it("is one whose inspector is on, and no other of its chat", async () => {
    const [inspected, other] = [await open("r1"), await open("r2")];
    native.setHeld.mockClear();
    browserRuntimeActions.updateTab(inspected.id, { selectorActive: true });
    expect([inspected, other].map(isHeld)).toEqual([true, false]);
    browserRuntimeActions.updateTab(inspected.id, { selectorActive: true });
    browserRuntimeActions.updateTab(inspected.id, { selectorActive: false });
    expect(isHeld(inspected)).toBe(false);
    expect(native.setHeld.mock.calls).toEqual([
      [inspected.id, true],
      [inspected.id, false],
    ]);
  });
});

describe("a popup of an agent's page", () => {
  const inFront = () => workspaceLayoutActions.getLayout("w1").activeWorkspaceTabId;

  it("comes to the front when the person is in the page, and closing it goes back there", async () => {
    const opener = await open("r1");
    workspaceLayoutActions.selectWorkspaceTab("w1", opener.id);
    show(opener);
    emit("agent-browser:person-in", { tabId: opener.id });
    const opening = open("r2", "s1", "w1", opener.id);
    webviewManager.get(opener.id)!.detach();
    show(tabsOf().at(-1)!);
    expect(webviewManager.isPersonHere(opener.id)).toBe(false);
    const popup = await opening;
    expect(popup.unseen).toBeUndefined();
    expect(inFront()).toBe(popup.id);
    expect(webviewManager.isPersonIn(popup.id)).toBe(true);
    expect(win.keysGoTo()).toBe(webviewManager.get(popup.id)!.webview);
    expect(native.setPersonIn.mock.calls.filter(([id]) => id === popup.id)).toEqual([
      [popup.id, true],
    ]);

    native.tabReady.mockResolvedValueOnce({ ok: false, reason: "This chat has six tabs." });
    workspaceLayoutActions.selectWorkspaceTab("w1", opener.id);
    show(opener);
    emit("agent-browser:person-in", { tabId: opener.id });
    await open("r3", "s1", "w1", opener.id);
    expect(inFront()).toBe(opener.id);
  });

  it.each(["tab", "workspace", "panel", "page for a field"])(
    "does not take focus back if the person left the %s before the popup was ready",
    async (left) => {
      const opener = await open("r1");
      show(opener);
      emit("agent-browser:person-in", { tabId: opener.id });
      const opening = open("r2", "s1", "w1", opener.id);
      const popup = tabsOf().at(-1)!;
      expect(inFront()).toBe(popup.id);
      if (left === "tab") workspaceLayoutActions.selectWorkspaceTab("w1", opener.id);
      if (left === "workspace") useWorkspaceStore.getState().selectWorkspace("w2");
      if (left === "panel") workspaceLayoutActions.setPanelMode("w1", "chat");
      const field = win.createElement("input");
      field.focus();
      await opening;
      expect(win.keysGoTo()).toBe(field);
      expect(native.setPersonIn).toHaveBeenLastCalledWith(popup.id, false);
    }
  );

  it("the person asked for opens though its agent left first, and its opener with it", async () => {
    const opener = await open("r1");
    workspaceLayoutActions.selectWorkspaceTab("w1", opener.id);
    show(opener);
    emit("agent-browser:person-in", { tabId: opener.id });
    const opening = open("r2", "s1", "w1", opener.id);
    const popup = tabsOf().at(-1)!;
    webviewManager.get(opener.id)!.detach();
    emit("agent-browser:link-closed", { workspaceId: "w1", sessionId: "s1" });
    expect(tabsOf().map((tab) => tab.id)).toEqual([popup.id]);
    show(popup);
    await opening;
    expect(native.tabReady).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: "r2" }));
    expect(inFront()).toBe(popup.id);
    expect(webviewManager.isPersonIn(popup.id)).toBe(true);
  });

  it("stays behind when the agent opened it, as does a tab it asked for", async () => {
    const opener = await open("r1");
    workspaceLayoutActions.selectWorkspaceTab("w1", opener.id);
    const popup = await open("r2", "s1", "w1", opener.id);
    const asked = await open("r3");
    expect([popup.unseen, asked.unseen]).toEqual([true, true]);
    expect(inFront()).toBe(opener.id);
  });
});

it("names whose tab it is, before its chat is read too", () => {
  expect(ownerWords({ name: "Codex", chatTitle: "Fix login" })).toBe("Codex's tab in “Fix login”");
  expect(ownerWords({ name: "the agent", chatTitle: null })).toBe("The agent's tab");
});
