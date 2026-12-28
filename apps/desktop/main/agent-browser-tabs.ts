// The window owns the webviews. This registry gives each chat's CLI connections
// just their tabs, from the window's ready reply until the guest is destroyed.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import {
  BrowserWindow,
  dialog,
  ipcMain,
  type DownloadItem,
  type Session,
  type WebContents,
  type WebPreferences,
} from "electron";
import { AGENT_TAB_OPEN_TIMEOUT_MS } from "../../../shared/browser";
import {
  AGENT_BROWSER_CLOSE_TAB,
  AGENT_BROWSER_LINK_CLOSED,
  AGENT_BROWSER_OPEN_TAB,
  AGENT_BROWSER_PERSON_IN,
  AGENT_BROWSER_POINTER,
  AGENT_BROWSER_TAB_USED,
} from "../../../shared/events";
import {
  type AgentBrowserBridge,
  AgentTab,
  type BrowserChat,
  type ChatTabs,
  type DialogDetails,
  type DialogReply,
  type TabListener,
} from "./agent-browser-bridge";
import { ownGuest } from "./browser-emulation";

const AGENT_LIMIT = 6;
const CHAT_LIMIT = 12;
const CLOSE_TIMEOUT_MS = 15_000;
const FULL = "This chat is at its limit of six browser tabs. Close one first.";

interface Ready extends BrowserChat {
  requestId: string;
  tabId: string;
  webContentsId: number;
}

interface Chat {
  owner: { workspaceId: string; sessionId: string };
  downloadDir?: string;
  listeners: Set<TabListener>;
  requests: Set<string>;
  tabs: Set<WindowTab>;
  lastUsed?: string;
}

interface WindowTab extends AgentTab<WebContents> {
  chat: Chat;
  gone: Promise<void>;
}

interface Pending {
  chat: Chat;
  opener?: WindowTab;
  personOpened: boolean;
  finish(result: WindowTab | string): void;
}

function key({ workspaceId, sessionId }: BrowserChat): string {
  return JSON.stringify([workspaceId, sessionId]);
}

// A download's suggested filename comes from the site. Keep only its base name
// so nothing can be written outside the chat's download folder.
export function safeDownloadName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const base = basename(raw.replaceAll("\\", "/").replace(/[\u0000-\u001f\u007f]/g, "")).trim();
  return !base || base === "." || base === ".." ? "download" : base;
}

// Create at most `.context` and `.context/downloads` so a deleted workspace is never recreated.
function ensureDownloadDir(dir: string): void {
  for (const target of [dirname(dir), dir]) {
    try {
      mkdirSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export function uniqueDownloadPath(
  dir: string,
  raw: string,
  reserved: ReadonlySet<string> = new Set()
): string {
  const name = safeDownloadName(raw);
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = join(dir, name);
  for (let n = 1; reserved.has(candidate) || existsSync(candidate); n++) {
    candidate = join(dir, `${stem} (${n})${ext}`);
  }
  return candidate;
}

// Electron 45 exposes the guest's effective preferences at runtime only.
function dialogsDisabled(page: WebContents): boolean {
  const guest = page as WebContents & { getLastWebPreferences?(): WebPreferences | null };
  return guest.getLastWebPreferences?.()?.disableDialogs === true;
}

export class AgentBrowserTabs {
  private readonly chats = new Map<string, Chat>();
  private readonly tabs = new Map<string, WindowTab>();
  private readonly pages = new WeakMap<WebContents, WindowTab>();
  private readonly pending = new Map<string, Pending>();
  private readonly reservedDownloads = new Set<string>();
  private loggedDialogHookMismatch = false;

  constructor(
    private readonly host: WebContents,
    private readonly bridge: AgentBrowserBridge,
    session: Session,
    private readonly log: (message: string) => void
  ) {
    // A replacement document must install its listeners before it can host a CLI.
    const reset = () => {
      this.chats.clear();
      this.tabs.clear();
      bridge.setReady(false);
      // A popup can outlive the last CLI when the person kept its opener.
      for (const request of this.pending.values()) request.finish("The browser link closed.");
    };
    host.on("did-navigate", reset);
    host.on("render-process-gone", reset);
    host.on("destroyed", reset);

    // The person's pages share this session. Only an unattended agent guest is
    // routed to the chat's download folder (or cancelled when no folder is known).
    session.on("will-download", (event, item, source) => {
      const tab = this.pages.get(source);
      if (!tab || tab.personHere) return;
      this.saveDownload(event, item, tab);
    });

    ipcMain.handle("agent_browser_ready", () => bridge.setReady(true));
    ipcMain.handle("agent_browser_tab_ready", (event, ready: Ready) =>
      this.ready(ready, ownGuest(event, ready.webContentsId))
    );
    ipcMain.handle("agent_browser_tab_failed", (_event, { requestId, reason }) => {
      this.pending.get(requestId)?.finish(String(reason));
    });
    ipcMain.handle("agent_browser_set_held", (_, { tabId, held }) =>
      this.tabs.get(tabId)?.setPresence("held", held)
    );
    ipcMain.handle("agent_browser_set_person_in", (_, { tabId, in: inside }) =>
      this.tabs.get(tabId)?.setPresence("personIn", inside)
    );
  }

  owns = (page: WebContents) => this.pages.has(page);
  unattended = (page: WebContents) => this.pages.get(page)?.personHere === false;
  waitingOn = (requestId: string) => this.pending.has(requestId);

  /** The window-open handler has already checked the address. */
  async openPopup(source: WebContents, url: string): Promise<void> {
    const opener = this.pages.get(source);
    if (!opener || !this.bridge.ready) return;
    let tab: WindowTab | undefined;
    let announced = false;
    try {
      tab = await this.open(opener.chat, opener);
      // The person's own popup is not the link's to prepare: a CLI that attaches to it does that.
      if (!tab.personHere) await tab.prepare();
      if (!this.bridge.ready || this.tabs.get(tab.id) !== tab || tab.page.isDestroyed()) return;
      const loading = tab.page.loadURL(url);
      for (const listener of tab.chat.listeners) listener.opened(tab, true);
      announced = true;
      await loading;
    } catch (error) {
      // Electron's words for a failed load hold the whole address, and a sign-in's holds its code.
      const { code } = error as { code?: string };
      this.log(`[agent-browser] Could not open popup: ${code ?? error}`);
    } finally {
      // Once announced, a subsequent navigation can legitimately abort this load.
      if (tab && this.tabs.get(tab.id) === tab && !tab.page.isDestroyed()) {
        if (!tab.chat.listeners.size) tab.detachIfIdle();
        if (!announced) this.close(tab);
      }
    }
  }

  /** Tell the window, if it is still there. */
  private send(channel: string, payload: unknown): boolean {
    if (this.host.isDestroyed()) return false;
    this.host.send(channel, payload);
    return true;
  }

  private close(tab: WindowTab): void {
    this.send(AGENT_BROWSER_CLOSE_TAB, { tabId: tab.id });
  }

  private release(chat: Chat): void {
    if (chat.listeners.size || chat.tabs.size || chat.requests.size) return;
    const id = key(chat.owner);
    if (this.chats.get(id) === chat) this.chats.delete(id);
  }

  private saveDownload(
    event: { preventDefault(): void },
    item: DownloadItem,
    tab: WindowTab
  ): void {
    const dir = tab.chat.listeners.size ? tab.chat.downloadDir : undefined;
    if (!dir) {
      event.preventDefault();
      return;
    }
    let savePath: string;
    try {
      ensureDownloadDir(dir);
      savePath = uniqueDownloadPath(dir, item.getFilename(), this.reservedDownloads);
    } catch (error) {
      this.log(`[agent-browser] Could not prepare download folder: ${error}`);
      event.preventDefault();
      return;
    }
    this.reservedDownloads.add(savePath);
    item.setSavePath(savePath);
    const guid = randomUUID();
    const notify = (
      method: "Browser.downloadWillBegin" | "Browser.downloadProgress",
      params: Record<string, unknown>
    ) => {
      for (const listener of tab.chat.listeners) listener.download(method, params);
    };
    notify("Browser.downloadWillBegin", {
      frameId: tab.id,
      guid,
      url: item.getURL(),
      suggestedFilename: basename(savePath),
    });
    item.once("done", (_event, state) => {
      this.reservedDownloads.delete(savePath);
      const completed = state === "completed";
      notify("Browser.downloadProgress", {
        guid,
        totalBytes: item.getTotalBytes(),
        receivedBytes: item.getReceivedBytes(),
        state: completed ? "completed" : "canceled",
        ...(completed ? { filePath: savePath } : {}),
      });
    });
  }

  forChat({ workspaceId, sessionId, downloadDir }: BrowserChat): ChatTabs {
    const owner = { workspaceId, sessionId };
    const chatId = key(owner);
    const chat: Chat = this.chats.get(chatId) ?? {
      owner,
      listeners: new Set(),
      requests: new Set(),
      tabs: new Set(),
    };
    if (downloadDir) chat.downloadDir = downloadDir;
    this.chats.set(chatId, chat);
    return {
      list: () => [...chat.tabs],
      open: () => this.open(chat),
      close: async (id) => {
        const tab = this.tabs.get(id);
        if (!tab || !chat.tabs.has(tab)) throw new Error("This chat has no such tab.");
        this.close(tab);
        const timeout = Promise.withResolvers<never>();
        const timer = setTimeout(
          () => timeout.reject(new Error("The browser tab did not close within 15 seconds.")),
          CLOSE_TIMEOUT_MS
        );
        return Promise.race([tab.gone, timeout.promise]).finally(() => clearTimeout(timer));
      },
      used: (tabId) => {
        if (chat.lastUsed === tabId) return;
        chat.lastUsed = tabId;
        this.send(AGENT_BROWSER_TAB_USED, { ...chat.owner, tabId });
      },
      pointer: (tabId, x, y, pressed) => {
        this.send(AGENT_BROWSER_POINTER, { tabId, x, y, pressed });
      },
      subscribe: (listener) => {
        chat.listeners.add(listener);
        return () => {
          if (!chat.listeners.delete(listener) || chat.listeners.size) return;
          // A reload or a lost renderer has no listener for the old document's tabs.
          if (this.chats.get(chatId) === chat) {
            this.send(AGENT_BROWSER_LINK_CLOSED, chat.owner);
          }
          for (const id of chat.requests) {
            const request = this.pending.get(id);
            // A popup the person asked for is theirs, with a CLI or without.
            if (request && !request.personOpened) request.finish("The browser link closed.");
          }
          // A popup can be prepared before any CLI attaches to it.
          for (const tab of chat.tabs) tab.detachIfIdle();
          this.release(chat);
        };
      },
    };
  }

  // Reserve a place as soon as we ask. The person can open a sign-in popup
  // at the limit. The agent counts every tab, including that popup.
  private async open(chat: Chat, opener?: WindowTab): Promise<WindowTab> {
    const personOpened = Boolean(opener?.personHere);
    const total = chat.tabs.size + chat.requests.size;
    if (!personOpened && total >= AGENT_LIMIT) throw new Error(FULL);
    if (total >= CHAT_LIMIT)
      throw new Error("This chat already has twelve browser tabs. Close one first.");
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (result: WindowTab | string) => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        chat.requests.delete(requestId);
        if (typeof result !== "string") return resolve(result);
        this.release(chat);
        reject(new Error(result));
      };
      const timer = setTimeout(
        () =>
          finish(
            `The browser tab did not open within ${AGENT_TAB_OPEN_TIMEOUT_MS / 1000} seconds.`
          ),
        AGENT_TAB_OPEN_TIMEOUT_MS
      );
      chat.requests.add(requestId);
      this.pending.set(requestId, { chat, opener, personOpened, finish });
      const asked = this.send(AGENT_BROWSER_OPEN_TAB, {
        ...chat.owner,
        requestId,
        ...(opener && { openerTabId: opener.id }),
      });
      if (!asked) finish("The browser link closed.");
    });
  }

  private ready(ready: Ready, page: WebContents | null) {
    const { requestId, tabId } = ready;
    const request = this.pending.get(requestId);
    const refuse = (reason: string) => {
      request?.finish(reason);
      return { ok: false as const, reason };
    };
    if (!request || key(request.chat.owner) !== key(ready))
      return refuse("This chat is no longer waiting for that tab.");
    if (!page) return refuse("This page is not a browser tab in this window.");
    if (!dialogsDisabled(page))
      return refuse("This page was not opened as an agent's browser tab.");
    if (!tabId || this.tabs.has(tabId) || this.owns(page))
      return refuse("That browser tab is already in use.");
    const { chat, opener, personOpened } = request;
    // The person's popup stands by itself: its opener may have gone with the agent.
    if (opener && !personOpened && !chat.tabs.has(opener))
      return refuse("The tab that opened this popup is gone.");

    try {
      page.setBackgroundThrottling(false);
      page.setAudioMuted(!personOpened);
    } catch {
      return refuse("The browser tab closed before it was ready.");
    }
    const { promise: gone, resolve } = Promise.withResolvers<void>();
    // A popup starts with the opener's presence until the window reports focus.
    // The inspector itself belongs only to the page being inspected.
    const tab: WindowTab = Object.assign(
      new AgentTab(tabId, page, personOpened, (details, done) =>
        this.askPerson(page, details, done)
      ),
      { chat, gone }
    );
    // Electron 45 attaches one internal `-run-dialog` listener per WebContents.
    // Replace it only when that contract holds; otherwise `disableDialogs` keeps
    // cancelling dialogs as before.
    const events = page as unknown as NodeJS.EventEmitter;
    if (events.listenerCount("-run-dialog") === 1) {
      events.removeAllListeners("-run-dialog");
      events.on("-run-dialog", (details: DialogDetails, callback: DialogReply) => {
        tab.openDialog(details, callback);
      });
      events.on("-cancel-dialogs", () => tab.dialogClosed());
    } else if (!this.loggedDialogHookMismatch) {
      this.loggedDialogHookMismatch = true;
      this.log(
        `[agent-browser] Expected 1 default -run-dialog listener, found ${events.listenerCount("-run-dialog")}; keeping disableDialogs fallback.`
      );
    }
    chat.tabs.add(tab);
    this.tabs.set(tabId, tab);
    this.pages.set(page, tab);
    // The CLI caches all targets, including popups it hasn't attached to.
    // A same-document navigation can change the address without a page load.
    let url = page.getURL();
    let title = page.getTitle();
    const changed = () => {
      if (page.isDestroyed() || this.tabs.get(tabId) !== tab) return;
      const nextUrl = page.getURL();
      const nextTitle = page.getTitle();
      if (nextUrl === url && nextTitle === title) return;
      url = nextUrl;
      title = nextTitle;
      for (const listener of chat.listeners) listener.changed(tab);
    };
    page.on("did-navigate", changed);
    page.on("did-navigate-in-page", changed);
    page.on("page-title-updated", changed);
    page.on("before-mouse-event", (_, { type, x, y }) => {
      if (type !== "mouseDown" || tab.consumePress(x, y)) return;
      tab.personActed = !tab.held;
      void tab.setPresence("personIn", true).catch((error) => this.log(`[agent-browser] ${error}`));
      this.send(AGENT_BROWSER_PERSON_IN, { tabId });
    });
    page.on("before-input-event", (event, input) => {
      if (tab.sendingKey) return;
      if (!tab.personHere) event.preventDefault();
      else if (input.type === "keyDown" && !tab.held) tab.personActed = true;
    });
    page.on("will-prevent-unload", (event) => {
      // Preventing the veto lets the navigation proceed.
      if (!tab.personHere) event.preventDefault();
    });
    page.once("destroyed", () => {
      tab.endDialog(false);
      this.pages.delete(page);
      if (this.tabs.get(tabId) === tab) this.tabs.delete(tabId);
      chat.tabs.delete(tab);
      if (chat.lastUsed === tabId) chat.lastUsed = undefined;
      for (const listener of chat.listeners) listener.gone(tabId);
      this.release(chat);
      resolve();
    });
    request.finish(tab);
    if (!opener) for (const listener of chat.listeners) listener.opened(tab, false);
    return { ok: true as const };
  }

  private askPerson(
    page: WebContents,
    { dialogType, messageText }: DialogDetails,
    done: (ok: boolean) => void
  ): () => void {
    if (page.isDestroyed()) {
      done(false);
      return () => {};
    }
    const controller = new AbortController();
    const ownerWindow = this.host.isDestroyed() ? null : BrowserWindow.fromWebContents(this.host);
    const options = {
      message: messageText,
      signal: controller.signal,
      ...(dialogType === "confirm"
        ? { buttons: ["OK", "Cancel"], defaultId: 0, cancelId: 1 }
        : { buttons: ["OK"], defaultId: 0, cancelId: 0 }),
    };
    const box = ownerWindow
      ? dialog.showMessageBox(ownerWindow, options)
      : dialog.showMessageBox(options);
    void box.then(
      ({ response }) => done(response === 0),
      () => done(false)
    );
    return () => controller.abort();
  }
}
