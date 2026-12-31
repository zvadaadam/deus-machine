/**
 * The private link between a chat's `agent-browser` and that chat's own tabs.
 *
 * One loopback server speaks the browser-level protocol the CLI expects and
 * answers it for the tabs of the chat its address names. The app opens no
 * remote-debugging port, and the window's own page is never a tab here.
 *
 * This file is the boundary, not the address: every agent runs as the person,
 * so assume an agent can read its address and speak to this server directly.
 * What is not listed below is refused.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { WebContents } from "electron";
import { WebSocketServer, type WebSocket } from "ws";
import { browserGuestShortcut, isHttpUrl } from "../../../shared/browser";
import { chatOfBrowserPath } from "../../../shared/lib/agent-browser-link";
import { pageCookies, storageParams } from "./agent-browser-storage";

/** What the link needs of a page, so it does not matter what hosts it. */
export type AgentPage = Pick<
  WebContents,
  | "debugger"
  | "getTitle"
  | "getURL"
  | "insertText"
  | "isDestroyed"
  | "mainFrame"
  | "printToPDF"
  | "selectAll"
  | "sendInputEvent"
  | "setAudioMuted"
  | "reload"
  | "reloadIgnoringCache"
  | "stop"
>;

export interface DialogDetails {
  dialogType: string;
  messageText: string;
}

export type DialogReply = (success: boolean, userInput: string) => void;

// Only the person's inspector holds a tab. Every connection sees the same state.
export class AgentTab<Page extends AgentPage = AgentPage> {
  private interception?: Promise<void>;
  private connections = 0;
  private dialog?: { details: DialogDetails; reply: DialogReply; close?: () => void };
  sendingKey = false;
  readonly presses: { x: number; y: number; sending: boolean }[] = [];
  personActed = false;
  held = false;

  constructor(
    readonly id: string,
    readonly page: Page,
    public personIn = false,
    private readonly askPerson?: (details: DialogDetails, done: (ok: boolean) => void) => () => void
  ) {}

  get personHere() {
    return this.held || this.personIn;
  }

  /**
   * Whether a mouse-down is one the link sent, which it then forgets. Electron reports
   * frame-local coordinates for one delivered inside `sendCommand`, so the link's own
   * coordinates are matched only when delivery was deferred.
   */
  consumePress(x: number, y: number): boolean {
    let index = this.presses.findIndex((press) => press.sending);
    if (index === -1) index = this.presses.findIndex((press) => press.x === x && press.y === y);
    if (index === -1) return false;
    this.presses.splice(index, 1);
    return true;
  }

  /** A page's alert or confirm: the person's while they are in the page, else the CLI's to answer. */
  openDialog(details: DialogDetails, reply: DialogReply): void {
    this.dialog = { details, reply };
    if (this.personHere) this.showToPerson();
    else if (!this.connections) this.endDialog(false);
  }

  /** Chromium closed the dialog (the CLI answered, or the page moved on). */
  dialogClosed(): void {
    const open = this.dialog;
    this.dialog = undefined;
    open?.close?.();
  }

  endDialog(ok: boolean): void {
    const open = this.dialog;
    this.dialog = undefined;
    open?.close?.();
    open?.reply(ok, "");
  }

  private showToPerson(): void {
    const open = this.dialog;
    if (!open || open.close) return;
    if (!this.askPerson) return this.endDialog(false);
    open.close = this.askPerson(open.details, (ok) => {
      if (this.dialog === open) this.endDialog(ok);
    });
  }

  async setPresence(key: "held" | "personIn", value: boolean): Promise<void> {
    if (typeof value !== "boolean" || this[key] === value || this.page.isDestroyed()) return;
    const wasHere = this.personHere;
    this[key] = value;
    if (key === "held" && !value) this.personActed = false;
    if (wasHere === this.personHere) return;
    if (this.personHere) {
      this.page.setAudioMuted(false);
      this.showToPerson();
    }
    this.interception = undefined;
    if (!this.page.debugger.isAttached()) return;
    try {
      await this.prepare();
    } catch (error) {
      if (!this.page.isDestroyed() && this.page.debugger.isAttached()) throw error;
    }
  }

  /** Count connections to this page, including ones still preparing it. */
  retain(): () => void {
    this.connections++;
    return () => {
      this.connections--;
      this.detachIfIdle();
    };
  }

  // A kept page must not keep a departed client's overrides, held dialogs or paused requests.
  detachIfIdle(): void {
    if (this.connections) return;
    if (!this.dialog?.close) this.endDialog(false);
    if (this.page.isDestroyed()) return;
    this.interception = undefined;
    const link = this.page.debugger;
    if (link.isAttached()) link.detach();
  }

  /** Do not let the agent drive until Chromium has taken over the file picker. */
  async prepare(): Promise<void> {
    const link = this.page.debugger;
    if (!link.isAttached()) {
      link.attach("1.3");
      this.interception = undefined;
    }
    const pending = (this.interception ??= link.sendCommand("Page.setInterceptFileChooserDialog", {
      enabled: !this.personHere,
    }));
    try {
      await pending;
    } catch (error) {
      // A retry must not undo a newer change of focus.
      if (this.interception === pending) this.interception = undefined;
      throw error;
    }
  }
}

export interface TabListener {
  opened(tab: AgentTab, popup: boolean): void;
  changed(tab: AgentTab): void;
  gone(id: string): void;
  download(
    method: "Browser.downloadWillBegin" | "Browser.downloadProgress",
    params: Record<string, unknown>
  ): void;
}

/** The tabs of one chat. `open` resolves once its page can be driven. */
export interface ChatTabs {
  list(): AgentTab[];
  open(): Promise<AgentTab>;
  close(id: string): Promise<void>;
  used(id: string): void;
  pointer(id: string, x: number, y: number, pressed: boolean): void;
  /** One subscription per CLI connection, including tabs opened or closed elsewhere. */
  subscribe(listener: TabListener): () => void;
}

export interface BrowserChat {
  workspaceId: string;
  sessionId: string;
  downloadDir?: string;
}

/** Commands the pinned CLI can send to a page. Some arguments are restricted below. */
export const FORWARDED = new Set([
  "Accessibility.enable",
  "Accessibility.getFullAXTree",
  "DOM.describeNode",
  "DOM.enable",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  "DOM.getFrameOwner",
  "DOM.getNodeForLocation",
  "DOM.resolveNode",
  "DOM.setFileInputFiles",
  "DOMStorage.setDOMStorageItem",
  "Emulation.setDeviceMetricsOverride",
  "Emulation.setEmulatedMedia",
  "Emulation.setFocusEmulationEnabled",
  "Emulation.setGeolocationOverride",
  "Emulation.setLocaleOverride",
  "Emulation.setTimezoneOverride",
  "Emulation.setTouchEmulationEnabled",
  "Emulation.setUserAgentOverride",
  "Fetch.continueRequest",
  "Fetch.continueWithAuth",
  "Fetch.disable",
  "Fetch.enable",
  "Fetch.failRequest",
  "Fetch.fulfillRequest",
  "Input.dispatchMouseEvent",
  "Input.dispatchTouchEvent",
  "Network.emulateNetworkConditions",
  "Network.enable",
  "Network.getResponseBody",
  "Network.setBypassServiceWorker",
  "Network.setCookies",
  "Network.setExtraHTTPHeaders",
  "Page.addScriptToEvaluateOnNewDocument",
  "Page.captureScreenshot",
  "Page.createIsolatedWorld",
  "Page.enable",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.handleJavaScriptDialog",
  "Page.navigate",
  "Page.removeScriptToEvaluateOnNewDocument",
  "Page.setDocumentContent",
  "Page.setWebLifecycleState",
  "Runtime.addBinding",
  "Runtime.callFunctionOn",
  "Runtime.disable",
  "Runtime.enable",
  "Runtime.evaluate",
  "Runtime.getProperties",
  "Runtime.releaseObject",
  "Runtime.releaseObjectGroup",
  "Runtime.runIfWaitingForDebugger",
  "WebMCP.cancelInvocation",
  "WebMCP.enable",
  "WebMCP.invokeTool",
]);

/** The link owns these operations, even when it uses a page command to answer. */
export const ANSWERED = new Set([
  "Browser.close",
  "Browser.getVersion",
  "Browser.setDownloadBehavior",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Network.clearBrowserCookies",
  "Network.getCookies",
  "Page.bringToFront",
  "Page.printToPDF",
  "Page.reload",
  "Page.setInterceptFileChooserDialog",
  "Page.stopLoading",
  "Target.activateTarget",
  "Target.attachToTarget",
  "Target.closeTarget",
  "Target.createTarget",
  "Target.detachFromTarget",
  "Target.getTargetInfo",
  "Target.getTargets",
  "Target.setAutoAttach",
  "Target.setDiscoverTargets",
]);

const trace = "Deus's browser cannot record a performance trace yet.";
const recording = "Deus's browser cannot record a tab yet.";
const oversizedScreenshot =
  "Deus's browser cannot capture a page larger than one screen in one picture yet. Scroll and take a screenshot of each part.";
const windowSize = "The size of the Deus window is up to the person.";
export const REFUSED = new Map([
  ["Browser.getWindowForTarget", windowSize],
  ["Browser.setContentsSize", windowSize],
  ["Browser.grantPermissions", "Deus's browser cannot grant site permissions to the agent."],
  ["IO.close", trace],
  ["IO.read", trace],
  ["Network.getAllCookies", "Deus's browser can only read cookies for the current page."],
  ["Page.screencastFrameAck", recording],
  ["Page.startScreencast", recording],
  ["Page.stopScreencast", recording],
  ["Security.setIgnoreCertificateErrors", "Deus's browser cannot ignore certificate errors."],
  ["Target.createBrowserContext", "Deus's browser cannot create a separate browser session."],
  ["Tracing.end", trace],
  ["Tracing.start", trace],
]);

// Script the agent runs in the page is not stopped. Finish a mouse press
// even if a hold or a person's action came between press and release.
function checkAction(tab: AgentTab, method: string, params?: Record<string, unknown>): void {
  if (method === "Page.handleJavaScriptDialog") {
    if (tab.personHere) {
      throw new Error("The person is in this tab, so the dialog is theirs to answer.");
    }
    return;
  }
  if (!tab.held && !tab.personActed) return;
  if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") return;
  if (
    !method.startsWith("Input.") &&
    !["Page.navigate", "Page.reload", "Page.stopLoading", "Target.closeTarget"].includes(method)
  )
    return;
  if (tab.held) {
    throw new Error(
      "The person's inspector is on in this tab, so nothing was sent. Wait for them to turn it off, then take a fresh snapshot."
    );
  }
  if (method === "Target.closeTarget") return;
  tab.personActed = false;
  throw new Error(
    "The person just used this tab, so nothing was sent. Take a fresh snapshot, then try again."
  );
}

/** The window's own shortcuts in a Browser tab are the person's: the page's preload hands them to the window. */
function checkShortcut(params: Record<string, unknown>): void {
  const bits = Number(params.modifiers ?? 0);
  const shortcut = browserGuestShortcut({
    key: typeof params.key === "string" ? params.key : "",
    ctrlKey: Boolean(bits & 2),
    metaKey: Boolean(bits & 4),
    shiftKey: Boolean(bits & 8),
  });
  if (shortcut) {
    throw new Error(
      "That shortcut is Deus's own in a Browser tab, so nothing was sent. To reload, use `agent-browser reload`."
    );
  }
}

function checkAddress(url: unknown): void {
  if (url !== "about:blank" && (typeof url !== "string" || !isHttpUrl(url)))
    throw new Error("Deus's browser opens http and https addresses only.");
}

/** Protocol key names Electron spells differently. */
const KEY_CODES: Record<string, string> = {
  " ": "Space",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
};

const MODIFIERS = [
  [1, "alt"],
  [2, "control"],
  [4, "meta"],
  [8, "shift"],
] as const;

/**
 * A key goes to the page itself. Sent through the protocol, a key for a page
 * without the focus lands in whatever the person is typing in (measured on
 * Electron 45.3.3: the agent's Tab arrived in the window's text field).
 */
function pressKey(page: AgentPage, params: Record<string, unknown>): void {
  const key = typeof params.key === "string" ? params.key : "";
  const text = typeof params.text === "string" ? params.text : "";
  const bits = Number(params.modifiers ?? 0);
  const modifiers = MODIFIERS.filter(([bit]) => bits & bit).map(([, name]) => name);
  const keyCode = KEY_CODES[key] ?? key;
  if (params.type === "keyUp") {
    if (keyCode) page.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    return;
  }
  if (params.type !== "char" && keyCode) {
    page.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    if (Array.isArray(params.commands) && params.commands.includes("selectAll")) page.selectAll();
  }
  if (text) page.sendInputEvent({ type: "char", keyCode: text, modifiers });
}

const NO_FOREIGN_TYPE = "Deus's browser cannot type into a frame from another site yet.";

/** A frame of another site runs in its own process, where the page's keys and printing do not reach. */
const hasRemoteFrame = ({ mainFrame }: AgentPage) =>
  mainFrame.framesInSubtree.some((child) => child.processId !== mainFrame.processId);

/** The focused iframe whose document this one cannot read, or null while the focus stays readable. */
const FOREIGN_FRAME_ELEMENT = `(() => {
  let active = document.activeElement;
  while (active) {
    if (active.tagName === "IFRAME") {
      const child = active.contentDocument;
      if (!child) return active;
      active = child.activeElement;
    } else {
      active = active.shadowRoot?.activeElement;
    }
  }
  return null;
})()`;

interface Command {
  id: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

function parseCommand(raw: string): Command | null {
  try {
    const { id, method, params, sessionId } = JSON.parse(raw);
    if (typeof id !== "number" || typeof method !== "string") return null;
    return { id, method, params: params ?? {}, sessionId };
  } catch {
    return null;
  }
}

/** Serve one CLI connection for one chat. */
export function serveAgentBrowser(
  socket: Pick<WebSocket, "send" | "on">,
  tabs: ChatTabs,
  log: (message: string) => void
): () => void {
  /** Pages this connection attached to, and the frames of other sites inside them. */
  const attached = new Map<
    string,
    { tab: AgentTab; frame: boolean; targetId?: string; parent?: string }
  >();
  const cleanups = new Map<string, () => void>();
  const attaching = new Map<string, Promise<void>>();
  let discovering = false;
  let closed = false;

  const send = (message: object) => {
    if (!closed) socket.send(JSON.stringify(message));
  };
  const target = ({ id, page }: AgentTab) => ({
    targetId: id,
    type: "page",
    title: page.getTitle(),
    url: page.getURL() || "about:blank",
    attached: attached.has(id),
    canAccessOpener: false,
  });
  const find = (id: unknown) => {
    const tab = tabs.list().find((each) => each.id === id && !each.page.isDestroyed());
    if (!tab) throw new Error("This chat has no such tab.");
    return tab;
  };

  function attach(tab: AgentTab): Promise<void> {
    if (attached.has(tab.id)) return Promise.resolve();
    const inflight = attaching.get(tab.id);
    if (inflight) return inflight;
    const { debugger: link } = tab.page;
    const release = tab.retain();
    const onMessage = (
      _event: unknown,
      method: string,
      params: { sessionId?: string; targetInfo?: { type: string; targetId?: string } },
      frameSession?: string
    ) => {
      if (frameSession && attached.get(frameSession)?.tab !== tab) return;
      // Electron's Page.download* lacks filePath and races our Browser.download*.
      if (method === "Page.downloadWillBegin" || method === "Page.downloadProgress") return;
      if (method === "Page.javascriptDialogClosed") tab.dialogClosed();
      if (method === "Target.attachedToTarget" && params.sessionId) {
        if (params.targetInfo?.type !== "iframe") return;
        attached.set(params.sessionId, {
          tab,
          frame: true,
          targetId: params.targetInfo.targetId,
          parent: frameSession || undefined,
        });
      }
      if (method === "Target.detachedFromTarget" && params.sessionId) {
        if (!attached.has(params.sessionId)) return;
        dropFrames(params.sessionId);
      }
      send({ method, params, sessionId: frameSession || tab.id });
    };
    const onDetach = () => detach(tab.id);
    const cleanup = () => {
      link.off("message", onMessage);
      link.off("detach", onDetach);
      release();
    };
    cleanups.set(tab.id, cleanup);
    link.on("detach", onDetach);
    const pending = (async () => {
      try {
        await tab.prepare();
        if (cleanups.get(tab.id) !== cleanup || tab.page.isDestroyed() || !link.isAttached()) {
          throw new Error("That tab is closed.");
        }
        link.on("message", onMessage);
        attached.set(tab.id, { tab, frame: false });
        attaching.delete(tab.id);
      } catch (error) {
        if (cleanups.get(tab.id) === cleanup) detach(tab.id);
        throw error;
      }
    })();
    attaching.set(tab.id, pending);
    return pending;
  }

  /** The session of the frame that holds the page's focus, or none while the page itself can take a key. */
  async function focusedFrame(tab: AgentTab): Promise<string | undefined> {
    const { debugger: link } = tab.page;
    const seen = new Set<string>();
    let current: string | undefined;
    for (;;) {
      const { result } = await link.sendCommand(
        "Runtime.evaluate",
        { expression: FOREIGN_FRAME_ELEMENT, returnByValue: false },
        current
      );
      const objectId: string | undefined = result?.objectId;
      if (!objectId) return current;
      let node: { frameId?: string; contentDocument?: unknown } | undefined;
      try {
        ({ node } = await link.sendCommand("DOM.describeNode", { objectId }, current));
      } finally {
        void link.sendCommand("Runtime.releaseObject", { objectId }, current).catch(() => {});
      }
      // Another origin in this same process (the protocol sees its document): keys sent here reach it.
      if (node?.contentDocument) return current;
      const frameId = node?.frameId;
      const next = frameId
        ? [...attached.entries()].find(
            ([, entry]) => entry.frame && entry.tab.id === tab.id && entry.targetId === frameId
          )?.[0]
        : undefined;
      if (!next || seen.has(next)) throw new Error(NO_FOREIGN_TYPE);
      seen.add(next);
      current = next;
    }
  }

  /** Forget a frame's session and those of the frames inside it. */
  function dropFrames(session: string): void {
    attached.delete(session);
    for (const [child, { parent }] of attached) if (parent === session) dropFrames(child);
  }

  function detach(id: string): void {
    const cleanup = cleanups.get(id);
    if (!cleanup) return;
    cleanups.delete(id);
    attaching.delete(id);
    cleanup();
    if (!attached.has(id)) return;
    for (const [session, { tab }] of attached) if (tab.id === id) attached.delete(session);
    send({ method: "Target.detachedFromTarget", params: { sessionId: id, targetId: id } });
  }

  const created = (tab: AgentTab) =>
    send({ method: "Target.targetCreated", params: { targetInfo: target(tab) } });

  async function answer({ method, params, sessionId }: Command): Promise<object> {
    switch (method) {
      case "Browser.close":
      case "Browser.setDownloadBehavior":
      case "Page.bringToFront":
      case "Page.setInterceptFileChooserDialog":
        return {};
      case "Browser.getVersion":
        return {
          protocolVersion: "1.3",
          product: `Chrome/${process.versions.chrome}`,
          revision: "",
          userAgent: "",
          jsVersion: process.versions.v8,
        };
      case "Target.setDiscoverTargets":
        discovering = params.discover !== false;
        if (discovering) tabs.list().forEach(created);
        return {};
      case "Target.getTargets":
        return { targetInfos: tabs.list().map(target) };
      case "Target.getTargetInfo":
        return { targetInfo: target(find(params.targetId ?? sessionId)) };
      case "Target.createTarget": {
        const url = params.url || "about:blank";
        checkAddress(url);
        const tab = await tabs.open();
        if (closed) {
          if (!tab.page.isDestroyed()) await tabs.close(tab.id);
          return {};
        }
        tabs.used(tab.id);
        if (url !== "about:blank") {
          await attach(tab);
          if (closed) return {};
          checkAction(tab, "Page.navigate");
          await tab.page.debugger.sendCommand("Page.navigate", { url });
        }
        return { targetId: tab.id };
      }
      case "Target.attachToTarget": {
        const tab = find(params.targetId);
        await attach(tab);
        return { sessionId: tab.id };
      }
      case "Target.detachFromTarget": {
        const id = params.sessionId;
        if (typeof id !== "string") throw new Error("Name the session to detach by its sessionId.");
        const frame = attached.get(id);
        if (!frame?.frame) {
          detach(id);
          return {};
        }
        // A page's sessions all go when its debugger detaches, so the page is still there.
        dropFrames(id);
        await frame.tab.page.debugger.sendCommand(method, { sessionId: id }, frame.parent);
        return {};
      }
      case "Target.activateTarget":
        // The CLI's selected tab changes. The person's selection stays put.
        tabs.used(find(params.targetId).id);
        return {};
      case "Target.closeTarget": {
        const tab = find(params.targetId);
        checkAction(tab, method);
        await tabs.close(tab.id);
        return { success: true };
      }
    }

    const at = sessionId ? attached.get(sessionId) : undefined;
    if (method === "Target.setAutoAttach") {
      // Workers can serve the person's other tabs too. Chromium applies the
      // filter before attaching, including on nested auto-attach requests.
      if (!at) return {};
      const wanted = {
        autoAttach: params.autoAttach === true,
        flatten: true,
        waitForDebuggerOnStart: false,
        filter: [{ type: "iframe" }, { exclude: true }],
      };
      return at.tab.page.debugger.sendCommand(method, wanted, at.frame ? sessionId : undefined);
    }
    if (!at) throw new Error("That tab is closed.");
    const { tab } = at;
    if (method === "Input.dispatchKeyEvent") checkShortcut(params);
    checkAction(tab, method, params);
    if (method === "Page.navigate") checkAddress(params.url);
    const { page } = tab;
    await tab.prepare();
    if (closed) return {};
    if (!sessionId || attached.get(sessionId) !== at) throw new Error("That tab is closed.");
    const frame = at.frame ? sessionId : undefined;
    const typing = method === "Input.dispatchKeyEvent" || method === "Input.insertText";
    let typeFrame = frame;
    if (typing && !at.frame && hasRemoteFrame(page)) {
      typeFrame = await focusedFrame(tab);
      if (closed) return {};
      if (!sessionId || attached.get(sessionId) !== at) throw new Error("That tab is closed.");
    }
    checkAction(tab, method, params);
    if (!method.endsWith(".enable") && !method.endsWith(".disable")) tabs.used(tab.id);
    if (method === "Network.getCookies" || method === "Network.clearBrowserCookies") {
      return pageCookies(page, method === "Network.clearBrowserCookies", frame);
    }
    // On Electron 45, Page.reload on a guest reloads its entire host window.
    if (method === "Page.reload") {
      if (params.ignoreCache === true) page.reloadIgnoringCache();
      else page.reload();
      return {};
    }
    if (method === "Page.stopLoading") {
      page.stop();
      return {};
    }
    if (method === "Page.printToPDF") {
      if (hasRemoteFrame(page)) {
        throw new Error(
          "Deus's browser cannot save this page as a PDF yet: it embeds a frame from another site."
        );
      }
      const pdf = await page.printToPDF({
        landscape: params.landscape === true,
        preferCSSPageSize: params.preferCSSPageSize === true,
        printBackground: params.printBackground === true,
      });
      return { data: pdf.toString("base64") };
    }
    if (method === "Input.dispatchMouseEvent") {
      const { type, x, y } = params;
      if (typeof x === "number" && typeof y === "number") {
        if (!at.frame && (type === "mouseMoved" || type === "mousePressed"))
          tabs.pointer(tab.id, x, y, type === "mousePressed");
        if (type === "mousePressed") {
          const press = { x: Math.fround(x), y: Math.fround(y), sending: true };
          tab.presses.push(press);
          try {
            const reply = page.debugger.sendCommand(method, params, frame);
            press.sending = false;
            return await reply;
          } finally {
            const index = tab.presses.indexOf(press);
            if (index !== -1) tab.presses.splice(index, 1);
          }
        }
      }
    }
    if (typing && typeFrame) {
      if (attached.get(typeFrame)?.tab !== tab) throw new Error(NO_FOREIGN_TYPE);
      return page.debugger.sendCommand(method, params, typeFrame);
    }
    if (method === "Input.dispatchKeyEvent") {
      // Electron delivers before-input-event synchronously inside sendInputEvent.
      tab.sendingKey = true;
      try {
        pressKey(page, params);
      } finally {
        tab.sendingKey = false;
      }
      return {};
    }
    if (method === "Input.insertText") {
      // The protocol's own insertText is lost in a <webview>.
      await page.insertText(String(params.text ?? ""));
      return {};
    }
    if (!FORWARDED.has(method)) throw new Error("Missing browser command handler.");
    if (method === "Page.captureScreenshot") {
      params = { ...params, fromSurface: true };
      if (params.captureBeyondViewport) {
        const { cssVisualViewport: view, cssContentSize } = await page.debugger.sendCommand(
          "Page.getLayoutMetrics",
          {},
          frame
        );
        if (closed || attached.get(sessionId) !== at) throw new Error("That tab is closed.");
        // Electron 45 repeats the first screen or crops it if scaled. The CLI's clip
        // comes from the CSS content size, so allow one CSS pixel for rounding.
        const { width, height } = params.clip ?? cssContentSize;
        if (width > view.clientWidth + 1 || height > view.clientHeight + 1)
          throw new Error(oversizedScreenshot);
      }
    }
    return page.debugger.sendCommand(method, storageParams(page, method, params), frame);
  }

  const unsubscribe = tabs.subscribe({
    opened(tab, popup) {
      if (discovering || popup) created(tab);
    },
    changed(tab) {
      send({ method: "Target.targetInfoChanged", params: { targetInfo: target(tab) } });
    },
    gone(id) {
      detach(id);
      send({ method: "Target.targetDestroyed", params: { targetId: id } });
    },
    download(method, params) {
      send({ method, params });
    },
  });

  socket.on("message", async (raw) => {
    if (closed) return;
    const command = parseCommand(String(raw));
    if (!command) return;
    const reply = { id: command.id, ...(command.sessionId && { sessionId: command.sessionId }) };
    const allowed = FORWARDED.has(command.method) || ANSWERED.has(command.method);
    try {
      if (!allowed)
        throw new Error(
          REFUSED.get(command.method) ?? `${command.method} is not available in Deus's browser.`
        );
      send({ ...reply, result: (await answer(command)) ?? {} });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(
        `[agent-browser] ${JSON.stringify(command.method.slice(0, 80))}: ${allowed ? message : "refused"}`
      );
      send({ ...reply, error: { code: -32000, message } });
    }
  });
  function stop(): void {
    if (closed) return;
    closed = true;
    for (const id of cleanups.keys()) detach(id);
    unsubscribe();
  }
  socket.on("close", stop);
  return stop;
}

export interface AgentBrowserBridge {
  port: number;
  server: Server;
  readonly ready: boolean;
  setReady(ready: boolean): void;
  disconnect(): void;
}

// The CLI discards HTTP error bodies. Answer only its first command, without
// giving the connection access to a chat, even if the window becomes ready.
function refuseEarly(socket: WebSocket): () => void {
  const timer = setTimeout(() => socket.terminate(), 5000);
  const stop = () => clearTimeout(timer);
  socket.once("close", stop);
  socket.once("message", (raw) => {
    const command = parseCommand(String(raw));
    const message = "Deus's window is not ready for browser tabs yet. Try again in a moment.";
    if (command) socket.send(JSON.stringify({ id: command.id, error: { code: -32000, message } }));
    socket.close(1013, message);
  });
  return stop;
}

/**
 * Listen on loopback. A path the running backend's token did not sign, or a
 * request from a web page, is refused. `secret` is read each time: a backend
 * that restarts has a new token.
 */
export async function startAgentBrowserBridge(options: {
  secret: () => string | null;
  tabsOf: (chat: BrowserChat) => ChatTabs;
  log?: (message: string) => void;
}): Promise<AgentBrowserBridge> {
  let ready = false;
  const chatAt = (url?: string) => {
    const secret = options.secret();
    return secret ? chatOfBrowserPath(secret, url ?? "") : null;
  };
  const server = createServer((_request, response) => response.writeHead(404).end());
  const connections = new Map<WebSocket, () => void>();
  const sockets = new WebSocketServer({
    server,
    clientTracking: false, // Each entry in connections also knows how to stop its session.
    verifyClient: ({ req }: { req: { url?: string; headers: { origin?: string } } }) =>
      req.headers.origin === undefined && chatAt(req.url) !== null,
  });
  sockets.on("connection", (socket, request) => {
    const chat = chatAt(request.url);
    if (!chat) return socket.close();
    const log = options.log ?? console.warn;
    socket.on("error", (error) => log(`[agent-browser] ${error.message}`));
    connections.set(
      socket,
      ready ? serveAgentBrowser(socket, options.tabsOf(chat), log) : refuseEarly(socket)
    );
    socket.on("close", () => connections.delete(socket));
  });
  function disconnect(): void {
    for (const [socket, stop] of connections) {
      // Stop accepting commands now, even ones queued before the socket closes.
      stop();
      socket.terminate();
    }
    connections.clear();
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    server,
    get ready() {
      return ready;
    },
    setReady(value) {
      ready = value;
      if (!ready) disconnect();
    },
    disconnect,
  };
}
