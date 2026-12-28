/** The guest-side blank page Electron's <webview> loads before any real
 *  navigation. It's an implementation detail of the embedder, not a
 *  user-facing URL — never show it in the URL bar or tab title. */
export const BLANK_URL = "about:blank";

/** True for URLs that should be treated as "no page loaded yet" in the UI —
 *  empty string or the webview's initial `about:blank`. */
export function isBlankUrl(url: string | null | undefined): boolean {
  return !url || url === BLANK_URL;
}

/** Window-level DOM event that asks the browser URL input to focus + select.
 *  One channel, many triggers: Cmd+L from the guest preload and the "new tab"
 *  button both fire it; the BrowserPanel's single listener handles them all. */
export const FOCUS_URL_BAR_EVENT = "deus:browser:focus-url-bar";

/** Window-level DOM event that toggles browser inspect mode. Fired from both
 *  host chrome shortcuts and guest-page forwarded shortcuts. */
export const TOGGLE_INSPECT_MODE_EVENT = "deus:browser:toggle-inspect-mode";

/** Mobile preview dimensions — a single fixed iPhone-class viewport used when
 *  a tab toggles on mobile view. Not configurable by the user; the goal is
 *  "do my mobile breakpoints fire?", not "pixel-match iPhone 14 Pro". */
export const MOBILE_PREVIEW_WIDTH = 390;
export const MOBILE_PREVIEW_HEIGHT = 852;
export const MOBILE_PREVIEW_DPR = 3;

export interface BrowserTabState {
  id: string;
  /** Display title: auto-derived from URL domain, overridden by webview title events */
  title: string;
  /** Value in URL input bar */
  url: string;
  /** Currently loaded URL in the webview */
  currentUrl: string;
  /** Whether the guest page's own history can navigate back */
  canGoBack: boolean;
  /** Whether the guest page's own history can navigate forward */
  canGoForward: boolean;
  /** Whether the guest page is loading (derived from <webview> did-start /
   *  did-stop-loading events) */
  loading: boolean;
  /** Error message if page load failed */
  error: string | null;
  /** Whether the inspector's page script is loaded */
  inspectScriptLoaded: boolean;
  /** Whether the inspector's page script failed to load (shown as error indicator) */
  inspectScriptFailed: boolean;
  /** Whether element selector mode is active */
  selectorActive: boolean;
  /** Whether DevTools inspector is docked (stolen NSView in main window) */
  devtoolsOpen: boolean;
  /** Mobile preview mode: narrow centered frame + CDP mobile emulation (UA,
   *  touch, DPR). When false, the webview fills the panel and no emulation
   *  is applied — the page sees the panel's actual pixel dimensions. */
  isMobileView: boolean;
  /** True while a later BrowserShow may reuse this tab: until the person navigates it or its page
   *  leaves the origin it showed. */
  agentShown?: boolean;
  /** The chat whose agent opened this tab; absent on a tab of the person's own. */
  ownerSessionId?: string;
}

/** Data emitted when user selects an element in inspect mode */
export interface ElementSelectedEvent {
  type: "element-selected" | "area-selected";
  ref?: string;
  selectionKey?: string;
  /** "local" = own dev server (localhost), "external" = any other website */
  context?: "local" | "external";
  element?: {
    tagName: string;
    id?: string;
    className?: string;
    innerText?: string;
    path: string;
    rect: { top: number; left: number; width: number; height: number };
    /** Context-aware CSS: var() tokens for local, visual props for external */
    styles: Record<string, string>;
    /** Serialized React props — primitives only (variant, size, disabled, etc.) */
    props?: Record<string, string>;
    /** Whitelisted HTML attributes (data-testid, href, type, role, aria-label, etc.) */
    attributes?: Record<string, string>;
    /** Shallow innerHTML capped at 500 chars — shows element structure */
    innerHTML?: string;
  };
  reactComponent?: {
    name: string;
    fileName: string | null;
    lineNumber: number | null;
  };
  bounds?: { x: number; y: number; width: number; height: number };
  url: string;
  timestamp: number;
}

/** Imperative methods exposed by BrowserTab via forwardRef */
export interface BrowserTabHandle {
  navigateToUrl: (url: string) => void;
  /** Native session history back — preserves scroll/form state */
  goBack: () => void;
  /** Native session history forward — preserves scroll/form state */
  goForward: () => void;
  reload: () => void;
  /** Load the inspector's page script. Returns true on success. */
  loadInspectScript: () => Promise<boolean>;
  toggleElementSelector: () => void;
  setElementSelectorActive: (active: boolean) => Promise<void>;
  /** Capture the current page — or a sub-rect of it — as a PNG data URL.
   *  `rect` is in webview-local pixels (same coord space Electron's
   *  `webContents.capturePage` uses). Returns null on failure. */
  captureScreenshot?: (rect?: {
    x: number;
    y: number;
    width: number;
    height: number;
  }) => Promise<string | null>;
  /** Hide or restore the inspect-mode visuals (blue hover border, element
   *  label, custom cursor). Used to capture a clean screenshot of the
   *  selected element without the inspector painting on top. No-op when
   *  inspect mode isn't active or the inspector's page script isn't loaded. */
  setInspectOverlaysVisible?: (visible: boolean) => Promise<void>;
  /** Release the pinned selection border. When `expectedSelectionKey` is
   *  provided, the guest only clears if that same click selection is still
   *  pinned, preventing stale async cleanup from wiping out a newer one. */
  clearInspectSelection?: (expectedSelectionKey?: string) => Promise<void>;
  /** Current screen-space bounds of the webview's page area (accounts for
   *  mobile-view centering + DevTools docking). Returns null if the tab
   *  hasn't been measured yet. Read once at click time — the InspectPrompt
   *  overlay uses it to translate guest-viewport rects into host coords. */
  getWebviewBounds?: () => { x: number; y: number; width: number; height: number } | null;
  /** Open devtools in the tab-owning web contents. */
  openDevtools?: () => Promise<void>;
  /** Close devtools. */
  closeDevtools?: () => Promise<void>;
}

export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** Extract a readable title from a URL (domain or localhost:port) */
export function deriveTitleFromUrl(url: string): string {
  if (isBlankUrl(url)) return "New Tab";
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "localhost") {
      return `localhost${parsed.port ? ":" + parsed.port : ""}`;
    }
    // about:* and other non-http URLs parse but have empty hostnames — fall
    // back to "New Tab" rather than showing a blank title.
    if (!parsed.hostname) return "New Tab";
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return "New Tab";
  }
}

/**
 * Compute the tab state update for a committed `<webview>` navigation. A reload
 * and a step inside the document keep the title the page gave: Chromium sends
 * `page-title-updated` only when the title changes.
 */
export function computeNavigatedTabUpdate(
  current: Pick<BrowserTabState, "currentUrl" | "agentShown">,
  url: string,
  sameDocument = false
): Partial<BrowserTabState> {
  // A dev server that sends `/` to `/login` is still what BrowserShow showed.
  const relinquishOwnership =
    current.agentShown === true &&
    !isBlankUrl(current.currentUrl) &&
    !sameOrigin(current.currentUrl, url);
  return {
    url,
    currentUrl: url,
    ...(sameDocument || current.currentUrl === url ? {} : { title: deriveTitleFromUrl(url) }),
    ...(relinquishOwnership ? { agentShown: false } : {}),
  };
}

/** Create a fresh browser tab with default state. Tab IDs are scoped to a
 *  workspace so they don't collide across workspaces in the WebviewManager
 *  (which keys <webview> instances by tab id). */
export function createBrowserTab(workspaceId?: string | null): BrowserTabState {
  const rand = Math.random().toString(36).slice(2, 6);
  const id = workspaceId
    ? `ws-${workspaceId.slice(0, 8)}-tab-${Date.now()}-${rand}`
    : `browser-tab-${Date.now()}-${rand}`;
  return {
    id,
    title: "New Tab",
    url: "",
    currentUrl: "",
    canGoBack: false,
    canGoForward: false,
    loading: false,
    error: null,
    inspectScriptLoaded: false,
    inspectScriptFailed: false,
    selectorActive: false,
    devtoolsOpen: false,
    isMobileView: false,
  };
}
