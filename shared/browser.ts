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
 * Live BrowserShow auto-open and unclicked auto-handoff redirects are restricted
 * to loopback because `persist:browser` holds imported cookies.
 */
export function isLoopbackHttpUrl(url: string | undefined): url is string {
  if (!isHttpUrl(url)) return false;
  const host = new URL(url).hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost");
}
