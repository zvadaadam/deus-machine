/**
 * Preload Script — Main Window
 *
 * Exposes a typed API to the renderer via contextBridge.
 * This is the ONLY way the renderer communicates with the main process.
 *
 * Security: contextIsolation=true, nodeIntegration=false, sandboxed (so this
 * builds to one CommonJS file that requires only `electron`).
 * The renderer has zero direct access to Node.js or Electron APIs.
 *
 * The generic invoke/on bridge is guarded by an allowlist so the renderer
 * cannot call arbitrary ipcMain handlers — only the channels listed below.
 */

import { contextBridge, ipcRenderer } from "electron";
import type { UpdateCheckResult, UpdateState } from "../../../shared/types/updates";

// ---------------------------------------------------------------------------
// IPC channel allowlists — ONLY these channels may be used via the generic
// invoke/on bridge. Every channel MUST have a registered ipcMain.handle()
// or ipcMain.on() in the main process. Update these sets when adding new IPC.
// ---------------------------------------------------------------------------

const ALLOWED_INVOKE_CHANNELS = new Set([
  // Window visibility / onboarding
  "show_main_window",
  "take_workspace_link",
  "enter_onboarding_mode",
  "exit_onboarding_mode",

  // CLI / environment checks
  "get_installed_apps",
  "open_in_app",

  // Browser <webview> — only pieces that must run on the main side.
  //   - Emulation: needs `webContents.debugger.attach` + CDP commands.
  //   - DevTools: the renderer-side <webview>.openDevTools() has no mode
  //     parameter; opening docked requires webContents.openDevTools({mode}).
  "browser_webview_emulation_set",
  "browser_webview_emulation_clear",
  "browser_webview_devtools_open",
  "browser_webview_devtools_close",

  // The window hosts a local chat's browser tabs.
  "agent_browser_ready",
  "agent_browser_tab_ready",
  "agent_browser_tab_failed",
  "agent_browser_set_held",
  "agent_browser_set_person_in",

  // Connect browser — inject decrypted cookies from a real profile into the
  // persist:browser session. Read/decrypt happens in the backend; only the
  // native session write lives on the main side. Clear wipes that session.
  "browser_import_cookies",
  "browser_clear_session",
  "browser_clear_origin_data",

  // Interactive artifacts — process-isolated `deus-artifact://` pages + region capture
  "artifact_set_page",
  "artifact_release_page",
  "artifact_capture_region",

  // Native operations (called via generic invoke from platform layer)
  "native:pickFolder",
  "native:setZoom",
  "native:homeDir",
  "native:openExternal",
  "native:openPath",
  "native:revealInFinder",
]);

const ALLOWED_EVENT_CHANNELS = new Set([
  // Backend lifecycle
  "backend:port-changed",
  "workspace-link:available",

  // Browser — popups and the agent's tab requests.
  "browser:new-tab-requested",
  "agent-browser:open-tab",
  "agent-browser:close-tab",
  "agent-browser:link-closed",
  "agent-browser:tab-used",
  "agent-browser:pointer",
  "agent-browser:person-in",
]);

// Both the named methods (including sign-in) and the generic bridge come
// through here. Show the sentence main threw, without Electron's IPC prefix.
async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  try {
    return await ipcRenderer.invoke(channel, ...args);
  } catch (error) {
    if (error instanceof Error) {
      error.message = error.message.replace(
        /^Error invoking remote method '[^']+': (?:Error: )?/,
        ""
      );
    }
    throw error;
  }
}

const electronAPI = {
  // ---------------------------------------------------------------------------
  // Backend connection info (renderer needs this to connect WebSocket)
  // ---------------------------------------------------------------------------

  getBackendPort: (): Promise<number> => invoke("native:getBackendPort"),

  // ---------------------------------------------------------------------------
  // Native OS operations
  // ---------------------------------------------------------------------------

  confirm: (message: string, detail?: string): Promise<boolean> =>
    invoke("native:confirm", { message, detail }),
  openExternal: (url: string): Promise<void> => invoke("native:openExternal", { url }),

  // ---------------------------------------------------------------------------
  // Window state
  // ---------------------------------------------------------------------------

  isFullscreen: (): Promise<boolean> => invoke("native:isFullscreen"),

  // ---------------------------------------------------------------------------
  // Auto-update
  // ---------------------------------------------------------------------------

  checkForUpdates: (): Promise<UpdateCheckResult> => invoke("update:check"),
  installUpdate: (): Promise<void> => invoke("update:install"),
  getUpdateState: (): Promise<UpdateState> => invoke("update:getState"),
  onUpdateState: (callback: (state: UpdateState) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, state: UpdateState): void => callback(state);
    ipcRenderer.on("update:state", listener);
    return () => ipcRenderer.removeListener("update:state", listener);
  },

  // ---------------------------------------------------------------------------
  // Deus Cloud account
  // ---------------------------------------------------------------------------

  getDeusCloudSession: (): Promise<unknown> => invoke("deus_cloud:get_session"),
  startDeusCloudLogin: (): Promise<unknown> => invoke("deus_cloud:start_login"),
  cancelDeusCloudLogin: (): Promise<void> => invoke("deus_cloud:cancel_login"),
  signOutDeusCloud: (): Promise<unknown> => invoke("deus_cloud:sign_out"),
  retryDeusCloudProvision: (): Promise<unknown> => invoke("deus_cloud:retry_provision"),
  onDeusCloudAuthChanged: (callback: (session: unknown) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, session: unknown): void => callback(session);
    ipcRenderer.on("deus_cloud:changed", listener);
    return () => ipcRenderer.removeListener("deus_cloud:changed", listener);
  },
  onDeusCloudLoginUrl: (callback: (url: string | null) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, url: string | null): void => callback(url);
    ipcRenderer.on("deus_cloud:login_url", listener);
    return () => ipcRenderer.removeListener("deus_cloud:login_url", listener);
  },

  // ---------------------------------------------------------------------------
  // App info
  // ---------------------------------------------------------------------------

  getAppVersion: (): Promise<string> => invoke("native:getAppVersion"),

  // ---------------------------------------------------------------------------
  // Generic IPC bridge — guarded by allowlist to prevent the renderer from
  // calling arbitrary ipcMain handlers. Only channels listed in
  // ALLOWED_INVOKE_CHANNELS / ALLOWED_EVENT_CHANNELS are permitted.
  // ---------------------------------------------------------------------------

  invoke: (channel: string, args?: unknown): Promise<unknown> => {
    if (!ALLOWED_INVOKE_CHANNELS.has(channel)) {
      return Promise.reject(new Error(`IPC invoke channel "${channel}" is not allowed`));
    }
    return invoke(channel, args);
  },
  on: (event: string, callback: (...args: unknown[]) => void): (() => void) => {
    if (!ALLOWED_EVENT_CHANNELS.has(event)) {
      console.warn(`[preload] Event channel "${event}" is not allowed`);
      return () => {};
    }
    const listener = (_e: Electron.IpcRendererEvent, ...args: unknown[]): void => callback(...args);
    ipcRenderer.on(event, listener);
    return () => ipcRenderer.removeListener(event, listener);
  },

  // ---------------------------------------------------------------------------
  // Fullscreen state (main process sends this on enter/leave-full-screen)
  // ---------------------------------------------------------------------------

  onFullscreenChange: (callback: (payload: { isFullscreen: boolean }) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: { isFullscreen: boolean }): void =>
      callback(payload);
    ipcRenderer.on("fullscreen-change", listener);
    return () => ipcRenderer.removeListener("fullscreen-change", listener);
  },
};

contextBridge.exposeInMainWorld("electronAPI", electronAPI);
