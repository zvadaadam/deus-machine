import { Hono } from "hono";
import { cors } from "hono/cors";
import { createNodeWebSocket } from "@hono/node-ws";
import { errorHandler } from "./middleware/error-handler";
import { loopbackOriginGate } from "./middleware/loopback-origin-gate";
import { remoteGateMiddleware } from "./middleware/remote-gate";
import { authMiddleware } from "./middleware/remote-auth";
import { validateDirectDeviceToken } from "./services/remote-auth.service";
import {
  addConnection,
  removeConnection,
  handleProtocolMessage,
  sendFrame,
  setProtocolHandlers,
} from "./services/ws.service";
import { handleFrame, removeSubs, serveOperations } from "./services/query-engine";
import { registry } from "./api";
import { getRelayStatus, relayClientCount } from "./services/relay.service";
import { getRecentRelayEvents, getRelayLogPath } from "./services/relay-log";
import { getPreviewDiagnostics } from "./services/preview";
import { getLocalServerScanDiagnostics } from "./services/local-servers.service";
import { isLocalhost, getClientIp } from "./lib/network";
import healthRoutes from "./routes/health";
import workspaceRoutes from "./routes/workspaces";
import settingsRoutes from "./routes/settings";
import providerAccountRoutes from "./routes/provider-accounts";
import computeUsageRoutes from "./routes/compute-usage";
import environmentSecretRoutes from "./routes/environment-secrets";
import slackRoutes from "./routes/slack";
import authRoutes from "./routes/remote-auth";
import filesRoutes from "./routes/files";
import integrationRoutes from "./routes/integrations";
import { deviceHubRoutes } from "./services/device-hub/proxy";
import { deviceHub } from "./services/device-hub";

export function createApp() {
  serveOperations(registry);
  setProtocolHandlers(handleFrame, removeSubs);
  const app = new Hono();
  const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });

  // Middleware — order matters:
  // 1. Loopback origin gate: a localhost request is trusted only when it is
  //    addressed to localhost and comes from no page or a listed one
  //    (DEUS_WEB_ORIGINS); this covers the /ws upgrade too
  // 2. Remote gate rejects non-localhost when remote access is disabled
  // 3. CORS headers for browser requests (on localhost, only origins 1 admitted)
  // 4. Auth validates Bearer tokens for remote clients (localhost exempt)
  app.use("*", loopbackOriginGate);
  app.use("*", remoteGateMiddleware);
  app.use("*", cors());
  app.use("/api/*", authMiddleware);

  // Mount route groups
  app.route("/api", healthRoutes);
  app.route("/api", authRoutes);
  app.route("/api", workspaceRoutes);
  app.route("/api", settingsRoutes);
  app.route("/api", providerAccountRoutes);
  app.route("/api", environmentSecretRoutes);
  app.route("/api", slackRoutes);
  app.route("/api", computeUsageRoutes);
  app.route("/api", filesRoutes);
  app.route("/api", integrationRoutes);
  app.route(
    "/",
    deviceHubRoutes(() => deviceHub.endpoint, upgradeWebSocket)
  );

  // The CLI and local diagnostics also report the number of open relay connections.
  const relayStatus = () => ({ ...getRelayStatus(), clients: relayClientCount() });
  app.get("/api/relay/status", (c) => c.json(relayStatus()));
  // Recent allowlisted relay lifecycle transitions + disk log location, for local debugging & agents.
  app.get("/api/relay/diagnostics", (c) => {
    if (!isLocalhost(getClientIp(c))) {
      return c.json({ error: "This endpoint is only available from localhost" }, 403);
    }
    return c.json({
      status: relayStatus(),
      preview: {
        ...getPreviewDiagnostics(),
        portScan: getLocalServerScanDiagnostics(),
      },
      logPath: getRelayLogPath(),
      recentEvents: getRecentRelayEvents(),
    });
  });

  // WebSocket route for remote access.
  // Localhost connections the origin gate admitted are auto-authenticated.
  // Remote clients must send { type: "initialize", token: "..." } first.
  app.get(
    "/ws",
    upgradeWebSocket((c) => {
      const ip = getClientIp(c);
      const isLocal = isLocalhost(ip);
      let connectionId: string | null = null;

      return {
        onOpen(_evt, ws) {
          if (isLocal) {
            // Desktop/localhost connections skip token auth
            connectionId = addConnection(ws, { kind: "window" });
            sendFrame(connectionId, { type: "connected", connectionId });
          }
          // Remote clients stay unauthenticated until initialize message
        },

        onMessage(evt, ws) {
          let msg: Record<string, unknown>;
          try {
            const raw = typeof evt.data === "string" ? evt.data : String(evt.data);
            msg = JSON.parse(raw);
          } catch {
            return; // Ignore malformed messages
          }

          // Unauthenticated remote client — must initialize first
          if (!connectionId) {
            if (msg.type === "initialize" && typeof msg.token === "string") {
              const device = validateDirectDeviceToken(msg.token);
              if (device) {
                connectionId = addConnection(ws, { kind: "local-device", deviceId: device.id });
                sendFrame(connectionId, { type: "connected", connectionId });
              } else {
                ws.send(JSON.stringify({ type: "error", message: "Invalid token" }));
                ws.close(4001, "Invalid token");
              }
            } else {
              ws.send(
                JSON.stringify({ type: "error", message: "Must send initialize with token" })
              );
              ws.close(4001, "Not authenticated");
            }
            return;
          }

          // Authenticated — handle protocol messages (shared with relay virtual connections)
          handleProtocolMessage(connectionId, msg);
        },

        onClose() {
          if (connectionId) {
            removeConnection(connectionId);
            connectionId = null;
          }
        },
      };
    })
  );

  // Centralized error handling
  app.onError(errorHandler);

  return { app, injectWebSocket };
}
