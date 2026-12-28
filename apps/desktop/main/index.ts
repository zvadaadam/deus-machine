/**
 * Electron Main Process — Thin Shell
 *
 * Responsibilities:
 * - Window lifecycle (create, show, close)
 * - Backend child process management
 * - IPC handler registration
 * - Auto-updater setup
 * - Shell environment sync (macOS PATH fix)
 *
 * Business logic stays in the backend (which runs the agent engine) — the main
 * process is purely a desktop shell that spawns it and bridges native OS features.
 */

import {
  app,
  BrowserWindow,
  ipcMain,
  session,
  shell,
  type IpcMainInvokeEvent,
  type Session,
} from "electron";
import { mkdirSync } from "node:fs";
import { join } from "path";
import { homedir } from "os";
import { is } from "@electron-toolkit/utils";
import { spawnBackend, stopBackend } from "./backend-process";
import { startAgentBrowserBridge, type AgentBrowserBridge } from "./agent-browser-bridge";
import { AgentBrowserTabs } from "./agent-browser-tabs";
import {
  databaseRecoveryMessage,
  datedBackupPath,
  OutdatedDatabaseError,
  startFresh,
} from "./database-recovery";
import {
  APP_URL,
  originOf,
  registerAppScheme,
  rendererOrigin,
  serveRenderer,
} from "./app-protocol";
import {
  ArtifactPages,
  guardArtifactFrames,
  guardArtifactRequests,
  registerArtifactIpcHandlers,
  registerArtifactProtocol,
} from "./artifact-protocol";
import { registerNativeHandlers } from "./native-handlers";
import { limitPermissions } from "./permissions";
import { registerWorkspaceLinks } from "./workspace-links";
import { agentTabRequestOf, isHttpUrl, WEBVIEW_PARTITION } from "../../../shared/browser";
import { registerBrowserEmulationHandlers } from "./browser-emulation";
import { registerBrowserCookieHandlers } from "./browser-cookies";
import { registerUpdateHandlers, setupAutoUpdater } from "./auto-updater";
import { syncShellEnvironment } from "./shell-env";
import { setupAppMenu } from "./app-menu";
import { setupTray, destroyTray, setTrayStatus } from "./tray";
import { ensureInstalledInApplications } from "./install-preflight";
import { configurePackagedMainRuntimeEnv } from "./runtime-env";
import { getStoredDeusCloudSessionToken, registerDeusCloudAuthHandlers } from "./deus-cloud-auth";
import { resolveDeusCloudUrl } from "./deus-cloud-auth-contract";
import {
  getBackendAuthToken,
  provisionAtStartup,
  stopCloudProvisioning,
} from "./deus-cloud-provision";
import { startWakeRecovery, stopWakeRecovery } from "./wake-recovery";
import {
  formatStartupFailureDetail,
  getMainLogPath,
  initMainProcessLogging,
  logMainProcess,
} from "./startup-diagnostics";
import { DatabaseInUseError, resolveDefaultDataDir } from "../../../shared/runtime";

// ---------------------------------------------------------------------------
// Single Instance Lock
// ---------------------------------------------------------------------------

// Electron uses its name for macOS Keychain storage. Each ad hoc signed dev
// binary needs its own item before ready, including after an Electron upgrade.
if (process.platform === "darwin" && !app.isPackaged) {
  app.setName(`Deus Dev ${process.versions.electron}`);
}

// DEUS_USER_DATA_DIR isolates a whole app instance (dev parallel instances,
// e2e runs) WITHOUT overriding HOME — a HOME override breaks macOS Keychain
// resolution and with it safeStorage, which the credential vault requires.
const userDataOverride = process.env.DEUS_USER_DATA_DIR;
const devRoot = app.isPackaged || userDataOverride ? undefined : app.getAppPath();
const canonicalUserDataPath =
  userDataOverride ||
  resolveDefaultDataDir({
    platform: process.platform,
    homeDir: process.env.HOME || homedir(),
    xdgDataHome: process.env.XDG_DATA_HOME,
    devRoot,
  });
if (devRoot) mkdirSync(canonicalUserDataPath, { recursive: true });
app.setPath("userData", canonicalUserDataPath);

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// The window loads from app://deus (app-protocol.ts); the scheme must be
// registered before `ready`. No remote-debugging port is opened: it would let
// any process on this computer drive the window. The agent link serves only
// the browser tabs of the chat in its signed address.
registerAppScheme();

// Every renderer runs in Chromium's sandbox: the window, and each Browser tab
// guest. Their preloads are single CommonJS files that require only `electron`.
app.enableSandbox();

let mainWindow: BrowserWindow | null = null;
let browserLink: AgentBrowserBridge | undefined;
let agentTabs: AgentBrowserTabs;
const artifactPages = new ArtifactPages();

// The window's origin: Vite's in dev, app://deus otherwise (the one the
// backend was told to trust, backend-process.ts).
const devRendererUrl = is.dev ? process.env.ELECTRON_RENDERER_URL : undefined;
const windowOrigin = rendererOrigin({
  isDev: is.dev,
  rendererUrl: devRendererUrl,
});

/** The window's own page: not a Browser-tab guest, nor a frame inside the window. */
function fromWindow(event: IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  return (
    event.sender === mainWindow?.webContents &&
    frame?.parent === null &&
    originOf(frame.url) === windowOrigin
  );
}

// Every handler answers only the window's page, whichever file registers it.
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) =>
  handle(channel, (event, ...args) => {
    if (!fromWindow(event)) throw new Error(`"${channel}" answers only the app's window`);
    return listener(event, ...args);
  });

registerWorkspaceLinks(() => mainWindow);

let quitState: "running" | "stopping" | "stopped" = "running";

// ---------------------------------------------------------------------------
// Window Creation
// ---------------------------------------------------------------------------

async function createWindow(link: AgentBrowserBridge, browserSession: Session): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    show: false,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: { x: 16, y: 18 },
    backgroundColor: "#0e0e10",
    // Vibrancy is set dynamically via IPC after onboarding completes.
    // No transparent:true — the CSS overlay handles the dark onboarding canvas,
    // and vibrancy works without native transparency.
    ...(process.platform === "linux"
      ? { icon: join(__dirname, "../../resources/icons/icon.png") }
      : {}),
    webPreferences: {
      preload: join(__dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true, // the Browser tab renders guest pages in <webview>
    },
  });

  agentTabs = new AgentBrowserTabs(mainWindow.webContents, link, browserSession, logMainProcess);
  limitPermissions(browserSession, { unattended: agentTabs.unattended });
  registerBrowserEmulationHandlers(agentTabs.owns);

  // Attach the guest-page preload whenever a <webview> element is mounted.
  // The <webview> tag itself sets `partition` so all tabs share the
  // `persist:browser` cookie jar; here we force-set the preload + isolation
  // + strip any renderer-supplied params that could weaken the sandbox.
  //
  // SECURITY: renderer can set arbitrary webview attributes at attach time
  // (including `src`, `nodeintegration`, `webpreferences`). We:
  //   1. Override webPreferences with our hardened values (can't be opted out).
  //   2. Validate `params.src` against http/https/about only — matches the
  //      `setWindowOpenHandler` scheme allowlist below so attach-time and
  //      runtime boundaries are consistent.
  //   3. Strip disallowed guest-supplied webview attributes from params.
  const ALLOWED_WEBVIEW_PARAM_KEYS = new Set(["src", "partition"]);
  mainWindow.webContents.on("will-attach-webview", (_event, webPreferences, params) => {
    webPreferences.preload = join(__dirname, "../preload/browser-preload.cjs");
    // One session for every guest, the one whose permissions are limited
    // (permissions.ts), whatever partition the page asked for.
    webPreferences.partition = WEBVIEW_PARTITION;
    webPreferences.contextIsolation = true;
    webPreferences.nodeIntegration = false;

    // Validate src scheme. Unparseable / disallowed schemes fall back to
    // about:blank rather than killing the attach — the guest still mounts,
    // the renderer can then navigate via its URL bar.
    const src = typeof params.src === "string" ? params.src : "";
    // An alert or confirm in an agent's guest would put a native sheet over
    // the whole window. The marker is for attach only, even after a timeout.
    const requestId = agentTabRequestOf(src);
    webPreferences.disableDialogs = requestId !== null && agentTabs.waitingOn(requestId);
    if (requestId !== null) {
      params.src = "about:blank";
    } else if (src) {
      try {
        const { protocol } = new URL(src);
        if (protocol !== "http:" && protocol !== "https:" && protocol !== "about:") {
          params.src = "about:blank";
        }
      } catch {
        params.src = "about:blank";
      }
    }

    // Drop any webview attributes the renderer set that aren't on the
    // allowlist — renderer should not be able to flip nodeIntegration,
    // enableRemoteModule, or swap our preload via params.
    for (const key of Object.keys(params)) {
      if (!ALLOWED_WEBVIEW_PARAM_KEYS.has(key)) {
        delete (params as Record<string, unknown>)[key];
      }
    }
  });

  // Keep popups in-app: when a guest calls window.open() or follows a
  // `target="_blank"` link (common for OAuth redirects), forward the URL to
  // the renderer which will open it as a new browser tab. Returning
  // `{ action: "deny" }` stops Electron from spawning a standalone window.
  //
  // SECURITY: restrict forwarded URLs to http/https. `data:`, `javascript:`,
  // `file:`, and `chrome:` schemes could be used to inject arbitrary code
  // into the `persist:browser` partition, which is shared across tabs and
  // inherits cookies from every legitimate site. Any non-http(s) scheme is
  // silently dropped; the renderer never sees it, no new tab is spawned.
  mainWindow.webContents.on("did-attach-webview", (_event, guestContents) => {
    guestContents.setWindowOpenHandler(({ url, disposition }) => {
      if (!isHttpUrl(url)) return { action: "deny" };
      if (agentTabs.owns(guestContents)) {
        void agentTabs.openPopup(guestContents, url);
      } else {
        mainWindow?.webContents.send("browser:new-tab-requested", {
          url,
          disposition,
          sourceWebContentsId: guestContents.id,
        });
      }
      return { action: "deny" };
    });
  });

  // Show window once renderer is ready (avoids white flash)
  mainWindow.on("ready-to-show", () => {
    // Window starts hidden — the renderer calls show_main_window after
    // settings/onboarding state is determined.
    // Safety net: force-show after 3s if the renderer hasn't called show_main_window.
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
        console.log("[main] Safety net: force-showing window after 3s timeout");
        mainWindow.show();
      }
    }, 3000);
  });

  // Open DevTools in development
  if (is.dev) {
    mainWindow.webContents.openDevTools({ mode: "detach" });
  }

  // Forward renderer console to main process stdout (dev only — avoid leaking PII in prod logs)
  if (!app.isPackaged) {
    mainWindow.webContents.on("console-message", ({ level, message, lineNumber, sourceId }) => {
      const prefix =
        level === "warning"
          ? "[renderer:warn]"
          : level === "error"
            ? "[renderer:error]"
            : "[renderer]";
      const source = sourceId ? ` (${sourceId.split("/").pop()}:${lineNumber})` : "";
      console.log(`${prefix} ${message}${source}`);
    });
  }

  // External links open in system browser (only allow http/https)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        shell.openExternal(url);
      }
    } catch {
      // Ignore malformed URLs
    }
    return { action: "deny" };
  });

  // Block top-level navigation to external URLs (security: prevent redirect hijacks)
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (originOf(url) === windowOrigin) return; // allow app navigation
    event.preventDefault();
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        shell.openExternal(url);
      }
    } catch {
      /* ignore malformed */
    }
  });

  // Block navigations inside process-isolated `deus-artifact://` frames.
  guardArtifactFrames(mainWindow.webContents);

  // A closed window is gone for good: nothing may act on it afterwards.
  mainWindow.on("closed", () => {
    artifactPages.clear();
    mainWindow = null;
  });

  // Track fullscreen state for CSS selectors (.fullscreen)
  mainWindow.on("enter-full-screen", () => {
    mainWindow?.webContents.send("fullscreen-change", { isFullscreen: true });
  });
  mainWindow.on("leave-full-screen", () => {
    mainWindow?.webContents.send("fullscreen-change", { isFullscreen: false });
  });

  // Dev: load Vite dev server. Prod: the built files, at app://deus.
  if (devRendererUrl) {
    mainWindow.loadURL(devRendererUrl);
  } else {
    serveRenderer(join(__dirname, "../renderer"));
    mainWindow.loadURL(APP_URL);
  }
}

// ---------------------------------------------------------------------------
// App Lifecycle
// ---------------------------------------------------------------------------

app.whenReady().then(async () => {
  initMainProcessLogging();
  logMainProcess("[main] App ready, starting initialization...");
  logMainProcess("[main] __dirname: " + __dirname);
  configurePackagedMainRuntimeEnv({
    isPackaged: app.isPackaged,
    platform: process.platform,
    resourcesPath: process.resourcesPath,
  });

  if (await ensureInstalledInApplications()) {
    return;
  }

  // Set up the native app menu (File, Edit, View, Window, Help)
  setupAppMenu();
  // Dev-only: mirror terminal PATH when Electron is launched outside a shell.
  // Packaged, main keeps the bundled bin folder and the system folders; the
  // backend's engine adds the login shell's PATH after them for agents and terminals.
  if (process.platform === "darwin" && !app.isPackaged) {
    try {
      await syncShellEnvironment();
    } catch (err) {
      logMainProcess(
        "[main] syncShellEnvironment failed: " + (err instanceof Error ? err.message : String(err))
      );
    }
  }

  // Spawn runtime children as child processes
  logMainProcess("[main] Spawning runtime stack...");
  try {
    // The window signals readiness after it can answer tab requests.
    const link = await startAgentBrowserBridge({
      secret: getBackendAuthToken,
      tabsOf: (chat) => agentTabs.forChat(chat),
      log: logMainProcess,
    });
    if (quitState !== "running") {
      link.server.close();
      return;
    }
    browserLink = link;

    // The device key deliberately does NOT ride the spawn env. Exporting it
    // there put a copy in a place the desktop cannot retract: sign-out clears
    // the vault and pushes an explicit null, but the backend's documented
    // null-falls-back-to-env rule then resurrected the revoked key until a
    // restart — and every backend descendant (setup scripts, agent CLIs)
    // inherited it. provisionAtStartup pushes credentials over
    // the runtime route immediately below, which is retractable by design.
    const { port: backendPort } = await spawnBackend({
      agentBrowserPort: link.port,
      // The tray follows whichever backend is current (each restart has a new port).
      onReady: () => setTrayStatus("running"),
      onStdoutLine: (source, line) => {
        logMainProcess(`[${source}] ${line}`);
      },
      onStderrLine: (source, line) => {
        logMainProcess(`[${source}:stderr] ${line}`);
      },
      onExit: (source, code, signal) => {
        link.disconnect();
        logMainProcess(`[${source}] Exited with code=${code} signal=${signal}`);
        setTrayStatus("offline");
      },
    });
    logMainProcess("[main] Backend started on port: " + backendPort);

    // Expose backend connection info so IPC handlers can return it to renderer
    process.env.DEUS_BACKEND_PORT = String(backendPort);

    provisionAtStartup(getStoredDeusCloudSessionToken, resolveDeusCloudUrl());
    startWakeRecovery();

    // System tray icon with backend health status
    setupTray();
  } catch (err) {
    logMainProcess(
      "[main] Backend spawn FAILED: " + (err instanceof Error ? err.message : String(err))
    );
    // A Quit while the backend was starting stopped it; that is not a failure.
    if (quitState !== "running") return;
    const { dialog } = await import("electron");
    const database = err instanceof OutdatedDatabaseError ? err.databasePath : undefined;
    const backup = database && datedBackupPath(database);
    const { response } = await dialog.showMessageBox({
      type: "error",
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      ...(backup
        ? databaseRecoveryMessage(backup, devRendererUrl)
        : {
            message:
              err instanceof DatabaseInUseError
                ? "Quit the other Deus app or stop “deus start”, then open Deus again."
                : "Failed to Start",
            detail: formatStartupFailureDetail(err),
            buttons: ["Show Logs", "OK"],
          }),
    });
    if (response === 0) {
      shell.showItemInFolder(getMainLogPath());
    } else if (response === 2 && database && backup) {
      try {
        startFresh(database, backup, devRendererUrl);
      } catch (error) {
        dialog.showErrorBox(
          "Couldn't start fresh",
          error instanceof Error ? error.message : String(error)
        );
      }
    }
    app.quit();
    return;
  }

  // Register IPC handlers before window creation so they're ready immediately
  registerNativeHandlers();
  registerDeusCloudAuthHandlers();
  registerBrowserCookieHandlers();
  registerUpdateHandlers(quitAfterStopping);
  registerArtifactProtocol(artifactPages);
  guardArtifactRequests(windowOrigin, ({ url, reason }) => {
    logMainProcess(`[artifacts] blocked ${url} (${reason})`);
  });
  registerArtifactIpcHandlers(artifactPages);

  limitPermissions(session.defaultSession, { windowOrigin });
  const browserSession = session.fromPartition(WEBVIEW_PARTITION);

  logMainProcess("[main] Creating window...");
  await createWindow(browserLink, browserSession);
  logMainProcess("[main] Window created");

  // Dev mode: swap dock icon so it's visually distinct from the production app
  if (is.dev && process.platform === "darwin") {
    try {
      const { nativeImage } = await import("electron");
      const devIconPath = join(__dirname, "../../resources/icons/icon-dev.png");
      const devIcon = nativeImage.createFromPath(devIconPath);
      if (!devIcon.isEmpty()) {
        app.dock?.setIcon(devIcon);
        logMainProcess("[main] Dev dock icon set (orange dot)");
      }
    } catch (err) {
      logMainProcess(
        "[main] Failed to set dev dock icon: " + (err instanceof Error ? err.message : String(err))
      );
    }
  }

  if (!is.dev) {
    if (mainWindow && !mainWindow.isDestroyed()) setupAutoUpdater(mainWindow);
  }
});

// Quit when all windows are closed (all platforms including macOS)
app.on("window-all-closed", () => {
  app.quit();
});

function quitAfterStopping(quit: () => void): void {
  if (quitState !== "running") return;
  quitState = "stopping";
  browserLink?.setReady(false);
  browserLink?.server.close();
  stopWakeRecovery();
  stopCloudProvisioning();
  destroyTray();
  // Keep the parent and its log pipes alive until the backend has closed
  // its agent process, terminals, and database. The first Quit or successful update
  // owns the final action; repeated requests cannot start another shutdown.
  void stopBackend().finally(() => {
    quitState = "stopped";
    quit();
  });
}

app.on("before-quit", (event) => {
  if (quitState === "stopped") return;
  event.preventDefault();
  quitAfterStopping(() => app.quit());
});
