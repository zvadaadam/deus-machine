// Exercise the window's IPC for a chat's browser tabs with fake guests.
// A real loopback client checks what reaches the CLI and when it is cut off.

import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session, WebContents } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { AGENT_TAB_OPEN_TIMEOUT_MS } from "../../../shared/browser";
import { agentBrowserPath } from "../../../shared/lib/agent-browser-link";
import {
  startAgentBrowserBridge,
  type AgentBrowserBridge,
} from "../../../apps/desktop/main/agent-browser-bridge";
import {
  AgentBrowserTabs,
  safeDownloadName,
  uniqueDownloadPath,
} from "../../../apps/desktop/main/agent-browser-tabs";

type Handler = (event: unknown, payload: unknown) => unknown;
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  contents: new Map<number, unknown>(),
  fromWebContents: vi.fn((): unknown => ({ id: "owner-win" })),
  sendToHost: vi.fn(),
  showMessageBox: vi.fn(async () => ({ response: 1, checkboxChecked: false })),
}));
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: mocks.fromWebContents },
  dialog: { showMessageBox: mocks.showMessageBox },
  ipcMain: { handle: (name: string, handler: Handler) => mocks.handlers.set(name, handler) },
  ipcRenderer: { sendToHost: mocks.sendToHost },
  webContents: { fromId: (id: number) => mocks.contents.get(id) },
}));
vi.mock("@/shared/utils/errorReporting", () => ({}));

const owner = { workspaceId: "workspace", sessionId: "chat" };
const other = { ...owner, sessionId: "other" };
const full = "This chat is at its limit of six browser tabs. Close one first.";
let bridge: AgentBrowserBridge;

async function setup() {
  const host = Object.assign(new EventEmitter(), {
    id: 1,
    getType: () => "window",
    isDestroyed: vi.fn(() => false),
    send: vi.fn(),
  });
  mocks.contents.set(1, host);
  const session = new EventEmitter();
  const log = vi.fn();
  const guest = (id: number, parent = host.id) => {
    let attached = false;
    const page = Object.assign(new EventEmitter(), {
      id,
      hostWebContents: { id: parent },
      isDestroyed: vi.fn(() => false),
      getType: () => "webview",
      getURL: vi.fn(() => "about:blank"),
      getTitle: vi.fn(() => "Page"),
      getLastWebPreferences: vi.fn(() => ({ disableDialogs: true })),
      loadURL: vi.fn(async () => {}),
      mainFrame: { processId: 1, framesInSubtree: [{ processId: 1 }] },
      printToPDF: vi.fn(async () => Buffer.from("%PDF-1.4\n")),
      debugger: Object.assign(new EventEmitter(), {
        isAttached: () => attached,
        attach: vi.fn(() => {
          attached = true;
        }),
        detach: vi.fn(() => {
          attached = false;
        }),
        sendCommand: vi.fn(async () => ({})),
      }),
      setBackgroundThrottling: vi.fn(),
      setAudioMuted: vi.fn(),
      reload: vi.fn(),
      sendInputEvent: vi.fn(),
    });
    // Mirror Electron 45's single built-in -run-dialog listener on each WebContents.
    page.on("-run-dialog", () => {});
    mocks.contents.set(id, page);
    return page;
  };
  const invoke = (name: string, payload?: object) =>
    mocks.handlers.get(name)!({ sender: host }, payload);
  const ready = (id: number, requestId: string, chat = owner, tabId = `tab-${id}`) =>
    invoke("agent_browser_tab_ready", { ...chat, requestId, tabId, webContentsId: id });
  bridge = await startAgentBrowserBridge({
    secret: () => "test",
    tabsOf: (chat) => registry.forChat(chat),
    log,
  });
  const registry = new AgentBrowserTabs(
    host as unknown as WebContents,
    bridge,
    session as unknown as Session,
    log
  );
  const tabs = registry.forChat(owner);
  const request = (chat = owner) => {
    const promise = registry.forChat(chat).open();
    const [channel, message] = host.send.mock.lastCall!;
    expect(channel).toBe("agent-browser:open-tab");
    expect(message).toEqual({ ...chat, requestId: expect.any(String) });
    return { promise, id: message.requestId as string };
  };
  const open = (id: number, chat = owner) => {
    const opening = request(chat);
    expect(ready(id, opening.id, chat)).toEqual({ ok: true });
    return opening.promise;
  };
  const connect = async (downloadDir?: string) => {
    const path = agentBrowserPath("test", owner.workspaceId, owner.sessionId, downloadDir);
    const socket = new WebSocket(`ws://127.0.0.1:${bridge.port}${path}`);
    await once(socket, "open");
    return socket;
  };
  invoke("agent_browser_ready");
  return {
    host,
    guest,
    invoke,
    ready,
    registry,
    tabs,
    request,
    connect,
    open,
    session,
    log,
  };
}

interface CommandReply {
  id: number;
  result?: Record<string, unknown>;
  error?: { message: string };
}

function commands(socket: WebSocket, tabId?: string) {
  let id = 0;
  const pending = new Map<
    number,
    { resolve: (message: CommandReply) => void; reject: (error: Error) => void }
  >();
  socket.on("message", (data) => {
    const message = JSON.parse(String(data)) as Partial<CommandReply>;
    if (typeof message.id !== "number") return;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    waiter.resolve(message as CommandReply);
  });
  socket.on("close", () => {
    for (const waiter of pending.values()) waiter.reject(new Error("Socket closed."));
    pending.clear();
  });
  return (method: string, params = {}, sessionId = tabId) =>
    new Promise<CommandReply>((resolve, reject) => {
      const mine = ++id;
      pending.set(mine, { resolve, reject });
      socket.send(JSON.stringify({ id: mine, method, params, sessionId }));
    });
}

afterEach(() => {
  bridge.setReady(false);
  bridge.server.close();
  mocks.handlers.clear();
  mocks.contents.clear();
  mocks.fromWebContents.mockReset().mockReturnValue({ id: "owner-win" });
  mocks.sendToHost.mockReset();
  mocks.showMessageBox.mockReset().mockResolvedValue({ response: 1, checkboxChecked: false });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the window's agent tabs", () => {
  it("uses the window's native calls and event subscription for focus and holds", async () => {
    const { guest, host, invoke, open } = await setup();
    const on = (name: string, listener: (event: unknown) => void) => {
      host.on(name, listener);
      return () => host.off(name, listener);
    };
    vi.stubGlobal("window", { electronAPI: { invoke, on } });
    const native = await import("@/platform/native/agent-browser");
    host.emit("did-navigate");
    expect(bridge.ready).toBe(false);
    await native.ready();
    expect(bridge.ready).toBe(true);
    const page = guest(10);
    const tab = await open(10);
    const enter = vi.fn();
    const stop = native.onPersonIn(enter);
    host.send.mockImplementation((name, data) => host.emit(name, data));
    await native.setHeld(tab.id, true);
    page.emit("before-mouse-event", {}, { type: "mouseDown", x: 4, y: 8 });
    expect(enter).toHaveBeenCalledExactlyOnceWith({ tabId: tab.id });
    host.emit("agent-browser:person-in", { tabId: tab.id, extra: true });
    expect(enter).toHaveBeenLastCalledWith({ tabId: tab.id });
    expect(tab).toMatchObject({ held: true, personIn: true, personActed: false });
    await native.setPersonIn(tab.id, false);
    await native.setHeld(tab.id, false);
    expect(tab.personHere).toBe(false);
    await native.setPersonIn(tab.id, true);
    expect(tab.personHere).toBe(true);
    stop();
    page.emit("before-mouse-event", {}, { type: "mouseDown", x: 2, y: 6 });
    expect(enter).toHaveBeenCalledTimes(2);
  });

  it("honours a hold on the same connection that opened the page", async () => {
    const { host, guest, invoke, ready, connect } = await setup();
    const socket = await connect();
    const call = commands(socket);
    const requested = Promise.withResolvers<string>();
    host.send.mockImplementationOnce((channel, payload) => {
      if (channel === "agent-browser:open-tab") requested.resolve(payload.requestId);
    });
    const opening = call("Target.createTarget", { url: "https://example.com" });
    const requestId = await requested.promise;
    expect(host.send.mock.lastCall![1]).not.toHaveProperty("openerTabId");
    const page = guest(10);
    expect(ready(10, requestId)).toEqual({ ok: true });
    expect(await opening).toEqual({ id: 1, result: { targetId: "tab-10" } });
    expect(page.debugger.sendCommand).toHaveBeenCalledWith("Page.navigate", {
      url: "https://example.com",
    });
    expect(host.send).toHaveBeenLastCalledWith("agent-browser:tab-used", {
      ...owner,
      tabId: "tab-10",
    });
    await invoke("agent_browser_set_held", { tabId: "tab-10", held: true });
    const refused = await call("Target.closeTarget", { targetId: "tab-10" });
    expect(refused.error?.message).toContain("The person's inspector is on");
    expect((await call("Page.getFrameTree", {}, "tab-10")).result).toEqual({});
    expect(host.send).toHaveBeenCalledTimes(2);
    await invoke("agent_browser_set_held", { tabId: "tab-10", held: false });
    expect((await call("Page.reload", {}, "tab-10")).result).toEqual({});
    expect(page.reload).toHaveBeenCalledOnce();
    await call("Input.dispatchMouseEvent", { type: "mousePressed", x: 14.5, y: 32 }, "tab-10");
    expect(host.send).toHaveBeenLastCalledWith("agent-browser:pointer", {
      tabId: "tab-10",
      x: 14.5,
      y: 32,
      pressed: true,
    });
    const preventDefault = vi.fn();
    const key = () => page.emit("before-input-event", { preventDefault }, { type: "keyDown" });
    page.sendInputEvent.mockImplementation(key);
    await call("Input.dispatchKeyEvent", { type: "keyDown", key: "k" }, "tab-10");
    expect(page.sendInputEvent).toHaveBeenCalledOnce();
    expect(preventDefault).not.toHaveBeenCalled();
    key();
    expect(preventDefault).toHaveBeenCalledOnce();
    await invoke("agent_browser_set_held", { tabId: "tab-10", held: true });
    key();
    expect(preventDefault).toHaveBeenCalledOnce();
  });

  it("distinguishes link presses from the person's and refuses just one action after a press or key", async () => {
    const { host, guest, invoke, open, connect } = await setup();
    const page = guest(10);
    const tab = await open(10);
    const tabId = tab.id;
    const call = commands(await connect(), tabId);
    await call("Target.attachToTarget", { targetId: tabId });
    const mouse = (x: number, type = "mouseDown") =>
      page.emit("before-mouse-event", {}, { type, x, y: 30 });
    const click = () => call("Input.dispatchMouseEvent", { type: "mousePressed", x: 14.5, y: 30 });
    const key = vi.fn();
    const press = () =>
      page.emit("before-input-event", { preventDefault: key }, { type: "keyDown" });
    // An iframe sees the link's press synchronously in its own coordinates.
    page.debugger.sendCommand.mockImplementationOnce(async () => {
      mouse(2);
      return {};
    });
    await click();
    mouse(25, "mouseMove");
    mouse(25, "mouseUp");
    expect(tab.personIn).toBe(false);
    // When delivery is deferred, only a press at the command's point is the link's.
    const sent = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<object>();
    page.debugger.sendCommand.mockImplementationOnce(() => {
      sent.resolve();
      return pending.promise;
    });
    const clicking = click();
    await sent.promise;
    mouse(25);
    expect(tab.personIn).toBe(true);
    expect(host.send).toHaveBeenLastCalledWith("agent-browser:person-in", { tabId });
    const events = host.send.mock.calls.length;
    mouse(14.5);
    expect(host.send).toHaveBeenCalledTimes(events);
    pending.resolve({});
    await clicking;
    const reload = () => call("Page.reload");
    expect((await reload()).error?.message).toMatch(/just used/);
    expect((await reload()).result).toEqual({});
    press();
    expect(key).not.toHaveBeenCalled();
    expect((await click()).error?.message).toMatch(/just used/);
    expect((await reload()).result).toEqual({});
    page.sendInputEvent.mockImplementation(press);
    expect((await call("Input.dispatchKeyEvent", { type: "keyDown", key: "k" })).result).toEqual(
      {}
    );
    expect((await reload()).result).toEqual({});
    page.debugger.sendCommand.mockRejectedValueOnce(new Error("Lost press."));
    expect((await click()).error?.message).toMatch(/Lost press/);
    mouse(14.5);
    expect((await reload()).error?.message).toMatch(/just used/);
    await invoke("agent_browser_set_person_in", { tabId, in: false });
    press();
    expect(key).toHaveBeenCalledOnce();
    expect((await reload()).result).toEqual({});
    expect(page.setAudioMuted.mock.calls).toEqual([[true], [false]]);
    await invoke("agent_browser_set_held", { tabId, held: true });
    mouse(30);
    press();
    expect(key).toHaveBeenCalledOnce();
    await invoke("agent_browser_set_held", { tabId, held: false });
    expect(tab.personHere).toBe(true);
    expect((await reload()).result).toEqual({});
  });

  it("tracks overlapping deferred mouse presses independently so neither looks like the person", async () => {
    const { host, guest, open, connect } = await setup();
    const page = guest(10);
    const tab = await open(10);
    const call = commands(await connect(), tab.id);
    await call("Target.attachToTarget", { targetId: tab.id });
    const first = Promise.withResolvers<object>();
    const second = Promise.withResolvers<object>();
    let sends = 0;
    const bothSent = Promise.withResolvers<void>();
    page.debugger.sendCommand.mockImplementation(() => {
      sends++;
      if (sends === 2) bothSent.resolve();
      return sends === 1 ? first.promise : second.promise;
    });
    const click1 = call("Input.dispatchMouseEvent", { type: "mousePressed", x: 14.5, y: 30 });
    const click2 = call("Input.dispatchMouseEvent", { type: "mousePressed", x: 80, y: 40 });
    await bothSent.promise;
    host.send.mockClear();
    // Deliver first press after second was already sent, then second press.
    page.emit("before-mouse-event", {}, { type: "mouseDown", x: 14.5, y: 30 });
    page.emit("before-mouse-event", {}, { type: "mouseDown", x: 80, y: 40 });
    expect(tab.personIn).toBe(false);
    expect(host.send).not.toHaveBeenCalled();
    first.resolve({});
    second.resolve({});
    await Promise.all([click1, click2]);

    // A failed press removes only its own marker; a human press at other coordinates still counts.
    const third = Promise.withResolvers<object>();
    const fourth = Promise.withResolvers<object>();
    sends = 0;
    const pairSent = Promise.withResolvers<void>();
    page.debugger.sendCommand.mockImplementation(() => {
      sends++;
      if (sends === 2) pairSent.resolve();
      return sends === 1 ? third.promise : fourth.promise;
    });
    const click3 = call("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 20 });
    const click4 = call("Input.dispatchMouseEvent", { type: "mousePressed", x: 50, y: 60 });
    await pairSent.promise;
    third.reject(new Error("Lost press."));
    expect((await click3).error?.message).toMatch(/Lost press/);
    page.emit("before-mouse-event", {}, { type: "mouseDown", x: 50, y: 60 });
    expect(tab.personIn).toBe(false);
    page.emit("before-mouse-event", {}, { type: "mouseDown", x: 99, y: 99 });
    expect(tab.personIn).toBe(true);
    fourth.resolve({});
    await click4;
  });

  it("uses the window's tab id, keeps audio on after a hold and finishes close only on destruction", async () => {
    const { host, guest, invoke, ready, registry, tabs, request } = await setup();
    const page = guest(10);
    const opening = request();
    expect(registry.waitingOn(opening.id)).toBe(true);
    expect(tabs.list()).toEqual([]);
    expect(ready(10, opening.id)).toEqual({ ok: true });
    const tab = await opening.promise;
    expect(registry.waitingOn(opening.id)).toBe(false);
    expect(tab.id).toBe("tab-10");
    expect(tab.page).toBe(page);
    expect(page.setBackgroundThrottling).toHaveBeenCalledWith(false);
    expect(registry.owns(page as unknown as WebContents)).toBe(true);
    await invoke("agent_browser_set_person_in", { tabId: tab.id, in: "false" });
    await invoke("agent_browser_set_held", { tabId: tab.id, held: 1 });
    expect(tab.personHere).toBe(false);
    expect(registry.unattended(tab.page as WebContents)).toBe(true);
    expect(page.setAudioMuted).toHaveBeenCalledExactlyOnceWith(true);
    await invoke("agent_browser_set_held", { tabId: tab.id, held: true });
    expect(tab.personHere).toBe(true);
    expect(registry.unattended(tab.page as WebContents)).toBe(false);
    await invoke("agent_browser_set_held", { tabId: tab.id, held: false });
    expect(tab.personHere).toBe(false);
    expect(page.setAudioMuted.mock.calls).toEqual([[true], [false]]);

    const closed = vi.fn();
    const closing = tabs.close(tab.id).then(closed);
    expect(host.send).toHaveBeenLastCalledWith("agent-browser:close-tab", { tabId: tab.id });
    await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    expect(tabs.list()).toEqual([tab]);
    page.emit("destroyed");
    await closing;
    expect(closed).toHaveBeenCalledOnce();
    expect(tabs.list()).toEqual([]);
    expect(registry.owns(page as unknown as WebContents)).toBe(false);
  });

  it("refuses a window, another host's guest, missing and destroyed pages, and duplicate ownership", async () => {
    const { guest, request, ready, tabs, open } = await setup();
    guest(20, 2);
    guest(21).isDestroyed.mockReturnValue(true);
    for (const id of [1, 20, 21, 99]) {
      const opening = request();
      expect(ready(id, opening.id)).toEqual({ ok: false, reason: expect.any(String) });
      await expect(opening.promise).rejects.toThrow(/this window/);
    }
    const page = guest(10);
    guest(11);
    guest(12).getLastWebPreferences.mockReturnValue({ disableDialogs: false });
    const ordinary = request();
    expect(ready(12, ordinary.id)).toMatchObject({ ok: false });
    await expect(ordinary.promise).rejects.toThrow(/agent's browser tab/);
    const opening = request();
    expect(ready(10, opening.id, other)).toMatchObject({ ok: false });
    await expect(opening.promise).rejects.toThrow(/this chat/i);
    expect(tabs.list()).toEqual([]);
    await open(10);
    for (const [id, tabId] of [
      [10, "second-id"],
      [11, "tab-10"],
    ] as const) {
      const duplicate = request(other);
      expect(ready(id, duplicate.id, other, tabId)).toMatchObject({ ok: false });
      await expect(duplicate.promise).rejects.toThrow(/already in use/);
    }
    expect(page.setBackgroundThrottling).toHaveBeenCalledOnce();
  });

  it("propagates failure and expires unanswered requests at 15 seconds, including late replies", async () => {
    const { guest, request, invoke, ready, tabs } = await setup();
    vi.useFakeTimers();
    guest(10);
    const first = request();
    invoke("agent_browser_tab_failed", { requestId: first.id, reason: "Workspace closed." });
    await expect(first.promise).rejects.toThrow("Workspace closed.");
    expect(ready(10, first.id)).toMatchObject({ ok: false });
    const next = request();
    const failed = expect(next.promise).rejects.toThrow(/15 seconds/);
    await vi.advanceTimersByTimeAsync(AGENT_TAB_OPEN_TIMEOUT_MS - 1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await failed;
    expect(ready(10, next.id)).toMatchObject({ ok: false });
    expect(tabs.list()).toEqual([]);
  });

  it("cancels downloads and ignores the unload veto only while nobody is in the agent tab", async () => {
    const { guest, session, invoke, open } = await setup();
    const agent = guest(10);
    const ordinary = guest(11);
    const tab = await open(10);
    const download = (source: unknown) => {
      const preventDefault = vi.fn();
      session.emit("will-download", { preventDefault }, {}, source);
      return preventDefault;
    };
    const unload = () => {
      const preventDefault = vi.fn();
      agent.emit("will-prevent-unload", { preventDefault });
      return preventDefault;
    };
    expect(download(ordinary)).not.toHaveBeenCalled();
    expect(download(undefined)).not.toHaveBeenCalled();
    expect(download(agent)).toHaveBeenCalledOnce();
    expect(unload()).toHaveBeenCalledOnce();
    await invoke("agent_browser_set_held", { tabId: tab.id, held: true });
    expect(download(agent)).not.toHaveBeenCalled();
    expect(unload()).not.toHaveBeenCalled();
    await invoke("agent_browser_set_held", { tabId: tab.id, held: false });
    expect(download(agent)).toHaveBeenCalledOnce();
    expect(unload()).toHaveBeenCalledOnce();
    await invoke("agent_browser_set_person_in", { tabId: tab.id, in: true });
    expect(download(agent)).not.toHaveBeenCalled();
    expect(unload()).not.toHaveBeenCalled();
    await invoke("agent_browser_set_person_in", { tabId: tab.id, in: false });
    expect(download(agent)).toHaveBeenCalledOnce();
    expect(unload()).toHaveBeenCalledOnce();
    agent.emit("destroyed");
    expect(download(agent)).not.toHaveBeenCalled();
  });

  it("reserves the sixth place, includes popups in the limit and releases a person's closed tab", async () => {
    const { host, guest, ready, registry, tabs, request, open, log } = await setup();
    const pages = Array.from({ length: 8 }, (_, index) => guest(index + 10));
    for (let id = 10; id < 15; id++) await open(id);
    const sixth = request();
    await expect(tabs.open()).rejects.toThrow(full);
    await registry.openPopup(pages[0] as unknown as WebContents, "https://example.com");
    expect(log).toHaveBeenCalledWith(expect.stringContaining(full));
    expect(host.send).toHaveBeenCalledTimes(6);
    expect(ready(15, sixth.id)).toEqual({ ok: true });
    await sixth.promise;
    await expect(tabs.open()).rejects.toThrow(full);
    const another = { ...owner, workspaceId: "another" };
    await open(17, another);
    expect(
      registry
        .forChat(another)
        .list()
        .map((tab) => tab.id)
    ).toEqual(["tab-17"]);
    await expect(tabs.close("tab-17")).rejects.toThrow(/no such tab/);
    pages[0].emit("destroyed");
    await open(16);
    expect(tabs.list()).toHaveLength(6);
  });

  it("reports popups to every connection and tab switches and the last disconnect once per chat", async () => {
    const { host, guest, ready, tabs, connect, open, registry } = await setup();
    const first = await connect();
    const second = await connect();
    const page = guest(10);
    await open(10);
    const created = [once(first, "message"), once(second, "message")];
    const url = "https://example.com/next";
    const popup = registry.openPopup(page as unknown as WebContents, url);
    const [channel, payload] = host.send.mock.lastCall!;
    expect(channel).toBe("agent-browser:open-tab");
    expect(payload).toEqual({ ...owner, requestId: expect.any(String), openerTabId: "tab-10" });
    const next = guest(11);
    expect(ready(11, payload.requestId)).toEqual({ ok: true });
    await popup;
    expect(next.debugger.sendCommand).toHaveBeenCalledWith("Page.setInterceptFileChooserDialog", {
      enabled: true,
    });
    expect(next.debugger.sendCommand).toHaveBeenCalledBefore(next.loadURL);
    expect(next.loadURL).toHaveBeenCalledWith(url);
    for (const [data] of await Promise.all(created)) {
      expect(JSON.parse(String(data))).toMatchObject({
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "tab-11" } },
      });
    }
    host.send.mockClear();
    tabs.used("tab-10");
    tabs.used("tab-10");
    tabs.used("tab-11");
    expect(host.send.mock.calls).toEqual([
      ["agent-browser:tab-used", { ...owner, tabId: "tab-10" }],
      ["agent-browser:tab-used", { ...owner, tabId: "tab-11" }],
    ]);
    const firstClosed = once(first, "close");
    first.close();
    await firstClosed;
    expect(host.send).toHaveBeenCalledTimes(2);
    const destroyed = once(second, "message");
    page.emit("destroyed");
    const [data] = await destroyed;
    expect(JSON.parse(String(data))).toEqual({
      method: "Target.targetDestroyed",
      params: { targetId: "tab-10" },
    });
    second.close();
    await vi.waitFor(() => expect(host.send).toHaveBeenCalledTimes(3));
    expect(host.send).toHaveBeenLastCalledWith("agent-browser:link-closed", owner);
    expect(tabs.list().map((tab) => tab.id)).toEqual(["tab-11"]);
    expect(next.debugger.detach).toHaveBeenCalledOnce();
  });

  it("updates the cached target when a popup or its opener changes URL or title", async () => {
    const { host, guest, ready, connect, open, registry } = await setup();
    const page = guest(10);
    await open(10);
    const socket = await connect();
    const events: unknown[] = [];
    socket.on("message", (data) => events.push(JSON.parse(String(data))));
    const url = "https://example.com/next";
    const popup = registry.openPopup(page as unknown as WebContents, url);
    const next = guest(11);
    expect(ready(11, host.send.mock.lastCall![1].requestId)).toEqual({ ok: true });
    await popup;
    next.getURL.mockReturnValue(url);
    next.emit("did-navigate");
    next.emit("did-navigate-in-page");
    next.getTitle.mockReturnValue("Sign in");
    next.emit("page-title-updated");
    page.getURL.mockReturnValue(url + "#home");
    page.emit("did-navigate-in-page");
    const changed = (targetId: string, url: string, title: string) => ({
      method: "Target.targetInfoChanged",
      params: { targetInfo: { targetId, url, title, type: "page", attached: false } },
    });
    await vi.waitFor(() => expect(events).toHaveLength(4));
    expect(events).toMatchObject([
      {
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "tab-11", url: "about:blank" } },
      },
      changed("tab-11", url, "Page"),
      changed("tab-11", url, "Sign in"),
      changed("tab-10", url + "#home", "Page"),
    ]);
  });

  it("detaches a kept page only when its last client leaves and prepares it again on reconnect", async () => {
    const { guest, open, connect } = await setup();
    const page = guest(10);
    await open(10);
    const attach = async () => {
      const socket = await connect();
      const reply = once(socket, "message");
      socket.send(
        JSON.stringify({ id: 1, method: "Target.attachToTarget", params: { targetId: "tab-10" } })
      );
      const [data] = await reply;
      expect(JSON.parse(String(data)).result).toEqual({ sessionId: "tab-10" });
      return socket;
    };
    const first = await attach();
    const second = await attach();
    expect(page.debugger.attach).toHaveBeenCalledOnce();
    first.close();
    await vi.waitFor(() => expect(page.debugger.listenerCount("message")).toBe(1));
    expect(page.debugger.detach).not.toHaveBeenCalled();
    second.close();
    await vi.waitFor(() => expect(page.debugger.detach).toHaveBeenCalledOnce());
    await attach();
    expect(page.debugger.attach).toHaveBeenCalledTimes(2);
    expect(page.debugger.sendCommand.mock.calls).toEqual([
      ["Page.setInterceptFileChooserDialog", { enabled: true }],
      ["Page.setInterceptFileChooserDialog", { enabled: true }],
    ]);
  });

  it("lets a person open a seventh tab and counts it against subsequent agent opens", async () => {
    const { guest, host, invoke, open, ready, registry, tabs } = await setup();
    const pages = Array.from({ length: 7 }, (_, i) => guest(10 + i));
    for (let id = 10; id < 16; id++) await open(id);
    await invoke("agent_browser_set_person_in", { tabId: "tab-10", in: true });
    const popup = registry.openPopup(
      pages[0] as unknown as WebContents,
      "https://example.com/sign-in"
    );
    expect(ready(16, host.send.mock.lastCall![1].requestId)).toEqual({ ok: true });
    await popup;
    expect(tabs.list()).toHaveLength(7);
    expect(tabs.list()[6]).toMatchObject({ held: false, personIn: true });
    expect(pages[6].setAudioMuted).toHaveBeenCalledExactlyOnceWith(false);
    await expect(tabs.open()).rejects.toThrow(full);
    pages[1].emit("destroyed");
    await expect(tabs.open()).rejects.toThrow(full);
    pages[2].emit("destroyed");
    guest(17);
    await open(17);
    expect(tabs.list()).toHaveLength(6);
  });

  it("closes a failed popup and releases its place when the page is destroyed", async () => {
    const { guest, host, open, ready, registry, tabs, log } = await setup();
    const opener = guest(10);
    await open(10);
    const popup = registry.openPopup(opener as unknown as WebContents, "https://example.com/");
    const page = guest(11);
    page.debugger.sendCommand.mockRejectedValueOnce(new Error("Cannot intercept the chooser."));
    expect(ready(11, host.send.mock.lastCall![1].requestId)).toEqual({ ok: true });
    await popup;
    expect(page.loadURL).not.toHaveBeenCalled();
    expect(host.send).toHaveBeenLastCalledWith("agent-browser:close-tab", { tabId: "tab-11" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Cannot intercept"));
    page.emit("destroyed");
    expect(tabs.list().map((tab) => tab.id)).toEqual(["tab-10"]);
  });

  it("logs a failed popup load by its code, never its address", async () => {
    const { guest, host, open, ready, registry, log } = await setup();
    const opener = guest(10);
    await open(10);
    const url = "https://example.com/callback?code=one-time";
    const popup = registry.openPopup(opener as unknown as WebContents, url);
    const page = guest(11);
    page.loadURL.mockRejectedValueOnce(
      Object.assign(new Error(`ERR_ABORTED (-3) loading '${url}'`), { code: "ERR_ABORTED" })
    );
    expect(ready(11, host.send.mock.lastCall![1].requestId)).toEqual({ ok: true });
    await popup;
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "[agent-browser] Could not open popup: ERR_ABORTED"
    );
  });

  it("counts pending popups toward a hard cap of twelve even during a hold", async () => {
    const { guest, host, invoke, open, ready, registry, tabs, log } = await setup();
    const opener = guest(10);
    await open(10);
    await invoke("agent_browser_set_held", { tabId: "tab-10", held: true });
    const popup = () => registry.openPopup(opener as unknown as WebContents, "https://example.com");
    const openings = Array.from({ length: 11 }, () => ({
      promise: popup(),
      id: host.send.mock.lastCall![1].requestId,
    }));
    await popup();
    expect(host.send).toHaveBeenCalledTimes(12);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("twelve browser tabs"));
    for (const [index, opening] of openings.entries()) {
      guest(index + 11);
      expect(ready(index + 11, opening.id)).toEqual({ ok: true });
      await opening.promise;
    }
    await popup();
    expect(tabs.list()).toHaveLength(12);
    expect(host.send).toHaveBeenCalledTimes(12);
    await expect(tabs.open()).rejects.toThrow(full);
  });

  it("stops waiting for close after 15 seconds but keeps ownership until destruction", async () => {
    const { guest, tabs, open } = await setup();
    const page = guest(10);
    const tab = await open(10);
    vi.useFakeTimers();
    const closing = expect(tabs.close(tab.id)).rejects.toThrow(
      "The browser tab did not close within 15 seconds."
    );
    await vi.advanceTimersByTimeAsync(14_999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(tabs.list()).toEqual([tab]);
    page.emit("destroyed");
    expect(tabs.list()).toEqual([]);
  });

  it("gives a popup the opener's presence at request time without copying its inspector", async () => {
    const { guest, host, invoke, open, ready, registry, session, tabs } = await setup();
    const opener = guest(10);
    await open(10);
    // Person is in the opener when the popup is requested, then loses focus while the popup mounts.
    await invoke("agent_browser_set_held", { tabId: "tab-10", held: true });
    const url = "https://example.com/sign-in";
    const popup = registry.openPopup(opener as unknown as WebContents, url);
    await invoke("agent_browser_set_held", { tabId: "tab-10", held: false });
    const page = guest(11);
    expect(ready(11, host.send.mock.lastCall![1].requestId)).toEqual({ ok: true });
    expect(tabs.list()[1]).toMatchObject({ held: false, personIn: true });
    const preventDefault = vi.fn();
    session.emit("will-download", { preventDefault }, {}, page);
    expect(preventDefault).not.toHaveBeenCalled();
    await popup;
    await invoke("agent_browser_set_person_in", { tabId: "tab-11", in: true });
    expect(page.setAudioMuted).toHaveBeenCalledExactlyOnceWith(false);
    expect(page.setAudioMuted).toHaveBeenCalledBefore(page.loadURL);
    expect(page.loadURL).toHaveBeenCalledWith(url);
    // The person's own popup is prepared by the CLI that attaches to it, if one does.
    expect(page.debugger.attach).not.toHaveBeenCalled();
  });

  it("opens a popup the person asked for though the last CLI left first, and its opener with it", async () => {
    const { guest, host, invoke, open, ready, registry, tabs, connect, log } = await setup();
    const opener = guest(10);
    await open(10);
    const socket = await connect();
    await commands(socket)("Target.getTargets");
    await invoke("agent_browser_set_person_in", { tabId: "tab-10", in: true });
    const url = "https://example.com/sign-in";
    const popup = registry.openPopup(opener as unknown as WebContents, url);
    const { requestId } = host.send.mock.lastCall![1];
    socket.close();
    await vi.waitFor(() =>
      expect(host.send).toHaveBeenLastCalledWith("agent-browser:link-closed", owner)
    );
    // The window closes the opener, which nobody is in or looks at any more.
    opener.emit("destroyed");
    const page = guest(11);
    expect(ready(11, requestId)).toEqual({ ok: true });
    await popup;
    expect(page.loadURL).toHaveBeenCalledExactlyOnceWith(url);
    expect(tabs.list()).toMatchObject([{ id: "tab-11", personIn: true }]);
    expect(host.send).not.toHaveBeenCalledWith("agent-browser:close-tab", expect.anything());
    expect(log).not.toHaveBeenCalled();
  });

  it("gives up an agent's own popup when the last CLI leaves before it is ready", async () => {
    const { guest, host, open, ready, registry, connect, log } = await setup();
    const opener = guest(10);
    await open(10);
    const socket = await connect();
    await commands(socket)("Target.getTargets");
    const popup = registry.openPopup(opener as unknown as WebContents, "https://example.com/");
    const { requestId } = host.send.mock.lastCall![1];
    socket.close();
    await popup;
    expect(log).toHaveBeenCalledWith(expect.stringContaining("link closed"));
    guest(11);
    expect(ready(11, requestId)).toMatchObject({ ok: false });
  });

  it("cancels pending opens on reload and rejects their replies even after readiness", async () => {
    const { host, guest, ready, request, invoke, connect } = await setup();
    const socket = await connect();
    const closed = once(socket, "close");
    guest(10);
    const pending = request();
    host.emit("did-navigate");
    await expect(pending.promise).rejects.toThrow(/link closed/);
    await closed;
    expect(ready(10, pending.id)).toMatchObject({ ok: false });
    invoke("agent_browser_ready");
    expect(ready(10, pending.id)).toMatchObject({ ok: false });
  });

  it.each(["did-navigate", "render-process-gone", "destroyed"])(
    "requires a new readiness signal after %s",
    async (event) => {
      const { host, guest, ready, registry, connect, open } = await setup();
      const socket = await connect();
      const closed = once(socket, "close");
      guest(10);
      await open(10);
      host.emit("did-navigate-in-page");
      expect(bridge.ready).toBe(true);
      host.emit(event);
      await closed;
      expect(bridge.ready).toBe(false);
      expect(registry.forChat(owner).list()).toEqual([]);
      expect(ready(10, "old")).toMatchObject({ ok: false });
    }
  );

  it("holds dialogs for an attached CLI, cancels on disconnect or unattended, and hands off when the person presses in", async () => {
    const { guest, open, connect } = await setup();
    const page = guest(10);
    const tab = await open(10);

    // No CLI attached yet -> cancelled immediately, no native sheet.
    const noClient = vi.fn();
    page.emit("-run-dialog", { dialogType: "confirm", messageText: "Sure?" }, noClient);
    expect(noClient).toHaveBeenCalledExactlyOnceWith(false, "");
    expect(mocks.showMessageBox).not.toHaveBeenCalled();

    // Attach a CLI -> dialog is held without a native sheet.
    const socket = await connect();
    const call = commands(socket, tab.id);
    await call("Target.attachToTarget", { targetId: tab.id });

    const heldForAgent = vi.fn();
    page.emit("-run-dialog", { dialogType: "confirm", messageText: "Delete?" }, heldForAgent);
    expect(heldForAgent).not.toHaveBeenCalled();
    expect(mocks.showMessageBox).not.toHaveBeenCalled();

    // CLI answers it -> forwarded; Page.javascriptDialogClosed clears the held dialog.
    expect((await call("Page.handleJavaScriptDialog", { accept: true })).result).toEqual({});
    expect(page.debugger.sendCommand).toHaveBeenLastCalledWith(
      "Page.handleJavaScriptDialog",
      { accept: true },
      undefined
    );
    const closedEvent = once(socket, "message");
    page.debugger.emit("message", {}, "Page.javascriptDialogClosed", { result: true });
    expect(JSON.parse(String((await closedEvent)[0]))).toMatchObject({
      method: "Page.javascriptDialogClosed",
    });

    // Next confirm is held, then the person presses in -> handed off to our message box.
    const box = Promise.withResolvers<{ response: number; checkboxChecked: boolean }>();
    mocks.showMessageBox.mockReturnValueOnce(box.promise);
    const handedOff = vi.fn();
    page.emit("-run-dialog", { dialogType: "confirm", messageText: "Keep?" }, handedOff);
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
    page.emit("before-mouse-event", {}, { type: "mouseDown", x: 10, y: 10 });
    expect(mocks.showMessageBox).toHaveBeenCalledOnce();
    const [win, opts] = mocks.showMessageBox.mock.calls[0] as unknown as [
      unknown,
      {
        message: string;
        buttons: string[];
        defaultId: number;
        cancelId: number;
        signal: AbortSignal;
      },
    ];
    expect(win).toEqual({ id: "owner-win" });
    expect(opts.message).toBe("Keep?");
    expect(opts.buttons).toEqual(["OK", "Cancel"]);
    expect(opts.defaultId).toBe(0);
    expect(opts.cancelId).toBe(1);
    // Agent cannot answer while the person owns the dialog.
    expect((await call("Page.handleJavaScriptDialog", { accept: true })).error?.message).toContain(
      "the dialog is theirs"
    );
    box.resolve({ response: 0, checkboxChecked: false });
    await vi.waitFor(() => expect(handedOff).toHaveBeenCalledExactlyOnceWith(true, ""));

    // Native alert while person is in the tab uses OK as default and aborts on -cancel-dialogs.
    const alertBox = Promise.withResolvers<{ response: number; checkboxChecked: boolean }>();
    mocks.showMessageBox.mockReturnValueOnce(alertBox.promise);
    const aborted = vi.fn();
    page.emit("-run-dialog", { dialogType: "alert", messageText: "Heads up" }, aborted);
    const [, alertOpts] = mocks.showMessageBox.mock.calls[1] as unknown as [
      unknown,
      { buttons: string[]; defaultId: number; cancelId: number; signal: AbortSignal },
    ];
    expect(alertOpts.buttons).toEqual(["OK"]);
    expect(alertOpts.defaultId).toBe(0);
    expect(alertOpts.cancelId).toBe(0);
    expect(alertOpts.signal.aborted).toBe(false);
    page.emit("-cancel-dialogs");
    expect(alertOpts.signal.aborted).toBe(true);
    alertBox.resolve({ response: 0, checkboxChecked: false });
    await Promise.resolve();
    expect(aborted).not.toHaveBeenCalled();

    // Person leaves, another dialog is held, then last CLI disconnects -> cancelled.
    await tab.setPresence("personIn", false);
    const onDisconnect = vi.fn();
    page.emit("-run-dialog", { dialogType: "confirm", messageText: "Leave?" }, onDisconnect);
    expect(onDisconnect).not.toHaveBeenCalled();
    socket.close();
    await vi.waitFor(() => expect(onDisconnect).toHaveBeenCalledExactlyOnceWith(false, ""));
  });

  it("keeps the disableDialogs fallback and logs once if Electron's -run-dialog listener count changes", async () => {
    const { guest, open, log } = await setup();
    const zero = guest(10);
    zero.removeAllListeners("-run-dialog");
    await open(10);
    expect(zero.listenerCount("-run-dialog")).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("-run-dialog"));

    const two = guest(11);
    const extra = vi.fn();
    two.on("-run-dialog", extra);
    await open(11);
    expect(two.listenerCount("-run-dialog")).toBe(2);
    // Logged only once across both mismatched guests.
    expect(log.mock.calls.filter(([m]) => String(m).includes("-run-dialog"))).toHaveLength(1);
  });

  it("sanitizes site download names and avoids overwriting existing or in-flight files", () => {
    expect(safeDownloadName("../x")).toBe("x");
    expect(safeDownloadName("../../etc/passwd")).toBe("passwd");
    expect(safeDownloadName("/etc/passwd")).toBe("passwd");
    expect(safeDownloadName("C:\\evil\\file.csv")).toBe("file.csv");
    expect(safeDownloadName("a\0b/c.txt")).toBe("c.txt");
    expect(safeDownloadName("")).toBe("download");
    expect(safeDownloadName(".")).toBe("download");
    expect(safeDownloadName("..")).toBe("download");

    const dir = mkdtempSync(join(tmpdir(), "deus-dl-name-"));
    try {
      const first = uniqueDownloadPath(dir, "report.csv");
      expect(first).toBe(join(dir, "report.csv"));
      writeFileSync(first, "one");
      const second = uniqueDownloadPath(dir, "report.csv");
      expect(second).toBe(join(dir, "report (1).csv"));
      const third = uniqueDownloadPath(dir, "report.csv", new Set([second]));
      expect(third).toBe(join(dir, "report (2).csv"));
      writeFileSync(join(dir, ".env"), "x");
      expect(uniqueDownloadPath(dir, ".env")).toBe(join(dir, ".env (1)"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("saves unattended downloads into the signed folder and emits browser-level download events", async () => {
    const root = mkdtempSync(join(tmpdir(), "deus-dl-root-"));
    const downloadDir = join(root, ".context", "downloads");
    try {
      const { guest, session, invoke, open, connect, log } = await setup();
      const socket = await connect(downloadDir);
      const events: Array<{
        method?: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      }> = [];
      socket.on("message", (data) => events.push(JSON.parse(String(data))));
      const page = guest(10);
      const tab = await open(10);

      const startDownload = (filename: string, url = "https://example.com/export") => {
        const preventDefault = vi.fn();
        const setSavePath = vi.fn();
        const item = Object.assign(new EventEmitter(), {
          getFilename: () => filename,
          getURL: () => url,
          getTotalBytes: () => 20,
          getReceivedBytes: () => 20,
          setSavePath,
        });
        session.emit("will-download", { preventDefault }, item, page);
        return { preventDefault, setSavePath, item };
      };

      // Folder is created on first use, path traversal is stripped, and events are browser-level.
      expect(existsSync(downloadDir)).toBe(false);
      const first = startDownload("../report.csv");
      expect(first.preventDefault).not.toHaveBeenCalled();
      const firstPath = join(downloadDir, "report.csv");
      expect(first.setSavePath).toHaveBeenCalledExactlyOnceWith(firstPath);
      expect(existsSync(downloadDir)).toBe(true);
      first.item.emit("done", {}, "completed");

      // Second download with same name gets " (1)".
      writeFileSync(firstPath, "csv");
      const second = startDownload("report.csv");
      const secondPath = join(downloadDir, "report (1).csv");
      expect(second.setSavePath).toHaveBeenCalledExactlyOnceWith(secondPath);
      second.item.emit("done", {}, "cancelled");

      await vi.waitFor(() =>
        expect(events.filter((e) => e.method?.startsWith("Browser.download"))).toHaveLength(4)
      );
      const dlEvents = events.filter((e) => e.method?.startsWith("Browser.download"));
      expect(dlEvents.every((e) => e.sessionId === undefined)).toBe(true);
      expect(dlEvents[0]).toMatchObject({
        method: "Browser.downloadWillBegin",
        params: { frameId: tab.id, suggestedFilename: "report.csv" },
      });
      expect(dlEvents[1]).toMatchObject({
        method: "Browser.downloadProgress",
        params: { state: "completed", filePath: firstPath },
      });
      expect(dlEvents[3]).toMatchObject({
        method: "Browser.downloadProgress",
        params: { state: "canceled" },
      });
      expect(dlEvents[3].params).not.toHaveProperty("filePath");

      // Deleted workspace is never recreated; download is cancelled and logged.
      rmSync(root, { recursive: true, force: true });
      const missingWs = startDownload("gone.csv");
      expect(missingWs.preventDefault).toHaveBeenCalledOnce();
      expect(missingWs.setSavePath).not.toHaveBeenCalled();
      expect(existsSync(root)).toBe(false);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("download folder"));

      // When the person is in the tab, downloads are left to Electron with no CLI events.
      await invoke("agent_browser_set_person_in", { tabId: tab.id, in: true });
      const personDl = startDownload("mine.pdf");
      expect(personDl.preventDefault).not.toHaveBeenCalled();
      expect(personDl.setSavePath).not.toHaveBeenCalled();
      await new Promise((r) => setTimeout(r, 20));
      expect(events.filter((e) => e.method?.startsWith("Browser.download"))).toHaveLength(4);

      // With no CLI connected, an unattended download is cancelled even if a folder is known.
      await invoke("agent_browser_set_person_in", { tabId: tab.id, in: false });
      const closed = once(socket, "close");
      socket.close();
      await closed;
      const noClient = startDownload("orphan.csv");
      expect(noClient.preventDefault).toHaveBeenCalledOnce();
      expect(noClient.setSavePath).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips sending window events once the host is destroyed", async () => {
    const { host, guest, open, tabs, connect } = await setup();
    const page = guest(10);
    const tab = await open(10);
    const socket = await connect();
    host.send.mockClear();
    host.isDestroyed.mockReturnValue(true);

    tabs.used(tab.id);
    tabs.pointer(tab.id, 10, 20, true);
    page.emit("before-mouse-event", {}, { type: "mouseDown", x: 12, y: 24 });
    const closing = tabs.close(tab.id);
    page.emit("destroyed");
    await closing;
    await expect(tabs.open()).rejects.toThrow("The browser link closed.");
    const closed = once(socket, "close");
    socket.close();
    await closed;
    expect(host.send).not.toHaveBeenCalled();
  });

  it("keeps a published tab alive via link-closed instead of close-tab when the creating CLI disconnects mid-navigation", async () => {
    const { host, guest, ready, connect } = await setup();
    const first = await connect();
    const second = await connect();
    const callA = commands(first);
    const callB = commands(second);
    const requested = Promise.withResolvers<string>();
    host.send.mockImplementation((channel, payload) => {
      if (channel === "agent-browser:open-tab") requested.resolve(payload.requestId);
    });
    const nav = Promise.withResolvers<object>();
    const navStarted = Promise.withResolvers<void>();
    const page = guest(10);
    page.debugger.sendCommand.mockImplementation(async (method: string) => {
      if (method === "Page.navigate") {
        navStarted.resolve();
        return nav.promise;
      }
      return {};
    });
    const opening = callA("Target.createTarget", { url: "https://example.com/" });
    const requestId = await requested.promise;
    expect(ready(10, requestId)).toEqual({ ok: true });
    await navStarted.promise;
    expect((await callB("Target.attachToTarget", { targetId: "tab-10" })).result).toEqual({
      sessionId: "tab-10",
    });
    host.send.mockClear();
    const closed = once(first, "close");
    first.close();
    await closed;
    await expect(opening).rejects.toThrow(/Socket closed/);
    nav.resolve({});
    await new Promise((resolve) => setImmediate(resolve));
    expect(host.send).not.toHaveBeenCalledWith("agent-browser:close-tab", expect.anything());
    expect((await callB("Page.getFrameTree", {}, "tab-10")).result).toEqual({});
  });

  it("guest preload forwards only trusted non-repeat shortcuts to the host", async () => {
    const listeners = new Map<string, (event: unknown) => void>();
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    });
    vi.resetModules();
    await import("../../../apps/desktop/preload/browser-preload");
    const onKeydown = listeners.get("keydown")!;
    const dispatch = (init: Record<string, unknown>) => {
      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      onKeydown({ isTrusted: true, repeat: false, ...init, preventDefault, stopPropagation });
      return { preventDefault, stopPropagation };
    };

    // Synthetic (untrusted) and repeated keydowns are ignored.
    const synthetic = dispatch({ isTrusted: false, key: "r", metaKey: true });
    const repeated = dispatch({ repeat: true, key: "r", metaKey: true });
    expect(mocks.sendToHost).not.toHaveBeenCalled();
    expect(synthetic.preventDefault).not.toHaveBeenCalled();
    expect(repeated.preventDefault).not.toHaveBeenCalled();

    // Trusted shortcuts forward and stop propagation.
    const reload = dispatch({ key: "r", metaKey: true });
    const urlBar = dispatch({ key: "l", ctrlKey: true });
    const inspect = dispatch({ key: "D", metaKey: true, shiftKey: true });
    dispatch({ key: "a", metaKey: true });
    expect(reload.preventDefault).toHaveBeenCalledOnce();
    expect(reload.stopPropagation).toHaveBeenCalledOnce();
    expect(urlBar.preventDefault).toHaveBeenCalledOnce();
    expect(inspect.preventDefault).toHaveBeenCalledOnce();
    expect(mocks.sendToHost.mock.calls).toEqual([
      ["shortcut", "reload"],
      ["shortcut", "focus-url-bar"],
      ["shortcut", "toggle-inspect-mode"],
    ]);
  });
});
