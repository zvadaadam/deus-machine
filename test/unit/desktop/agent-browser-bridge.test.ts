import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { chromium } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  ANSWERED,
  FORWARDED,
  REFUSED,
  serveAgentBrowser,
  startAgentBrowserBridge,
  type AgentPage,
  AgentTab,
  type ChatTabs,
  type TabListener,
} from "../../../apps/desktop/main/agent-browser-bridge";
import { browserGuestShortcut } from "../../../shared/browser";
import { agentBrowserPath, chatOfBrowserPath } from "../../../shared/lib/agent-browser-link";
import { AGENT_BROWSER_PLATFORM_PACKAGES } from "../../../shared/lib/agent-browser-platform";

interface Message {
  id?: number;
  method?: string;
  result?: Record<string, unknown>;
  error?: { message: string };
}

function fakePage(url = "about:blank") {
  let attached = false;
  const link = Object.assign(new EventEmitter(), {
    isAttached: vi.fn(() => attached),
    attach: vi.fn(() => {
      attached = true;
    }),
    detach: vi.fn(() => {
      attached = false;
      link.emit("detach", {}, "target_closed");
    }),
    sendCommand: vi.fn(
      async (
        _method: string,
        _params: Record<string, unknown>,
        _frame?: string
      ): Promise<unknown> => ({ done: true })
    ),
  });
  const page = {
    debugger: link,
    getTitle: () => "Page",
    getURL: () => url,
    insertText: vi.fn(async () => {}),
    isDestroyed: () => false,
    mainFrame: { processId: 1, framesInSubtree: [{ processId: 1 }] },
    printToPDF: vi.fn(async () => Buffer.from("%PDF-1.4\n")),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    stop: vi.fn(),
    selectAll: vi.fn(),
    setAudioMuted: vi.fn(),
    sendInputEvent: vi.fn(),
  };
  return { page: page as unknown as AgentPage, link, raw: page };
}

function setup(count = 1, url = "about:blank") {
  const pages = Array.from({ length: count }, () => fakePage(url));
  const open = pages.map(({ page }, index) => new AgentTab(`t${index + 1}`, page));
  const listeners = new Set<TabListener>();
  const drop = (id: string) => {
    open.splice(
      open.findIndex((tab) => tab.id === id),
      1
    );
    listeners.forEach((listener) => listener.gone(id));
  };
  const tabs: ChatTabs = {
    list: () => open,
    open: vi.fn(async () => {
      const made = fakePage();
      pages.push(made);
      const tab = new AgentTab(`t${pages.length}`, made.page);
      open.push(tab);
      listeners.forEach((listener) => listener.opened(tab, false));
      return tab;
    }),
    close: vi.fn(async (id: string) => drop(id)),
    used: vi.fn(),
    pointer: vi.fn(),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const socket = new EventEmitter() as EventEmitter & { send(raw: string): void };
  const sent: Message[] = [];
  socket.send = (raw) => {
    const message = JSON.parse(raw) as Message;
    sent.push(message);
    if (message.id !== undefined) socket.emit(`reply:${message.id}`, message);
  };
  const log = vi.fn();
  serveAgentBrowser(socket as never, tabs, log);
  let id = 0;
  const call = (method: string, params: object = {}, sessionId?: string) => {
    const mine = ++id;
    const reply = new Promise<Message>((resolve) => socket.once(`reply:${mine}`, resolve));
    socket.emit("message", JSON.stringify({ id: mine, method, params, sessionId }));
    return reply;
  };
  return { call, drop, listeners, log, pages, sent, socket, tabs };
}

describe("a chat's agent-browser link", () => {
  it("accounts for each method of the pinned native CLI exactly once", () => {
    const require = createRequire(import.meta.url);
    const platform =
      `${process.platform}-${process.arch}` as keyof typeof AGENT_BROWSER_PLATFORM_PACKAGES;
    const { pkg, entry } = AGENT_BROWSER_PLATFORM_PACKAGES[platform];
    const binary = readFileSync(require.resolve(`${pkg}/${entry}`), "latin1");
    // Rust joins adjacent strings. Search for actual CDP names anywhere in
    // those runs so e.g. CSS.escape in embedded JavaScript isn't a command.
    const strings = binary.match(/[A-Za-z0-9]+\.[a-z][A-Za-z0-9.]*/g)!.join(" ");
    const playwright = createRequire(require.resolve("playwright/package.json"));
    const types = join(
      dirname(playwright.resolve("playwright-core/package.json")),
      "types/protocol.d.ts"
    );
    const protocol = readFileSync(types, "utf8");
    // Only parameter declarations are commands. Prefer the longest match
    // because Network.setCookie is a prefix of Network.setCookies.
    const names = [...protocol.matchAll(/^\s*"([A-Z]\w+\.[a-z]\w+)": \w+\.\w+Parameters;/gm)].map(
      (match) => match[1]
    );
    names.push("WebMCP.enable", "WebMCP.invokeTool", "WebMCP.cancelInvocation");
    const pattern = names
      .sort((a, b) => b.length - a.length)
      .map((name) => name.replace(".", "\\."))
      .join("|");
    const methods = new Set(strings.match(new RegExp(pattern, "g")));
    // Locally owned even though this pin doesn't send them.
    const localOnly = ["Page.setInterceptFileChooserDialog", "Page.stopLoading"];
    const listed = [...FORWARDED, ...ANSWERED, ...REFUSED.keys()];
    expect(listed.sort()).toEqual(
      [...methods, ...localOnly.filter((name) => !methods.has(name))].sort()
    );
  });

  it("lists and drives the chat's own tabs, and no other", async () => {
    const { call, pages } = setup(2);
    const { result } = await call("Target.getTargets");
    expect(result?.targetInfos).toMatchObject([{ targetId: "t1" }, { targetId: "t2" }]);
    expect((await call("Target.attachToTarget", { targetId: "t2" })).result?.sessionId).toBe("t2");
    await call("Runtime.evaluate", { expression: "1" }, "t2");
    expect(pages[1].link.sendCommand).toHaveBeenCalledWith(
      "Runtime.evaluate",
      { expression: "1" },
      undefined
    );
    expect(pages[0].link.sendCommand).not.toHaveBeenCalled();
    expect((await call("Target.attachToTarget", { targetId: "window" })).error?.message).toMatch(
      /no such tab/
    );
  });

  it.each([
    ["Browser.grantPermissions", {}],
    ["Target.exposeDevToolsProtocol", {}],
    ["SystemInfo.getInfo", {}],
    ["IndexedDB.deleteDatabase", {}],
    ["Debugger.enable", {}],
    ["Security.setIgnoreCertificateErrors", { ignore: true }],
    ["Page.setDownloadBehavior", { behavior: "allow" }],
    ["Input.synthesizeTapGesture", {}],
    ["Input.synthesizeScrollGesture", {}],
    ["Input.synthesizePinchGesture", {}],
    ["Network.deleteDeviceBoundSession", {}],
    ["Page.navigateToHistoryEntry", {}],
    ["Page.resetNavigationHistory", {}],
    ["DOM.focus", {}],
    ["DOM.scrollIntoViewIfNeeded", {}],
    ["Network.getAllCookies", {}],
    ["Storage.getCookies", {}],
    ["Storage.setCookies", { cookies: [] }],
    ["Storage.clearCookies", {}],
    ["Network.clearBrowserCache", {}],
    ["Network.deleteCookies", { name: "session" }],
    [
      "Network.loadNetworkResource",
      { url: "https://example.com/", options: { includeCredentials: true } },
    ],
    ["Network.getCertificate", { origin: "https://example.com" }],
    ["Network.setCookieControls", {}],
    ["Network.enableDeviceBoundSessions", { enable: true }],
    ["Network.enableReportingApi", { enable: true }],
    ["Page.deleteCookie", { cookieName: "session", url: "https://example.com" }],
    ["Storage.clearDataForOrigin", { origin: "https://example.com", storageTypes: "all" }],
    ["Storage.clearDataForStorageKey", { storageKey: "https://example.com/", storageTypes: "all" }],
    ["Page.navigate", { url: "file:///etc/passwd" }],
    ["Page.navigate", { url: "javascript:alert(1)" }],
    ["Brand.newMethod", {}],
  ])("refuses %s %o and says which", async (method, params) => {
    const { call, log, pages } = setup();
    await call("Target.attachToTarget", { targetId: "t1" });
    pages[0].link.sendCommand.mockClear();
    expect((await call(method, params, "t1")).error).toBeTruthy();
    expect(pages[0].link.sendCommand).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining(method));
  });

  it("explains refusals and acknowledges bringToFront without touching the window", async () => {
    const { call, pages, tabs } = setup();
    await call("Target.attachToTarget", { targetId: "t1" });
    const send = pages[0].link.sendCommand.mockClear();
    for (const [method, reason] of [
      ["Tracing.start", "performance trace"],
      ["Tracing.end", "performance trace"],
      ["IO.read", "performance trace"],
      ["IO.close", "performance trace"],
      ["Page.startScreencast", "record a tab"],
    ])
      expect((await call(method, {}, "t1")).error?.message).toContain(reason);
    expect((await call("Page.bringToFront", {}, "t1")).result).toEqual({});
    expect(tabs.used).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("quotes and bounds a refused method once in the log", async () => {
    const { call, log } = setup();
    const method = 'Runtime.bad"\n' + "x".repeat(90);
    expect((await call(method)).error?.message).toBe(
      `${method} is not available in Deus's browser.`
    );
    expect(log).toHaveBeenCalledExactlyOnceWith(
      `[agent-browser] ${JSON.stringify(method.slice(0, 80))}: refused`
    );
  });

  it("captures the page surface and allows one pixel of rounding for a full page", async () => {
    const { call, pages } = setup();
    await call("Target.attachToTarget", { targetId: "t1" });
    const send = pages[0].link.sendCommand.mockClear();
    await call("Page.captureScreenshot", { fromSurface: false, format: "png" }, "t1");
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "Page.captureScreenshot",
      { fromSurface: true, format: "png" },
      undefined
    );
    const cssVisualViewport = { clientWidth: 1280, clientHeight: 800 };
    const fits = { width: 1281, height: 801, x: 0, y: 0 };
    const tall = { ...fits, height: 802 };
    const full = { captureBeyondViewport: true };
    for (const [params, cssContentSize] of [
      [{ ...full, clip: { ...fits, scale: 1 } }, tall],
      [full, fits],
    ] as const) {
      send.mockClear().mockResolvedValueOnce({ cssVisualViewport, cssContentSize });
      await call("Page.captureScreenshot", params, "t1");
      expect(send.mock.calls).toEqual([
        ["Page.getLayoutMetrics", {}, undefined],
        ["Page.captureScreenshot", { ...params, fromSurface: true }, undefined],
      ]);
    }
    for (const [params, cssContentSize] of [
      [{ ...full, clip: { ...fits, width: 1282, scale: 0.5 } }, fits],
      [{ ...full, clip: { ...tall, scale: 1 } }, fits],
      [full, tall],
    ] as const) {
      send.mockClear().mockResolvedValueOnce({ cssVisualViewport, cssContentSize });
      expect((await call("Page.captureScreenshot", params, "t1")).error?.message).toContain(
        "larger than one screen"
      );
      expect(send).toHaveBeenCalledExactlyOnceWith("Page.getLayoutMetrics", {}, undefined);
    }
  });

  it("uses the top address for cookie reads and clears, even in a frame", async () => {
    const url = "https://example.com/app";
    const { call, pages } = setup(1, url);
    await call("Target.attachToTarget", { targetId: "t1" });
    const send = pages[0].link.sendCommand.mockClear();
    const first = { name: "session", domain: "example.com", path: "/" };
    const second = {
      ...first,
      path: "/app",
      partitionKey: { topLevelSite: "https://example.com", hasCrossSiteAncestor: false },
    };
    const cookies = [
      { ...first, value: "one" },
      { ...second, value: "two" },
      { ...first, name: "opaque", partitionKeyOpaque: true },
    ];
    pages[0].link.emit("message", {}, "Target.attachedToTarget", {
      sessionId: "frame",
      targetInfo: { type: "iframe" },
    });
    send.mockResolvedValue({ cookies });
    for (const session of ["t1", "frame"]) {
      const reply = await call(
        "Network.getCookies",
        { urls: ["https://another.example/"] },
        session
      );
      expect(reply.result).toEqual({ cookies });
    }
    expect((await call("Network.clearBrowserCookies", {}, "t1")).result).toEqual({});
    expect(send.mock.calls).toEqual([
      ["Network.getCookies", { urls: [url] }, undefined],
      ["Network.getCookies", { urls: [url] }, "frame"],
      ["Network.getCookies", { urls: [url] }, undefined],
      ["Network.deleteCookies", first, undefined],
      ["Network.deleteCookies", second, undefined],
    ]);
  });

  it.each(["about:blank", "data:text/plain,empty", "file:///tmp/test"])(
    "clears nothing on %s",
    async (url) => {
      const { call, pages } = setup(1, url);
      await call("Target.attachToTarget", { targetId: "t1" });
      const send = pages[0].link.sendCommand.mockClear();
      expect((await call("Network.getCookies", {}, "t1")).result).toEqual({ cookies: [] });
      expect((await call("Network.clearBrowserCookies", {}, "t1")).result).toEqual({});
      expect(send).not.toHaveBeenCalled();
    }
  );

  it("checks a whole cookie import before writing, and binds cookies to the page", async () => {
    const url = "https://app.example.com/settings";
    const { call, pages } = setup(1, url);
    await call("Target.attachToTarget", { targetId: "t1" });
    const send = pages[0].link.sendCommand.mockClear();
    const cookie = { name: "session", value: "one" };
    for (const extra of [
      { url: "https://another.example/" },
      { url: "not a url" },
      { domain: ".example.com" },
      { partitionKey: { topLevelSite: "https://another.example" } },
    ]) {
      const other = { ...cookie, ...extra };
      expect((await call("Network.setCookie", other, "t1")).error).toBeTruthy();
      expect(
        (await call("Network.setCookies", { cookies: [cookie, other] }, "t1")).error?.message
      ).toBe("Deus can set cookies only for the current page's site.");
    }
    expect(send).not.toHaveBeenCalled();
    await call("Network.setCookies", { cookies: [cookie] }, "t1");
    await call("Network.setCookies", { cookies: [{ ...cookie, domain: "app.example.com" }] }, "t1");
    expect(send.mock.calls).toEqual([
      ["Network.setCookies", { cookies: [{ ...cookie, url }] }, undefined],
      [
        "Network.setCookies",
        { cookies: [{ ...cookie, domain: "app.example.com", url }] },
        undefined,
      ],
    ]);
  });

  it("keeps DOM storage commands on this origin", async () => {
    const { call, pages } = setup(1, "https://example.com/");
    await call("Target.attachToTarget", { targetId: "t1" });
    const send = pages[0].link.sendCommand.mockClear();
    expect(
      (await call("DOMStorage.setDOMStorageItem", { storageId: {} }, "t1")).error?.message
    ).toBe("Missing storage identifier.");
    for (const identifier of [
      { securityOrigin: "https://another.example" },
      { storageKey: "https://example.com/^0https://another.example" },
    ]) {
      expect(
        (await call("DOMStorage.setDOMStorageItem", { storageId: identifier }, "t1")).error?.message
      ).toBe("Deus can access stored data only for the current page's site.");
    }
    expect(send).not.toHaveBeenCalled();
    const storageId = { securityOrigin: "https://example.com", isLocalStorage: true };
    await call("DOMStorage.setDOMStorageItem", { storageId }, "t1");
    expect(send).toHaveBeenCalledWith("DOMStorage.setDOMStorageItem", { storageId }, undefined);
  });

  it("opens no tab for an address it would refuse", async () => {
    const { call, tabs } = setup();
    expect((await call("Target.createTarget", { url: "file:///etc/passwd" })).error).toBeTruthy();
    expect(tabs.open).not.toHaveBeenCalled();
  });

  it("allows only about:blank among about addresses on creation and navigation", async () => {
    const { call, tabs, pages } = setup();
    await call("Target.attachToTarget", { targetId: "t1" });
    for (const url of ["about:settings", "about:blank#marker", "about:blank?x"]) {
      expect((await call("Target.createTarget", { url })).error).toBeTruthy();
      expect((await call("Page.navigate", { url }, "t1")).error).toBeTruthy();
    }
    expect(tabs.open).not.toHaveBeenCalled();
    expect((await call("Target.createTarget", { url: "about:blank" })).result).toEqual({
      targetId: "t2",
    });
    await call("Page.navigate", { url: "about:blank" }, "t1");
    expect(pages[0].link.sendCommand).toHaveBeenLastCalledWith(
      "Page.navigate",
      { url: "about:blank" },
      undefined
    );
  });

  it("sends keys and text to the page itself, never through the protocol", async () => {
    const { call, pages } = setup();
    await call("Target.attachToTarget", { targetId: "t1" });
    pages[0].link.sendCommand.mockClear();
    const enter = { key: "Enter", text: "\r", modifiers: 8 };
    await call("Input.dispatchKeyEvent", { type: "keyDown", ...enter }, "t1");
    await call("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowLeft" }, "t1");
    await call("Input.insertText", { text: "bob" }, "t1");
    expect(pages[0].raw.sendInputEvent.mock.calls.map(([event]) => event)).toEqual([
      { type: "keyDown", keyCode: "Enter", modifiers: ["shift"] },
      { type: "char", keyCode: "\r", modifiers: ["shift"] },
      { type: "keyUp", keyCode: "Left", modifiers: [] },
    ]);
    expect(pages[0].raw.insertText).toHaveBeenCalledWith("bob");
    expect(pages[0].link.sendCommand).not.toHaveBeenCalled();
  });

  it("refuses Deus window shortcuts on page and frame sessions even while the person is in the tab", async () => {
    expect(browserGuestShortcut({ key: "r", metaKey: true })).toBe("reload");
    expect(browserGuestShortcut({ key: "R", ctrlKey: true })).toBe("reload");
    expect(browserGuestShortcut({ key: "l", metaKey: true })).toBe("focus-url-bar");
    expect(browserGuestShortcut({ key: "d", metaKey: true, shiftKey: true })).toBe(
      "toggle-inspect-mode"
    );
    expect(browserGuestShortcut({ key: "d", metaKey: true })).toBeNull();
    expect(browserGuestShortcut({ key: "r" })).toBeNull();
    expect(browserGuestShortcut({ key: "a", metaKey: true })).toBeNull();

    const { call, pages, tabs } = setup();
    const { link, raw } = pages[0];
    await call("Target.attachToTarget", { targetId: "t1" });
    link.emit("message", {}, "Target.attachedToTarget", {
      sessionId: "s1",
      targetInfo: { type: "iframe", targetId: "f1" },
    });
    const refusal =
      "That shortcut is Deus's own in a Browser tab, so nothing was sent. To reload, use `agent-browser reload`.";
    for (const personIn of [false, true]) {
      await tabs.list()[0].setPresence("personIn", personIn);
      link.sendCommand.mockClear();
      raw.sendInputEvent.mockClear();
      for (const session of ["t1", "s1"]) {
        for (const params of [
          { type: "keyDown", key: "r", modifiers: 4 },
          { type: "keyDown", key: "L", modifiers: 2 },
          { type: "keyDown", key: "d", modifiers: 12 },
        ]) {
          expect((await call("Input.dispatchKeyEvent", params, session)).error?.message).toBe(
            refusal
          );
        }
      }
      expect(raw.sendInputEvent).not.toHaveBeenCalled();
      expect(link.sendCommand).not.toHaveBeenCalled();
      // Non-reserved chords still work.
      expect(
        (await call("Input.dispatchKeyEvent", { type: "keyDown", key: "a", modifiers: 4 }, "t1"))
          .result
      ).toEqual({});
      expect(
        (await call("Input.dispatchKeyEvent", { type: "keyDown", key: "d", modifiers: 4 }, "s1"))
          .result
      ).toEqual({ done: true });
    }
  });

  it("reaches a frame of another site through its page", async () => {
    const { call, pages } = setup();
    await call("Target.attachToTarget", { targetId: "t1" });
    pages[0].link.emit(
      "message",
      {},
      "Target.attachedToTarget",
      { sessionId: "frame", targetInfo: { type: "iframe" } },
      ""
    );
    await call("DOM.enable", {}, "frame");
    expect(pages[0].link.sendCommand).toHaveBeenCalledWith("DOM.enable", {}, "frame");
  });

  it("restricts automatic attachment to iframes, even when the caller asks for workers", async () => {
    const { call, pages, sent } = setup();
    await call("Target.attachToTarget", { targetId: "t1" });
    const { link } = pages[0];
    const request = {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: false,
      filter: [{ type: "service_worker" }],
    };
    const filtered = {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
      filter: [{ type: "iframe" }, { exclude: true }],
    };
    await call("Target.setAutoAttach", request, "t1");
    expect(link.sendCommand).toHaveBeenLastCalledWith("Target.setAutoAttach", filtered, undefined);
    const prior = sent.length;
    link.emit("message", {}, "Target.attachedToTarget", {
      sessionId: "sw",
      targetInfo: { type: "service_worker" },
    });
    link.emit("message", {}, "Runtime.consoleAPICalled", {}, "sw");
    link.emit("message", {}, "Target.detachedFromTarget", { sessionId: "sw" });
    expect(sent).toHaveLength(prior);
    expect((await call("Runtime.enable", {}, "sw")).error).toBeTruthy();
    link.emit("message", {}, "Target.attachedToTarget", {
      sessionId: "frame",
      targetInfo: { type: "iframe" },
    });
    await call("Target.setAutoAttach", request, "frame");
    expect(link.sendCommand).toHaveBeenLastCalledWith("Target.setAutoAttach", filtered, "frame");
  });

  it("keeps the picker intercepted until the person arrives and relays the chooser event", async () => {
    const { call, pages, tabs, sent } = setup();
    const { link } = pages[0];
    const method = "Page.setInterceptFileChooserDialog";
    await call("Target.attachToTarget", { targetId: "t1" });
    expect(link.sendCommand.mock.calls).toEqual([[method, { enabled: true }]]);
    expect((await call(method, { enabled: false }, "t1")).result).toEqual({});
    const params = { mode: "selectSingle", backendNodeId: 7 };
    link.emit("message", {}, "Page.fileChooserOpened", params);
    expect(sent.at(-1)).toEqual({ method: "Page.fileChooserOpened", sessionId: "t1", params });
    const tab = tabs.list()[0];
    await tab.setPresence("personIn", true);
    await tab.setPresence("held", true);
    await tab.setPresence("personIn", false);
    expect((await call(method, { enabled: true }, "t1")).result).toEqual({});
    await tab.setPresence("held", false);
    expect(link.sendCommand.mock.calls).toEqual([
      [method, { enabled: true }],
      [method, { enabled: false }],
      [method, { enabled: true }],
    ]);
  });

  it("does not navigate until file chooser interception is in effect", async () => {
    const { call, pages } = setup();
    const { link } = pages[0];
    link.sendCommand.mockRejectedValueOnce(new Error("Cannot intercept the chooser."));
    const reply = await call("Target.attachToTarget", { targetId: "t1" });
    expect(reply.error?.message).toContain("Cannot intercept");
    expect((await call("Page.navigate", { url: "https://example.com/" }, "t1")).error).toBeTruthy();
    expect(link.sendCommand).toHaveBeenCalledOnce();
    expect((await call("Target.attachToTarget", { targetId: "t1" })).result).toEqual({
      sessionId: "t1",
    });
    expect(link.sendCommand).toHaveBeenCalledTimes(2);
  });

  it("forwards Page.handleJavaScriptDialog while unattended and refuses it when the person is in the tab", async () => {
    const { call, pages, tabs } = setup();
    const [tab] = tabs.list();
    await call("Target.attachToTarget", { targetId: "t1" });
    pages[0].link.sendCommand.mockClear();
    const reply = await call(
      "Page.handleJavaScriptDialog",
      { accept: true, promptText: "Ada" },
      "t1"
    );
    expect(reply.result).toEqual({ done: true });
    expect(pages[0].link.sendCommand).toHaveBeenCalledExactlyOnceWith(
      "Page.handleJavaScriptDialog",
      { accept: true, promptText: "Ada" },
      undefined
    );
    pages[0].link.sendCommand.mockClear();
    await tab.setPresence("personIn", true);
    expect((await call("Page.handleJavaScriptDialog", { accept: true }, "t1")).error?.message).toBe(
      "The person is in this tab, so the dialog is theirs to answer."
    );
    await tab.setPresence("personIn", false);
    await tab.setPresence("held", true);
    expect(
      (await call("Page.handleJavaScriptDialog", { accept: false }, "t1")).error?.message
    ).toBe("The person is in this tab, so the dialog is theirs to answer.");
    expect(pages[0].link.sendCommand).not.toHaveBeenCalledWith(
      "Page.handleJavaScriptDialog",
      expect.anything(),
      expect.anything()
    );
  });

  it("answers Page.printToPDF, refuses cross-process frames, and keeps raw Page.download* from the CLI", async () => {
    const { call, listeners, pages, sent, tabs } = setup();
    await call("Target.attachToTarget", { targetId: "t1" });
    const [tab] = tabs.list();
    await tab.setPresence("held", true);
    pages[0].link.sendCommand.mockClear();
    const reply = await call(
      "Page.printToPDF",
      { landscape: true, preferCSSPageSize: false, printBackground: true },
      "t1"
    );
    expect(reply.result).toEqual({ data: Buffer.from("%PDF-1.4\n").toString("base64") });
    expect(pages[0].raw.printToPDF).toHaveBeenCalledExactlyOnceWith({
      landscape: true,
      preferCSSPageSize: false,
      printBackground: true,
    });
    expect(pages[0].link.sendCommand).not.toHaveBeenCalled();

    pages[0].raw.mainFrame.framesInSubtree = [{ processId: 1 }, { processId: 2 }];
    expect((await call("Page.printToPDF", {}, "t1")).error?.message).toBe(
      "Deus's browser cannot save this page as a PDF yet: it embeds a frame from another site."
    );
    expect(pages[0].raw.printToPDF).toHaveBeenCalledOnce();

    const prior = sent.length;
    pages[0].link.emit("message", {}, "Page.downloadWillBegin", { guid: "raw" });
    pages[0].link.emit("message", {}, "Page.downloadProgress", { guid: "raw", state: "completed" });
    expect(sent).toHaveLength(prior);
    const params = { guid: "g1", state: "completed", filePath: "/tmp/a.csv" };
    listeners.forEach((listener) => listener.download("Browser.downloadProgress", params));
    expect(sent.at(-1)).toEqual({ method: "Browser.downloadProgress", params });
  });

  it("respects a held tab, including its frames, and still answers reads", async () => {
    const { call, pages, tabs } = setup(2);
    const [first] = tabs.list();
    await call("Target.attachToTarget", { targetId: "t1" });
    await call("Target.attachToTarget", { targetId: "t2" });
    pages[0].link.emit("message", {}, "Target.attachedToTarget", {
      sessionId: "frame",
      targetInfo: { type: "iframe" },
    });
    await first.setPresence("held", true);
    pages[0].link.sendCommand.mockClear();
    for (const [method, params, session] of [
      ["Input.dispatchMouseEvent", {}, "frame"],
      ["Input.dispatchTouchEvent", { type: "touchStart" }, "t1"],
      ["Input.dispatchKeyEvent", { type: "keyDown", key: "a" }, "t1"],
      ["Input.insertText", { text: "bob" }, "t1"],
      ["Page.navigate", { url: "https://example.com" }, "t1"],
      ["Page.reload", {}, "t1"],
      ["Page.stopLoading", {}, "t1"],
      ["Target.closeTarget", { targetId: "t1" }, undefined],
    ] as const) {
      expect((await call(method, params, session)).error?.message).toBe(
        "The person's inspector is on in this tab, so nothing was sent. Wait for them to turn it off, then take a fresh snapshot."
      );
    }
    expect(tabs.close).not.toHaveBeenCalled();
    expect(pages[0].link.sendCommand).not.toHaveBeenCalled();
    expect(pages[0].raw.insertText).not.toHaveBeenCalled();
    expect(pages[0].raw.sendInputEvent).not.toHaveBeenCalled();
    expect((await call("Page.captureScreenshot", {}, "t1")).result).toEqual({ done: true });
    expect((await call("Runtime.evaluate", { expression: "1" }, "t1")).result).toEqual({
      done: true,
    });
    expect(pages[0].raw.reload).not.toHaveBeenCalled();
    expect(pages[0].raw.stop).not.toHaveBeenCalled();
    expect((await call("Page.reload", {}, "t2")).result).toEqual({});
    expect(pages[1].raw.reload).toHaveBeenCalledOnce();
    await first.setPresence("held", false);
    expect((await call("Page.reload", {}, "t1")).result).toEqual({});
    expect((await call("Target.closeTarget", { targetId: "t1" })).result?.success).toBe(true);
  });

  it("refuses one action per interruption across the page and its frames, without blocking reads or mouse release", async () => {
    const { call, pages, tabs } = setup(2);
    const [tab] = tabs.list();
    for (const targetId of ["t1", "t2"]) await call("Target.attachToTarget", { targetId });
    pages[0].link.emit("message", {}, "Target.attachedToTarget", {
      sessionId: "frame",
      targetInfo: { type: "iframe" },
    });
    const once =
      "The person just used this tab, so nothing was sent. Take a fresh snapshot, then try again.";
    await tab.setPresence("personIn", true);
    tab.personActed = true;
    expect((await call("Page.reload", {}, "t2")).result).toEqual({});
    expect((await call("Page.getFrameTree", {}, "t1")).result).toBeDefined();
    const mouse = (type: string) => call("Input.dispatchMouseEvent", { type, x: 1, y: 2 }, "frame");
    expect((await mouse("mouseReleased")).result).toBeDefined();
    expect((await mouse("mousePressed")).error?.message).toBe(once);
    expect((await mouse("mousePressed")).result).toBeDefined();
    expect((await call("Page.reload", {}, "t1")).result).toEqual({});
    tab.personActed = true;
    await tab.setPresence("personIn", false);
    await tab.setPresence("held", false);
    const navigate = () => call("Page.navigate", { url: "https://example.com" }, "t1");
    expect((await navigate()).error?.message).toBe(once);
    expect((await navigate()).result).toBeDefined();
    tab.personActed = true;
    await tab.setPresence("held", true);
    await tab.setPresence("held", false);
    expect((await navigate()).result).toBeDefined();
  });

  it("reloads and stops the guest without sending a debugger command to its host", async () => {
    const { call, pages } = setup();
    await call("Target.attachToTarget", { targetId: "t1" });
    const { raw, link } = pages[0];
    link.sendCommand.mockClear();
    await call("Page.reload", {}, "t1");
    await call("Page.reload", { ignoreCache: true }, "t1");
    await call("Page.stopLoading", {}, "t1");
    expect(raw.reload).toHaveBeenCalledOnce();
    expect(raw.reloadIgnoringCache).toHaveBeenCalledOnce();
    expect(raw.stop).toHaveBeenCalledOnce();
    expect(link.sendCommand).not.toHaveBeenCalled();
  });

  it("reports moves and presses on the page only, and lets a release finish during a hold", async () => {
    const { call, pages, tabs } = setup();
    await call("Target.attachToTarget", { targetId: "t1" });
    const { link } = pages[0];
    link.emit("message", {}, "Target.attachedToTarget", {
      sessionId: "frame",
      targetInfo: { type: "iframe" },
    });
    const move = (type: string, session = "t1") =>
      call("Input.dispatchMouseEvent", { type, x: 1.75, y: 330 }, session);
    await move("mouseMoved", "frame");
    await move("mouseWheel");
    await move("mouseMoved");
    await move("mousePressed");
    await tabs.list()[0].setPresence("held", true);
    link.sendCommand.mockClear();
    expect((await move("mousePressed")).error).toBeTruthy();
    expect((await move("mouseMoved")).error).toBeTruthy();
    for (const id of ["t1", "frame"])
      expect((await move("mouseReleased", id)).result).toEqual({ done: true });
    expect(link.sendCommand).toHaveBeenCalledTimes(2);
    expect(vi.mocked(tabs.pointer).mock.calls).toEqual([
      ["t1", 1.75, 330, false],
      ["t1", 1.75, 330, true],
    ]);
  });

  it("prepares before checking frame focus and honours a hold during the focus check", async () => {
    const { call, pages, tabs } = setup();
    const { link, raw } = pages[0];
    raw.mainFrame.framesInSubtree = [{ processId: 1 }, { processId: 2 }];
    await call("Target.attachToTarget", { targetId: "t1" });
    link.emit("message", {}, "Target.attachedToTarget", {
      sessionId: "frame",
      targetInfo: { type: "iframe" },
    });
    const intercept = Promise.withResolvers<unknown>();
    const focus = Promise.withResolvers<unknown>();
    const evaluated = Promise.withResolvers<void>();
    const order: string[] = [];
    let interceptDeferred = true;
    link.sendCommand.mockImplementation(async (method) => {
      order.push(method);
      if (method === "Page.setInterceptFileChooserDialog" && interceptDeferred) {
        interceptDeferred = false;
        return intercept.promise;
      }
      if (method === "Runtime.evaluate") {
        evaluated.resolve();
        return focus.promise;
      }
      return { done: true };
    });
    // Start a presence sync that clears interception and defers prepare().
    const syncing = tabs.list()[0].setPresence("personIn", true);
    const reply = call("Input.insertText", { text: "bob" }, "t1");
    await new Promise((resolve) => setImmediate(resolve));
    // focusedFrame must not evaluate until prepare() finishes.
    expect(order).toEqual(["Page.setInterceptFileChooserDialog"]);
    intercept.resolve({});
    await syncing;
    await evaluated.promise;
    expect(order).toEqual(["Page.setInterceptFileChooserDialog", "Runtime.evaluate"]);
    await tabs.list()[0].setPresence("held", true);
    focus.resolve({ result: { value: false } });
    expect((await reply).error?.message).toContain("The person's inspector is on");
    expect(raw.insertText).not.toHaveBeenCalled();
  });

  it("reports a debugger detach once, drops frame sessions and can attach again", async () => {
    const { call, pages, sent, drop } = setup();
    const { link } = pages[0];
    await call("Target.attachToTarget", { targetId: "t1" });
    link.emit("message", {}, "Target.attachedToTarget", {
      sessionId: "frame",
      targetInfo: { type: "iframe" },
    });
    link.detach();
    expect(sent.at(-1)).toEqual({
      method: "Target.detachedFromTarget",
      params: { sessionId: "t1", targetId: "t1" },
    });
    expect(link.listenerCount("message")).toBe(0);
    expect(link.listenerCount("detach")).toBe(0);
    expect((await call("DOM.enable", {}, "frame")).error).toBeTruthy();
    expect((await call("DOM.enable", {}, "t1")).error).toBeTruthy();
    await call("Target.attachToTarget", { targetId: "t1" });
    expect(link.attach).toHaveBeenCalledTimes(2);
    expect(link.sendCommand.mock.calls).toEqual([
      ["Page.setInterceptFileChooserDialog", { enabled: true }],
      ["Page.setInterceptFileChooserDialog", { enabled: true }],
    ]);
    expect((await call("DOM.enable", {}, "t1")).result).toEqual({ done: true });
    link.detach();
    drop("t1");
    expect(sent.filter((event) => event.method === "Target.detachedFromTarget")).toHaveLength(2);
    expect(sent.at(-1)?.method).toBe("Target.targetDestroyed");
  });

  it("reports selection and page use without treating discovery as a tab switch", async () => {
    const { call, sent, tabs } = setup();
    await call("Target.setDiscoverTargets", { discover: true });
    await call("Target.attachToTarget", { targetId: "t1" });
    await call("Page.enable", {}, "t1");
    expect(tabs.used).not.toHaveBeenCalled();
    await call("Target.createTarget", { url: "about:blank" });
    await call("Target.activateTarget", { targetId: "t1" });
    await call("Runtime.evaluate", { expression: "1" }, "t1");
    expect(vi.mocked(tabs.used).mock.calls).toEqual([["t2"], ["t1"], ["t1"]]);
    expect(sent.filter((event) => event.method === "Target.targetCreated")).toHaveLength(2);
  });

  it("releases the debugger on an explicit page detach while other tabs stay attached", async () => {
    const { call, pages } = setup(2);
    await call("Target.attachToTarget", { targetId: "t1" });
    await call("Target.attachToTarget", { targetId: "t2" });
    // The pinned CLI names the session. The older form by target would detach nothing of a frame's.
    expect((await call("Target.detachFromTarget", { targetId: "t1" })).error?.message).toBe(
      "Name the session to detach by its sessionId."
    );
    expect(pages[0].link.detach).not.toHaveBeenCalled();
    expect((await call("Target.detachFromTarget", { sessionId: "t1" })).result).toEqual({});
    expect(pages[0].link.detach).toHaveBeenCalledOnce();
    expect(pages[1].link.detach).not.toHaveBeenCalled();
    expect((await call("DOM.enable", {}, "t1")).error).toBeTruthy();
    expect((await call("DOM.enable", {}, "t2")).result).toEqual({ done: true });
  });

  it("detaches a frame session and its descendants, tells Chromium, and stops forwarding their events", async () => {
    const { call, pages, sent } = setup();
    const { link } = pages[0];
    await call("Target.attachToTarget", { targetId: "t1" });
    link.emit(
      "message",
      {},
      "Target.attachedToTarget",
      { sessionId: "s1", targetInfo: { type: "iframe", targetId: "f1" } },
      ""
    );
    link.emit(
      "message",
      {},
      "Target.attachedToTarget",
      { sessionId: "s2", targetInfo: { type: "iframe", targetId: "f2" } },
      "s1"
    );
    link.emit(
      "message",
      {},
      "Target.attachedToTarget",
      { sessionId: "s3", targetInfo: { type: "iframe", targetId: "f3" } },
      ""
    );
    link.sendCommand.mockClear();

    // Detaching a nested frame goes to the session it was attached through.
    expect((await call("Target.detachFromTarget", { sessionId: "s2" })).result).toEqual({});
    expect(link.sendCommand).toHaveBeenCalledExactlyOnceWith(
      "Target.detachFromTarget",
      { sessionId: "s2" },
      "s1"
    );
    expect((await call("Runtime.evaluate", {}, "s2")).error?.message).toBe("That tab is closed.");
    const beforeDrop = sent.length;
    link.emit("message", {}, "Runtime.consoleAPICalled", {}, "s2");
    expect(sent).toHaveLength(beforeDrop);
    expect((await call("Runtime.evaluate", {}, "s1")).result).toEqual({ done: true });

    // Re-attach nested child and detach parent s1 -> both s1 and s2 drop while t1 and s3 stay.
    link.emit(
      "message",
      {},
      "Target.attachedToTarget",
      { sessionId: "s2", targetInfo: { type: "iframe", targetId: "f2" } },
      "s1"
    );
    link.sendCommand.mockClear();
    expect((await call("Target.detachFromTarget", { sessionId: "s1" })).result).toEqual({});
    expect(link.sendCommand).toHaveBeenCalledExactlyOnceWith(
      "Target.detachFromTarget",
      { sessionId: "s1" },
      undefined
    );
    const afterDetach = sent.length;
    link.emit("message", {}, "Runtime.consoleAPICalled", {}, "s1");
    link.emit("message", {}, "Runtime.consoleAPICalled", {}, "s2");
    expect(sent).toHaveLength(afterDetach);
    expect((await call("Runtime.evaluate", {}, "s1")).error?.message).toBe("That tab is closed.");
    expect((await call("Runtime.evaluate", {}, "s2")).error?.message).toBe("That tab is closed.");
    expect((await call("Runtime.evaluate", {}, "s3")).result).toEqual({ done: true });
    expect((await call("Runtime.evaluate", {}, "t1")).result).toEqual({ done: true });
    expect(link.detach).not.toHaveBeenCalled();
  });

  it("rejects all concurrent attaches when the tab closes during preparation", async () => {
    const { call, drop, pages } = setup();
    const { link } = pages[0];
    const preparing = Promise.withResolvers<unknown>();
    link.sendCommand.mockReturnValueOnce(preparing.promise);
    const first = call("Target.attachToTarget", { targetId: "t1" });
    const second = call("Target.attachToTarget", { targetId: "t1" });
    drop("t1");
    preparing.resolve({});
    const [a, b] = await Promise.all([first, second]);
    expect(a.error?.message).toBe("That tab is closed.");
    expect(b.error?.message).toBe("That tab is closed.");
  });

  it("ignores teardown errors in setPresence when destroyed or detached", async () => {
    const { page, link, raw } = fakePage();
    const tab = new AgentTab("t1", page);
    let destroyed = false;
    raw.isDestroyed = () => destroyed;

    // Destroyed before setPresence -> resolves without touching the page.
    destroyed = true;
    await expect(tab.setPresence("personIn", true)).resolves.toBeUndefined();
    expect(raw.setAudioMuted).not.toHaveBeenCalled();

    // Debugger detaches mid-prepare -> resolves instead of rejecting.
    destroyed = false;
    link.attach("1.3");
    link.sendCommand.mockImplementationOnce(async () => {
      link.detach();
      throw new Error("Debugger is not attached");
    });
    await expect(tab.setPresence("held", true)).resolves.toBeUndefined();

    // Page destroyed mid-prepare -> resolves instead of rejecting.
    link.attach("1.3");
    link.sendCommand.mockImplementationOnce(async () => {
      destroyed = true;
      throw new Error("WebContents was destroyed");
    });
    await expect(tab.setPresence("held", false)).resolves.toBeUndefined();

    // Unexpected error while still alive and attached still rejects.
    destroyed = false;
    link.attach("1.3");
    link.sendCommand.mockRejectedValueOnce(new Error("Unexpected protocol failure"));
    await expect(tab.setPresence("held", true)).rejects.toThrow("Unexpected protocol failure");
  });

  it("follows focus through a same-site iframe and an open shadow root, and types the page's own way into another origin in the same process", async () => {
    const { call, pages } = setup();
    await call("Target.attachToTarget", { targetId: "t1" });
    pages[0].raw.mainFrame.framesInSubtree = [{ processId: 1 }, { processId: 2 }];
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const cdp = await page.context().newCDPSession(page);
      await page.setContent("<iframe></iframe>");
      const outer = page.frames()[1];
      await outer.setContent('<div id="container"></div>');
      await outer.evaluate(() => {
        document.querySelector("#container")!.attachShadow({ mode: "open" }).innerHTML =
          '<input><iframe src="data:text/html,%3Cinput%3E"></iframe>';
      });
      pages[0].link.sendCommand.mockImplementation(async (method, params) =>
        cdp.send(method as never, params as never)
      );
      // A data: frame has its own origin and no process of its own: Chromium's
      // protocol still sees its document, so the page's keys reach it.
      await outer.childFrames()[0].locator("input").focus();
      expect((await call("Input.insertText", { text: "4242" }, "t1")).result).toEqual({});
      expect(
        (await call("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" }, "t1")).result
      ).toEqual({});
      expect(
        pages[0].link.sendCommand.mock.calls.filter(([method]) => method === "DOM.describeNode")
      ).toHaveLength(2);
      expect(pages[0].raw.insertText).toHaveBeenCalledExactlyOnceWith("4242");
      expect(pages[0].raw.sendInputEvent).toHaveBeenCalledOnce();
      await outer.locator("input").focus();
      expect((await call("Input.insertText", { text: "ok" }, "t1")).result).toEqual({});
      expect(pages[0].raw.insertText).toHaveBeenLastCalledWith("ok");
      expect(
        pages[0].link.sendCommand.mock.calls.filter(([method]) => method === "DOM.describeNode")
      ).toHaveLength(2);
    } finally {
      await browser.close();
    }
  });

  it("forwards typing directly on a frame session, and from the page session into focused or nested foreign frames", async () => {
    const { call, pages, tabs } = setup();
    const { link, raw } = pages[0];
    raw.mainFrame.framesInSubtree = [{ processId: 1 }, { processId: 2 }, { processId: 3 }];
    await call("Target.attachToTarget", { targetId: "t1" });
    link.emit("message", {}, "Target.attachedToTarget", {
      sessionId: "s1",
      targetInfo: { type: "iframe", targetId: "f1" },
    });
    link.emit("message", {}, "Target.attachedToTarget", {
      sessionId: "s2",
      targetInfo: { type: "iframe", targetId: "f2" },
    });
    link.sendCommand.mockClear();

    // Direct typing on a frame session forwards straight to that session.
    expect((await call("Input.insertText", { text: "1234" }, "s1")).result).toEqual({ done: true });
    expect(
      (await call("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab" }, "s1")).result
    ).toEqual({ done: true });
    expect(link.sendCommand.mock.calls).toEqual([
      ["Input.insertText", { text: "1234" }, "s1"],
      ["Input.dispatchKeyEvent", { type: "keyDown", key: "Tab" }, "s1"],
    ]);
    expect(raw.insertText).not.toHaveBeenCalled();
    expect(raw.sendInputEvent).not.toHaveBeenCalled();

    // Page-session typing walks page -> f1 (s1) -> f2 (s2) -> null and forwards to s2.
    link.sendCommand.mockImplementation(async (method, params, frame) => {
      if (method === "Runtime.evaluate") {
        if (!frame) return { result: { objectId: "obj-f1" } };
        if (frame === "s1") return { result: { objectId: "obj-f2" } };
        return { result: { subtype: "null", value: null } };
      }
      if (method === "DOM.describeNode") {
        if (params.objectId === "obj-f1") return { node: { frameId: "f1" } };
        if (params.objectId === "obj-f2") return { node: { frameId: "f2" } };
      }
      return { done: true };
    });
    link.sendCommand.mockClear();
    expect((await call("Input.insertText", { text: "4242" }, "t1")).result).toEqual({ done: true });
    expect(link.sendCommand).toHaveBeenLastCalledWith("Input.insertText", { text: "4242" }, "s2");
    expect(
      (await call("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" }, "t1")).result
    ).toEqual({
      done: true,
    });
    expect(link.sendCommand).toHaveBeenLastCalledWith(
      "Input.dispatchKeyEvent",
      { type: "keyDown", key: "Enter" },
      "s2"
    );
    expect(raw.insertText).not.toHaveBeenCalled();
    expect(raw.sendInputEvent).not.toHaveBeenCalled();

    // Missing session for the focused frame keeps the exact refusal sentence.
    link.sendCommand.mockImplementation(async (method) => {
      if (method === "Runtime.evaluate") return { result: { objectId: "obj-unattached" } };
      if (method === "DOM.describeNode") return { node: { frameId: "f-missing" } };
      return { done: true };
    });
    expect((await call("Input.insertText", { text: "x" }, "t1")).error?.message).toBe(
      "Deus's browser cannot type into a frame from another site yet."
    );

    // Another origin inside frame f1's own process: f1's session takes the key.
    link.sendCommand.mockImplementation(async (method, params, frame) => {
      if (method === "Runtime.evaluate")
        return { result: { objectId: frame ? "obj-in" : "obj-f1" } };
      if (method === "DOM.describeNode")
        return params.objectId === "obj-f1"
          ? { node: { frameId: "f1" } }
          : { node: { frameId: "f-in", contentDocument: {} } };
      return { done: true };
    });
    expect((await call("Input.insertText", { text: "y" }, "t1")).result).toEqual({ done: true });
    expect(link.sendCommand).toHaveBeenLastCalledWith("Input.insertText", { text: "y" }, "s1");

    // A held tab still refuses typing on both frame and page sessions.
    await tabs.list()[0].setPresence("held", true);
    link.sendCommand.mockClear();
    expect((await call("Input.insertText", { text: "x" }, "s1")).error?.message).toContain(
      "The person's inspector is on"
    );
    expect(
      (await call("Input.dispatchKeyEvent", { type: "keyDown", key: "a" }, "t1")).error?.message
    ).toContain("The person's inspector is on");
    expect(link.sendCommand).not.toHaveBeenCalled();
  });

  it("says when a tab goes, and then answers for it at once", async () => {
    const { call, drop, sent } = setup();
    await call("Target.attachToTarget", { targetId: "t1" });
    drop("t1");
    expect(sent.map((message) => message.method)).toContain("Target.targetDestroyed");
    expect((await call("Runtime.evaluate", {}, "t1")).error?.message).toBe("That tab is closed.");
  });

  it("closes a tab that finished opening after the requesting CLI disconnected", async () => {
    const { call, socket, tabs, pages } = setup();
    const pending = Promise.withResolvers<AgentTab>();
    vi.mocked(tabs.open).mockReturnValueOnce(pending.promise);
    void call("Target.createTarget", { url: "https://example.com/" });
    expect(tabs.open).toHaveBeenCalledOnce();
    socket.emit("close");
    pending.resolve(tabs.list()[0]);
    await vi.waitFor(() => expect(tabs.close).toHaveBeenCalledExactlyOnceWith("t1"));
    expect(pages[0].link.sendCommand).not.toHaveBeenCalled();
  });

  it("does not close a published tab when its creating CLI disconnects during navigation", async () => {
    const { call: callA, socket: socketA, tabs, pages, log } = setup();
    const connectClient = () => {
      const sock = new EventEmitter() as EventEmitter & { send(raw: string): void };
      sock.send = (raw) => {
        const message = JSON.parse(raw) as Message;
        if (message.id !== undefined) sock.emit(`reply:${message.id}`, message);
      };
      serveAgentBrowser(sock as never, tabs, log);
      let nextId = 0;
      const sendCmd = (method: string, params: object = {}, sessionId?: string) => {
        const mine = ++nextId;
        const reply = new Promise<Message>((resolve) => sock.once(`reply:${mine}`, resolve));
        sock.emit("message", JSON.stringify({ id: mine, method, params, sessionId }));
        return reply;
      };
      return { sock, sendCmd };
    };
    const { sendCmd: callB } = connectClient();

    for (const outcome of ["resolve", "reject"] as const) {
      const nav = Promise.withResolvers<unknown>();
      const navStarted = Promise.withResolvers<void>();
      const baseOpen = tabs.open;
      vi.mocked(tabs.open).mockImplementationOnce(async () => {
        const tab = await baseOpen();
        const page = pages.at(-1)!;
        page.link.sendCommand.mockImplementation(async (method) => {
          if (method === "Page.navigate") {
            navStarted.resolve();
            return nav.promise;
          }
          return { done: true };
        });
        return tab;
      });
      const creator = outcome === "resolve" ? { sock: socketA, sendCmd: callA } : connectClient();
      void creator.sendCmd("Target.createTarget", { url: "https://example.com/" });
      await navStarted.promise;
      const targetId = tabs.list().at(-1)!.id;
      expect((await callB("Target.attachToTarget", { targetId })).result).toEqual({
        sessionId: targetId,
      });
      creator.sock.emit("close");
      if (outcome === "resolve") nav.resolve({});
      else nav.reject(new Error("aborted"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(tabs.close).not.toHaveBeenCalled();
      expect(pages.at(-1)!.link.detach).not.toHaveBeenCalled();
      expect((await callB("Runtime.evaluate", { expression: "1" }, targetId)).result).toEqual({
        done: true,
      });
    }
  });

  it("keeps the tab, detaches and drops a pending command's late answer when the CLI goes", async () => {
    const { call, listeners, pages, socket, tabs, sent } = setup();
    await call("Target.attachToTarget", { targetId: "t1" });
    expect((await call("Browser.close")).result).toEqual({});
    const pending = Promise.withResolvers<unknown>();
    const { link } = pages[0];
    link.sendCommand.mockReturnValueOnce(pending.promise);
    void call("Runtime.evaluate", { expression: "1" }, "t1");
    await vi.waitFor(() =>
      expect(link.sendCommand).toHaveBeenLastCalledWith(
        "Runtime.evaluate",
        { expression: "1" },
        undefined
      )
    );
    socket.emit("close");
    expect(link.detach).toHaveBeenCalledOnce();
    pending.resolve({ result: { value: 1 } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent).toHaveLength(2);
    expect(tabs.close).not.toHaveBeenCalled();
    expect(pages[0].link.listenerCount("message")).toBe(0);
    expect(pages[0].link.listenerCount("detach")).toBe(0);
    expect(listeners.size).toBe(0);
  });
});

describe("the link's address", () => {
  let stop: (() => void) | undefined;
  afterEach(() => stop?.());

  it("names one chat, and only with the token that signed it, including an optional download folder", () => {
    const path = agentBrowserPath("token", "w1", "c1");
    expect(chatOfBrowserPath("token", path)).toEqual({ workspaceId: "w1", sessionId: "c1" });
    expect(chatOfBrowserPath("other", path)).toBeNull();
    expect(chatOfBrowserPath("token", path.replace("c1", "c2"))).toBeNull();
    expect(chatOfBrowserPath("token", "/")).toBeNull();

    const dir = "/tmp/my workspace/.context/downloads";
    const withDir = agentBrowserPath("token", "w1", "c1", dir);
    expect(chatOfBrowserPath("token", withDir)).toEqual({
      workspaceId: "w1",
      sessionId: "c1",
      downloadDir: dir,
    });
    // Tampering, stripping, adding extra params, bad encoding, or non-absolute paths all fail.
    expect(chatOfBrowserPath("token", withDir.split("?")[0])).toBeNull();
    expect(chatOfBrowserPath("token", `${path}?downloads=${encodeURIComponent(dir)}`)).toBeNull();
    expect(chatOfBrowserPath("token", withDir.replace("downloads", "other"))).toBeNull();
    expect(chatOfBrowserPath("token", `${withDir}&extra=1`)).toBeNull();
    expect(chatOfBrowserPath("token", `${path}?downloads=%ZZ`)).toBeNull();
    expect(() => agentBrowserPath("token", "w1", "c1", "relative/dir")).toThrow(/absolute/);
    expect(() => agentBrowserPath("token", "w1", "c1", "/tmp/bad\npath")).toThrow(/absolute/);
    expect(() => agentBrowserPath("token", "w1", "c1", "/tmp/bad\0path")).toThrow(/absolute/);
  });

  it("tells a signed CLI to retry before readiness, drops it on reload and follows a restart", async () => {
    let secret: string | null = "first";
    const unsubscribe = vi.fn();
    const tabsOf = vi.fn(() => ({
      list: () => [],
      open: vi.fn(),
      close: vi.fn(),
      used: vi.fn(),
      pointer: vi.fn(),
      subscribe: () => unsubscribe,
    }));
    const link = await startAgentBrowserBridge({ secret: () => secret, tabsOf });
    const { port } = link;
    stop = () => {
      link.setReady(false);
      link.server.close();
    };
    const dial = (path: string, origin?: string) =>
      new Promise<boolean>((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { origin });
        socket.on("open", () => (socket.terminate(), resolve(true)));
        socket.on("error", () => resolve(false));
      });
    const path = agentBrowserPath("first", "w1", "c1");
    expect(await dial(path, "https://example.com")).toBe(false);
    expect(await dial("/w1/c1/nope")).toBe(false);
    const early = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await once(early, "open");
    // Readiness between connect and the first command cannot admit this socket.
    link.setReady(true);
    const refusal = once(early, "message");
    const refused = once(early, "close");
    early.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
    expect(JSON.parse(String((await refusal)[0]))).toEqual({
      id: 1,
      error: {
        code: -32000,
        message: "Deus's window is not ready for browser tabs yet. Try again in a moment.",
      },
    });
    expect((await refused)[0]).toBe(1013);
    expect(tabsOf).not.toHaveBeenCalled();
    const cli = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await once(cli, "open");
    expect(tabsOf).toHaveBeenCalledWith({ workspaceId: "w1", sessionId: "c1" });
    expect(await dial(path, "https://example.com")).toBe(false);
    expect(await dial("/w1/c1/nope")).toBe(false);
    const closed = once(cli, "close");
    link.setReady(false);
    expect(unsubscribe).toHaveBeenCalledOnce();
    await closed;
    expect(link.ready).toBe(false);
    link.setReady(true);
    secret = null;
    expect(await dial(path)).toBe(false);
    secret = "second";
    expect(await dial(path)).toBe(false);
    expect(await dial(agentBrowserPath("second", "w1", "c1"))).toBe(true);
  });
});
