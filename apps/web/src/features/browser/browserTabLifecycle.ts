/**
 * browserTabLifecycle — narrow lifecycle facade between workspace layout state
 * and the browser feature's DOM/runtime internals.
 *
 * Keeps workspaceLayoutStore free of direct WebviewManager imports and private
 * companion-webview naming conventions (`__devtools`).
 */

import { webviewManager } from "./webview-manager";
import { browserRuntimeActions } from "./store/browserRuntimeStore";

/** Companion <webview> ID suffix for a tab's lazily created docked DevTools host. */
export function devtoolsWebviewId(tabId: string): string {
  return `${tabId}__devtools`;
}

/** Dispose a browser tab's page webview, companion DevTools webview, and ephemeral runtime. */
export function disposeBrowserTab(tabId: string): void {
  webviewManager.dispose(tabId);
  webviewManager.dispose(devtoolsWebviewId(tabId));
  browserRuntimeActions.removeTab(tabId);
}

/**
 * Coordinate a live `BrowserShow` auto-handoff for a browser tab.
 *
 * Returns `true` when an already-mounted guest accepted an in-place guarded
 * navigation (caller waits for `onArmed` before publishing the new URL to
 * persisted state), or `false` when the tab is not mounted yet and has been
 * pre-marked for auto-handoff locking on attach.
 */
export function handoffBrowserTab(
  tabId: string,
  url: string,
  options: { reusedExisting: boolean; onArmed: () => void }
): boolean {
  if (options.reusedExisting && webviewManager.get(tabId)) {
    webviewManager.navigate(tabId, url, {
      autoHandoff: true,
      onArmed: options.onArmed,
    });
    return true;
  }
  webviewManager.markAutoHandoff(tabId);
  return false;
}
