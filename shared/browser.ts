/**
 * Shared browser constants.
 *
 * Single source of truth for the in-app browser's Electron session partition —
 * used by the renderer <webview> (webview-manager.ts) and by the main process
 * when injecting imported cookies (browser-cookies.ts). Keeping it here prevents
 * the two from silently drifting, which would land cookies in the wrong session.
 */

/** Persistent partition shared by every in-app Browser tab. */
export const WEBVIEW_PARTITION = "persist:browser";

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isHttpUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * True only for loopback origins (`localhost`, `127.0.0.1`, `[::1]`, `*.localhost`).
 * BrowserShow can open these addresses without waiting for a click.
 */
export function isLoopbackHttpUrl(url: string | undefined): url is string {
  if (!isHttpUrl(url)) return false;
  const host = new URL(url).hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost");
}

const AGENT_TAB_SRC = "about:blank#deus-agent-tab=";

/**
 * The first address of an agent's tab. The window puts the request it answers
 * in the fragment, so the desktop can tell an agent's page from the person's
 * at the one moment a page's preferences can be set: when it attaches. The
 * desktop then loads plain `about:blank`; the fragment never reaches a page.
 */
export function agentTabSrc(requestId: string): string {
  return `${AGENT_TAB_SRC}${requestId}`;
}

/** The request an attaching page's first address names, or null for any other page. */
export function agentTabRequestOf(src: string | undefined): string | null {
  return src?.startsWith(AGENT_TAB_SRC) ? src.slice(AGENT_TAB_SRC.length) : null;
}

/** How long the desktop and the window wait for an agent's tab to be ready before giving the request up. */
export const AGENT_TAB_OPEN_TIMEOUT_MS = 15_000;

export type BrowserGuestShortcut = "reload" | "focus-url-bar" | "toggle-inspect-mode";

/** A Deus Browser-tab shortcut chord (Cmd/Ctrl+R, Cmd/Ctrl+L, Cmd/Ctrl+Shift+D), or null. */
export function browserGuestShortcut(input: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
}): BrowserGuestShortcut | null {
  if (!input.metaKey && !input.ctrlKey) return null;
  const key = input.key.toLowerCase();
  if (input.shiftKey && key === "d") return "toggle-inspect-mode";
  if (key === "r") return "reload";
  if (key === "l") return "focus-url-bar";
  return null;
}
