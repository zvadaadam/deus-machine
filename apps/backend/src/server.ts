import { pruneBoardAttachments } from "./services/boards/attachments";
import { pruneArtifactSnapshots } from "./services/artifacts";
import { initDatabase, closeDatabase, DB_PATH } from "./lib/database";
import * as Sentry from "@sentry/node";
import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { stopProcessGroups } from "@shared/lib/process-groups";
import { allowAgentlessForEnv } from "@shared/lib/child-env";
import { beforeBreadcrumb, beforeSendBackend } from "@shared/lib/sentry-filters";
import {
  closeAll as closeAllWsConnections,
  onDeviceConnectionsChange,
} from "./services/ws.service";
import { syncKeepAwake } from "./services/keep-awake.service";
import { notifyDevicesChanged } from "./services/remote-auth.service";
import { reconcileRelay, disconnectFromRelay } from "./services/relay.service";
import { flushRelayLog } from "./services/relay-log";
import {
  closeAllLocalPreviews,
  setLocalPreviewChangeListener,
  setPreviewBlockedBackendPort,
} from "./services/preview";
import { sessionTools } from "./services/session-tools";
import {
  restoreCoordinatorReports,
  turnWatch as coordinatorWatch,
} from "./services/boards/coordinator-wake";
import { botSettings, startBots, turnWatch as botWatch } from "./services/bots";
import { watchAll } from "./services/agent/chat-turn";
import * as agentService from "./services/agent";
import { closeAllTerminals } from "./services/terminals.service";
import { deviceHub } from "./services/device-hub";
import { pruneWorkspaceSimulators } from "./services/device-hub/simulator-cleanup";
import { deviceUseWatch } from "./services/device-use";
import { destroyAllWatchers } from "./services/fs-watcher.service";
import { invalidate } from "./services/query-engine";
import {
  setIgnoredLocalPort,
  setRefreshListener as setLocalServerRefreshListener,
  startBackgroundRefresh as startLocalServerDiscovery,
  stopBackgroundRefresh as stopLocalServerDiscovery,
} from "./services/local-servers.service";
import { initAutomations } from "./services/automations";
import { refreshCloudOrganizations } from "./services/cloud-settings.service";
import { forgetUnusedAssistants } from "./services/assistants";
import { configureLocalApps, stopLocalApps } from "./services/assistants/local-apps";
import { startIntegrations } from "./services/integrations";
import { excludeExistingWorkspaceContext } from "./services/workspace-checkout";
import { failInterruptedWorkspaces } from "./services/workspace-init.service";
import { deleteEmptyUnnamedProjects } from "./services/workspace-lifecycle";
import { initBrowserLink } from "./services/agent-browser";
import { stopWhenStdinEnds } from "./lib/parent-stdin";

// Initialize Sentry before anything else.
// DSN is a public, write-only ingest token — safe to hardcode.
Sentry.init({
  dsn: "https://7d01f9d51458e372a7e6f48649842653@o4510970844020736.ingest.us.sentry.io/4510971283898368",
  // Only production builds report, as in the web app. Dev and test backends stay silent.
  enabled: process.env.NODE_ENV === "production",
  environment: process.env.NODE_ENV === "production" ? "production" : "development",
  sendDefaultPii: false,
  // The name is the computer's, which is often its owner's.
  includeServerName: false,
  integrations: [
    // An incoming request can hold a local file path, a sign-in's query or a pairing code.
    Sentry.requestDataIntegration({
      include: { cookies: false, data: false, headers: false, query_string: false, url: false },
    }),
  ],
  beforeBreadcrumb,
  beforeSend: beforeSendBackend,
  initialScope: { tags: { process: "backend" } },
});

/**
 * Deus Backend Server
 *
 * Handles workspace CRUD, sessions, repos and config.
 * Runs the agent engine (@zvada/agent-server) in this process.
 */

// Initialize database
const db = initDatabase();
void deviceHub.initializeSetup();
// Assistants unused for a month are forgotten (also whenever the list is read).
forgetUnusedAssistants();
deleteEmptyUnnamedProjects();
void pruneWorkspaceSimulators(deviceHub.simulators.observe);
pruneBoardAttachments();
pruneArtifactSnapshots();
void excludeExistingWorkspaceContext();

// Workspaces the previous process was still starting when it stopped.
void failInterruptedWorkspaces()
  .then((count) => {
    if (count) console.log(`[server] ${count} interrupted workspace start(s) failed`);
  })
  .catch((err) => console.warn("[server] Workspace recovery failed:", err));

// Backfill git_origin_url for repos added before we tracked origin URLs.
// Runs in the background at startup and publishes any origins it finds.
async function backfillGitOriginUrls(): Promise<void> {
  const { getGitRemoteUrl } = await import("./lib/git-remotes");

  try {
    const nullUrlRepos = db
      // A project with no folder here has nothing for git to read.
      .prepare(
        "SELECT id, root_path FROM repositories WHERE git_origin_url IS NULL AND root_path IS NOT NULL"
      )
      .all() as { id: string; root_path: string }[];
    if (nullUrlRepos.length === 0) return;

    let updated = 0;
    // Process in batches of 5 to cap concurrent git subprocesses
    const BATCH_SIZE = 5;
    for (let i = 0; i < nullUrlRepos.length; i += BATCH_SIZE) {
      const batch = nullUrlRepos.slice(i, i + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map(async (repo) => {
          const url = await getGitRemoteUrl(repo.root_path);
          if (url) {
            db.prepare("UPDATE repositories SET git_origin_url = ? WHERE id = ?").run(url, repo.id);
            return true;
          }
          return false;
        })
      );
      updated += results.filter((r) => r.status === "fulfilled" && r.value).length;
    }

    // Push fresh data to WS subscribers so sidebar shows GitHub icons immediately
    if (updated > 0) {
      invalidate(["workspaces", "repos"]);
    }
  } catch {
    // Backfill failed — not critical, icons will appear after next workspace creation
  }
}
void backfillGitOriginUrls();

// Create Hono app + WebSocket injector
const { app, injectWebSocket } = createApp();

// Global variable to store actual port (used by health endpoint)
let actualServerPort: number | null = null;

export function getServerPort() {
  return actualServerPort;
}

// Start server with dynamic port allocation
const PORT = process.env.PORT ? parseInt(process.env.PORT) : 0;
const allowAgentless = allowAgentlessForEnv();

async function onListening(port: number): Promise<void> {
  actualServerPort = port;
  setPreviewBlockedBackendPort(port);
  setIgnoredLocalPort(port);
  // Customize: app sign-ins return here, and agents reach apps through its app proxy.
  void startIntegrations(port);

  // Desktop window's agent-browser bridge (when DEUS_AGENT_BROWSER_PORT + spawn token are present).
  await initBrowserLink();

  await agentService.init({
    agentless: allowAgentless,
    sessionTools,
    settings: botSettings,
    turnWatch: watchAll(coordinatorWatch, botWatch, deviceUseWatch, deviceHub.simulators),
  });
  // After interrupted chats are settled: chats still owed their bots' answers get them.
  restoreCoordinatorReports();
  startBots();
  await configureLocalApps();

  // CRITICAL: Machine-readable port output for Electron main process and dev.
  // Emitted after the engine starts so launchers see a fully wired runtime.
  console.log(`[BACKEND_PORT]${port}`);

  console.log("\nDeus Backend Server");
  console.log(`API Server: http://0.0.0.0:${port}`);
  console.log(`Database: ${DB_PATH}`);
  console.log("Server ready!\n");

  // Waits for the desktop's account session when it is not handed over yet.
  reconcileRelay();
  // A connected device can keep the Mac awake (the desktop holds the blocker).
  onDeviceConnectionsChange(() => {
    syncKeepAwake();
    notifyDevicesChanged();
  });

  // Periodic localhost dev-server discovery. Probes a curated port list
  // every 60s; the refresh listener pushes a fresh snapshot to all
  // `localServers` WS subscribers each time a sweep completes.
  setLocalServerRefreshListener(() => invalidate(["localServers"]));
  setLocalPreviewChangeListener(() => invalidate(["localPreviews"]));
  startLocalServerDiscovery();

  // Automations are cloud-only (agnt schedules + executes) — just mirror the
  // platform into the local cache when credentials are already present.
  initAutomations();
  // This backend's cloud, read from the platform when an account is already here.
  refreshCloudOrganizations();
}

// Bind 0.0.0.0 to accept connections from all interfaces.
// Remote access is gated by remoteGateMiddleware (rejects non-localhost when disabled).
const server = serve(
  {
    fetch: app.fetch,
    port: PORT,
    hostname: "0.0.0.0",
  },
  (info) => {
    void onListening(info.port).catch((error) => {
      console.error("[server] Startup failed:", error);
      process.exitCode = 1;
      shutdown();
    });
  }
);

// Inject WebSocket support into the HTTP server
injectWebSocket(server);

// Global error handlers
process.on("uncaughtException", (error, origin) => {
  console.error("[FATAL] Uncaught Exception:", origin, error);
  Sentry.captureException(error);
  process.exitCode = 1;
  shutdown();
});

process.on("unhandledRejection", (reason) => {
  // Sentry's built-in onUnhandledRejectionIntegration captures and normalizes
  // rejection reasons automatically. We only log here for local visibility.
  console.error("[FATAL] Unhandled Promise Rejection:", reason);
});

// Graceful shutdown
const RELAY_LOG_FLUSH_TIMEOUT_MS = 1_000;

async function flushRelayLogBestEffort(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      flushRelayLog(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, RELAY_LOG_FLUSH_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } catch {
    // Best-effort diagnostics flush; never block or fail process shutdown.
  } finally {
    if (timer) clearTimeout(timer);
  }
}

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("\nShutting down...");
  // First, so a checkout or a setup script stops while the rest shuts down.
  stopProcessGroups();
  const localApps = stopLocalApps();
  const report = process.exitCode === 1 ? Sentry.close(2000) : undefined;
  void Promise.allSettled([agentService.shutdown(), deviceHub.shutdown(), localApps, report]).then(
    async ([engine, devices]) => {
      try {
        try {
          if (engine.status === "rejected") {
            process.exitCode = 1;
            console.error("[server] Engine shutdown failed:", engine.reason);
          }
          if (devices.status === "rejected") {
            process.exitCode = 1;
            console.error("[server] Device shutdown failed:", devices.reason);
          }
          closeAllTerminals();
          destroyAllWatchers();
          stopLocalServerDiscovery();
          closeAllLocalPreviews();
          disconnectFromRelay();
          closeAllWsConnections();
          await flushRelayLogBestEffort();
        } finally {
          closeDatabase();
        }
      } catch (error) {
        process.exitCode = 1;
        console.error("[server] Shutdown failed:", error);
      } finally {
        process.exit();
      }
    }
  );
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// Started by the desktop: stop when it does, even if it crashed or was killed.
if (stopWhenStdinEnds(shutdown)) {
  // After a force-quit there is no reader for either log pipe. Reporting
  // EPIPE as a fatal exception would write to the same broken pipe again.
  for (const output of [process.stdout, process.stderr]) {
    output.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") throw error;
    });
  }
  console.log("[server] Stopping when the desktop does");
}
