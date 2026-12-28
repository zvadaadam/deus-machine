/**
 * WebviewManager — per-tab <webview> lifecycle outside the React tree.
 *
 * Each tab owns a detached `<div><webview/></div>` pair living directly in
 * document.body. React components render normal in-tree UI; a layout effect
 * hands the webview container a set of bounds and a visibility flag, and
 * WebviewInstance.sync() does the single style assignment that reflects
 * that state. Nothing reads the DOM here — the caller supplies bounds
 * derived from its own ResizeObserver / layout state.
 *
 * Pattern copied from Codex's browser-sidebar-webview: keeping the <webview>
 * out of React's tree means tab switches, workspace switches, and route
 * changes don't destroy the guest page, and the container stacks normally
 * alongside DOM (so dropdowns, overlays, and splitters layer above it).
 */
import { WEBVIEW_PARTITION } from "@shared/browser";
import { native } from "@/platform/native";
import { BLANK_URL } from "./types";
import { keepFocusWithThePerson, type FocusKeeper } from "./webview-focus";
import { placePage, UNMEASURED_PANE, type Bounds, type Size } from "./webview-placement";

export interface WebviewState {
  bounds: Bounds | null;
  isVisible: boolean;
}

/** Re-exported so existing browser-feature imports keep their local source. */
export { WEBVIEW_PARTITION };

// Global CSS override — beats Electron's UA `<webview>` rule
// (`display: inline-flex; width: 300px; height: 300px`) with !important so the
// element fills its container instead of shrink-wrapping to its guest page.
if (typeof document !== "undefined") {
  const STYLE_ID = "deus-browser-webview-layout-override";
  if (!document.getElementById(STYLE_ID)) {
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      webview {
        display: flex !important;
        width: 100% !important;
        height: 100% !important;
        background: var(--color-white);
      }
      webview[hidden] { display: none !important; }
    `;
    document.head.append(style);
  }
}

/** Decide what bounds to actually render:
 *   - hidden: null
 *   - visible + valid bounds: use them
 *   - visible but invalid (null or zero-dim): fall back to cached last-visible
 *     bounds so mid-transition flashes don't reset the container to hidden.
 * Matches Codex's `jb()` resolver verbatim. */
function resolveBounds(state: WebviewState, lastVisible: Bounds | null): Bounds | null {
  if (!state.isVisible) return null;
  if (state.bounds != null && state.bounds.width > 0 && state.bounds.height > 0) {
    return state.bounds;
  }
  return lastVisible;
}

export interface WebviewElement extends HTMLElement {
  src: string;
  loadURL(url: string): Promise<void>;
  reload(): void;
  goBack(): void;
  goForward(): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  openDevTools(): void;
  closeDevTools(): void;
  isDevToolsOpened(): boolean;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  insertCSS(css: string): Promise<string>;
  capturePage(rect?: Bounds): Promise<{ toDataURL(): string }>;
  getWebContentsId(): number;
  getURL(): string;
  getTitle(): string;
  isLoading?(): boolean;
  stop(): void;
}

export class WebviewInstance {
  readonly id: string;
  readonly container: HTMLDivElement;
  readonly webview: WebviewElement;
  private state: WebviewState = { bounds: null, isVisible: false };
  private lastVisibleBounds: Bounds | null = null;
  /** An agent's tab, and not one of the person's own, for its whole life. */
  readonly isAgentPage: boolean;
  /** The person's inspector is on, and the agent's input is refused. */
  held = false;
  /** Order of the agent's last use, for choosing between pages at the same address. */
  lastUsed = 0;
  private pointer: boolean;
  private paneSize: Size;
  private settleReady!: (webContentsId: number | null) => void;
  private domReady = false;
  private readonly attached: Promise<unknown>;
  /** The guest's webContents id once its page can be driven; null when the tab closed first. */
  readonly ready = new Promise<number | null>((resolve) => {
    this.settleReady = resolve;
  });

  constructor(
    id: string,
    initialUrl: string,
    options?: {
      isAgentPage?: boolean;
      pointer?: boolean;
      paneSize?: Size;
    }
  ) {
    this.id = id;
    this.isAgentPage = options?.isAgentPage ?? false;
    this.pointer = options?.pointer ?? true;
    this.paneSize = options?.paneSize ?? UNMEASURED_PANE;
    this.container = document.createElement("div");
    this.container.dataset.browserTabId = id;
    this.container.style.display = "flex";
    this.container.style.flexDirection = "column";

    this.webview = document.createElement("webview") as WebviewElement;
    this.webview.setAttribute("partition", WEBVIEW_PARTITION);
    this.webview.setAttribute("allowpopups", "");
    // See-through by default, a page with no background of its own shows the window's colour
    // where a browser shows white. Between two pages there is none, and the element's shows.
    this.webview.setAttribute("webpreferences", "transparent=no");
    this.place();

    this.webview.setAttribute("src", initialUrl || BLANK_URL);
    this.attached = new Promise((resolve) =>
      this.webview.addEventListener("did-attach", resolve, { once: true })
    );
    this.webview.addEventListener(
      "dom-ready",
      () => {
        this.domReady = true;
        this.settleReady(this.webview.getWebContentsId());
      },
      { once: true }
    );

    this.container.append(this.webview);
    document.body.append(this.container);
  }

  /** Load a page, once there is a guest to load it in: not once a first page that may hang has. */
  navigate(url: string): void {
    void this.attached.then(() => this.webview.loadURL(url)).catch(() => {});
  }

  /** Publish new bounds + visibility. */
  sync(next: WebviewState): void {
    this.state = next;
    this.place();
  }

  /** Hide without forgetting bounds — cheap "component unmounted but tab
   *  stays alive" path. Callers that truly close the tab use dispose(). */
  detach(): void {
    this.sync({ bounds: null, isVisible: false });
  }

  /** Where the page is now. A tab's stored address follows only while its workspace is on screen. */
  address(): string {
    return this.domReady ? this.webview.getURL() : "";
  }

  isOnScreen(): boolean {
    return this.state.isVisible;
  }

  /**
   * Keep a parked page from the Tab key and from a screen reader: it is drawn
   * then, out of sight. Not with `inert`, which could take the agent's own input too.
   */
  private limitAccess(isShown: boolean): void {
    if (isShown) {
      this.webview.removeAttribute("tabindex");
      this.container.removeAttribute("aria-hidden");
      return;
    }
    this.webview.setAttribute("tabindex", "-1");
    this.container.setAttribute("aria-hidden", "true");
    if (document.activeElement === this.webview) this.webview.blur();
  }

  setPointer(enabled: boolean): void {
    this.pointer = enabled;
    this.place();
  }

  setPaneSize(size: Size): void {
    this.paneSize = size;
    this.place();
  }

  /** The single place that writes style. Also run on window focus and visibility
   *  changes, to recover from cases where Chromium drops our layout. */
  place(): void {
    const bounds = resolveBounds(this.state, this.lastVisibleBounds);
    if (bounds) this.lastVisibleBounds = bounds;
    const { isAgentPage, paneSize, pointer } = this;
    Object.assign(this.container.style, placePage({ bounds, isAgentPage, paneSize, pointer }));
    if (isAgentPage) this.limitAccess(bounds !== null);
  }

  dispose(): void {
    this.settleReady(null);
    this.container.remove();
  }
}

class WebviewManagerImpl {
  private instances = new Map<string, WebviewInstance>();
  private globalListenersBound = false;
  private focus: FocusKeeper | null = null;
  private pointer = true;
  private paneSize = UNMEASURED_PANE;

  /** Temporarily disable pointer events on every live webview container so
   *  the host can receive pointermove events during a panel-splitter drag.
   *
   *  Electron's <webview> is a guest frame with its own Chromium event
   *  handler — mouse events over the webview are consumed by the guest
   *  page, not bubbled to `document`. react-resizable-panels relies on
   *  document-level pointermove listeners during a drag; once the cursor
   *  crosses into the webview, those listeners stop firing and the drag
   *  freezes (feels "stuck"). Toggling pointer-events: none on the
   *  container makes the webview transparent to input, so events reach
   *  the document and the drag completes. Restore on drag end. Each instance
   *  keeps the flag, so a sync mid-drag (panel size → bounds → sync) or a page
   *  made mid-drag does not trap the drag again. */
  setPointerEventsEnabled(enabled: boolean): void {
    this.pointer = enabled;
    for (const inst of this.instances.values()) inst.setPointer(enabled);
  }

  /** The Browser pane was measured: the pages behind take its size. A collapsed pane has none. */
  setPaneSize(size: Size): void {
    const { width, height } = this.paneSize;
    if (size.width <= 0 || size.height <= 0) return;
    if (size.width === width && size.height === height) return;
    this.paneSize = size;
    for (const inst of this.instances.values()) inst.setPaneSize(size);
  }

  getOrCreate(
    id: string,
    initialUrl: string,
    options?: { isAgentPage?: boolean }
  ): WebviewInstance {
    let inst = this.instances.get(id);
    if (inst) return inst;
    this.ensureGlobalListeners();
    inst = new WebviewInstance(id, initialUrl, {
      isAgentPage: options?.isAgentPage,
      pointer: this.pointer,
      paneSize: this.paneSize,
    });
    this.instances.set(id, inst);
    return inst;
  }

  get(id: string): WebviewInstance | null {
    return this.instances.get(id) ?? null;
  }

  /** The person is in this agent's page, or it is held for them: what they type there is theirs. */
  isPersonHere(id: string): boolean {
    const inst = this.instances.get(id);
    return !!inst && (inst.held || this.isPersonIn(id));
  }

  isPersonIn(id: string): boolean {
    const inst = this.instances.get(id);
    return !!inst && !!this.focus?.isPersonIn(inst.webview);
  }

  /** The person pressed an agent's page. */
  enter(id: string): void {
    const inst = this.instances.get(id);
    if (inst) this.focus?.enter(inst.webview);
  }

  /** The tab whose page has the window's focus. */
  focusedId(): string | undefined {
    return [...this.instances.values()].find(({ webview }) => webview === document.activeElement)
      ?.id;
  }

  private pageOf(element: Element | null): WebviewInstance | undefined {
    return [...this.instances.values()].find((inst) => inst.webview === element);
  }

  /** Navigate a tab's page in place. A tab with no page yet loads its own address when it gets one. */
  navigate(id: string, url: string): void {
    this.instances.get(id)?.navigate(url);
  }

  /** The guest webContents id behind a tab's webview — null before the guest
   *  attaches (getWebContentsId throws until then) or for an unknown tab. */
  webContentsIdOf(id: string): number | null {
    const inst = this.instances.get(id);
    if (!inst) return null;
    try {
      return inst.webview.getWebContentsId();
    } catch {
      return null;
    }
  }

  dispose(id: string): void {
    const inst = this.instances.get(id);
    if (!inst) return;
    inst.dispose();
    this.instances.delete(id);
  }

  disposeAll(): void {
    for (const inst of this.instances.values()) inst.dispose();
    this.instances.clear();
  }

  private ensureGlobalListeners(): void {
    if (this.globalListenersBound) return;
    if (typeof window === "undefined") return;
    this.globalListenersBound = true;
    this.focus = keepFocusWithThePerson({
      isAgentPage: (element) => !!this.pageOf(element)?.isAgentPage,
      isHeld: (element) => !!this.pageOf(element)?.held,
      onPersonIn: (page, isIn) => {
        const id = this.pageOf(page)?.id;
        if (id) void native.agentBrowser.setPersonIn(id, isIn);
      },
    });
    const resyncAll = () => {
      for (const inst of this.instances.values()) inst.place();
    };
    window.addEventListener("focus", resyncAll);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") resyncAll();
    });
  }
}

export const webviewManager = new WebviewManagerImpl();
