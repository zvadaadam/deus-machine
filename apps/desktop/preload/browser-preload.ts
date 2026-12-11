/**
 * Guest-page preload — attached to every <webview> via `will-attach-webview`.
 *
 * Responsibilities are intentionally narrow; the host <webview> DOM events
 * (`console-message`, `did-navigate`, `page-title-updated`, `did-fail-load`,
 * `did-start-loading`, …) already give the renderer everything it needs, so
 * we do NOT mirror those over IPC. What remains are:
 *   1. Keyboard-shortcut routing (Cmd+R reload, Cmd+L focus URL bar,
 *      Cmd+Shift+D toggle inspect mode).
 *   2. Forwarding inspect-mode selection events posted by the page-world
 *      inspector script back to the host via `ipcRenderer.sendToHost`.
 *
 * Both travel via `ipcRenderer.sendToHost(...)`, which delivers directly to
 * the host webContents as an `ipc-message` DOM event on the <webview> element
 * with no main-process hop and no renderer polling loop.
 */

import { ipcRenderer } from "electron";

// -----------------------------------------------------------------------------
// Keyboard shortcut routing — Cmd/Ctrl+R reload, Cmd/Ctrl+L focus URL bar,
// Cmd/Ctrl+Shift+D toggles inspect mode.
// Forwarded to the HOST webContents via sendToHost (no main process hop).
// -----------------------------------------------------------------------------

export type BrowserGuestShortcut = "reload" | "focus-url-bar" | "toggle-inspect-mode";

window.addEventListener(
  "keydown",
  (e: KeyboardEvent) => {
    if (e.repeat) return;
    const meta = e.metaKey || e.ctrlKey;
    if (!meta) return;
    let shortcut: BrowserGuestShortcut | null = null;
    const key = e.key.toLowerCase();
    if (e.shiftKey && key === "d") shortcut = "toggle-inspect-mode";
    else if (key === "r") shortcut = "reload";
    else if (key === "l") shortcut = "focus-url-bar";
    if (!shortcut) return;
    e.preventDefault();
    e.stopPropagation();
    ipcRenderer.sendToHost("shortcut", shortcut);
  },
  true // capture — intercept before page handlers
);

// -----------------------------------------------------------------------------
// Inspect-mode push bridge — forwards tagged events from the lazily injected
// page-world inspector (`inspect-mode.js`) to the host `<webview>` element.
// The host ignores these messages whenever inspect mode is inactive.
// -----------------------------------------------------------------------------

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window) return;
  const payload = event.data as {
    __deusInspectEvent?: unknown;
    type?: unknown;
    data?: unknown;
  } | null;
  if (!payload || payload.__deusInspectEvent !== true) return;
  if (payload.type !== "element-event" && payload.type !== "selection-mode") return;
  if (typeof payload.data !== "object" || payload.data === null) return;
  ipcRenderer.sendToHost("inspect", { type: payload.type, data: payload.data });
});
