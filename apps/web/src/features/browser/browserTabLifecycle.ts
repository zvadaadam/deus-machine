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

/** Load an address in a tab's page, when it has one already. */
export function navigateBrowserTab(tabId: string, url: string): void {
  webviewManager.navigate(tabId, url);
}

/** The Browser tab whose page has the window's focus. */
export function focusedBrowserTab(): string | undefined {
  return webviewManager.focusedId();
}
