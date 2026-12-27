/**
 * WebSocket integration tests for remote access auth.
 *
 * These tests spin up a real HTTP server (required by @hono/node-ws) and
 * connect with native WebSocket to verify the full WS auth flow:
 *   - Localhost connections auto-authenticate on open
 *   - Authenticated connections can subscribe/unsubscribe/pong
 *   - Malformed messages are silently ignored
 *   - Connection cleanup on disconnect
 *
 * The server starts on port 0 (OS-assigned) to avoid conflicts.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { serve } from "@hono/node-server";
import { once } from "node:events";
import { WebSocket as RemoteWebSocket } from "ws";
import * as network from "../../src/lib/network";

// ---- Hoisted setup: create DB before vi.mock factories run ----

const { testDb, TEST_DB_PATH, TEST_DIR } = await vi.hoisted(async () => {
  const { default: Database } = await import("better-sqlite3");
  const os = await import("node:os");
  const path = await import("node:path");
  const fs = await import("node:fs");

  // Use a real temp directory so PREFS_PATH (derived from DB_PATH) resolves correctly.
  const testDir = path.join(os.tmpdir(), `deus-test-ws-auth-${process.pid}-${Date.now()}`);
  fs.mkdirSync(testDir, { recursive: true });
  const dbPath = path.join(testDir, "deus.db");

  // As the desktop app starts it: its window is the one page it trusts.
  process.env.DEUS_WEB_ORIGINS = "app://deus";

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return { testDb: db, TEST_DB_PATH: dbPath, TEST_DIR: testDir };
});

vi.mock("../../src/lib/database", () => ({
  getDatabase: () => testDb,
  initDatabase: () => testDb,
  closeDatabase: () => {},
  DB_PATH: TEST_DB_PATH,
}));

vi.mock("../../src/server", () => ({
  getServerPort: () => 0,
}));

import fs from "fs";
import { SCHEMA_SQL } from "@shared/schema";
import { createApp } from "../../src/app";
import * as relay from "../../src/services/relay.service";
import {
  _clearAll as clearAuthState,
  createDeviceToken,
  revokeDevice,
} from "../../src/services/remote-auth.service";
import { closeAll as closeAllWs, getConnection } from "../../src/services/ws.service";
import { saveSetting } from "../../src/services/settings.service";

let server: ReturnType<typeof serve>;
let port: number;
let app: ReturnType<typeof createApp>["app"];

/** Enable remote access in preferences. */
function enableRemoteAccess() {
  saveSetting("remote_access_enabled", true);
}

/** Create a device token directly (bypasses pairing for WS-focused tests). */
function createTestToken(): string {
  const { token } = createDeviceToken("WS Test Device", "203.0.113.50", "TestAgent/1.0");
  return token;
}

/** Connect a WebSocket. Returns the WebSocket and a promise for the first message. */
function connectWs(): { ws: WebSocket; firstMessage: Promise<Record<string, unknown>> } {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);

  const firstMessage = new Promise<Record<string, unknown>>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("WS first message timeout")), 5000);
    ws.onmessage = (evt) => {
      clearTimeout(timeout);
      resolve(JSON.parse(evt.data as string));
    };
    ws.onerror = (err) => {
      clearTimeout(timeout);
      reject(err);
    };
  });

  return { ws, firstMessage };
}

/** Wait for the WebSocket to close. Returns the close code. */
function waitForClose(ws: WebSocket): Promise<number> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("WS close timeout")), 5000);
    ws.onclose = (evt) => {
      clearTimeout(timeout);
      resolve(evt.code);
    };
  });
}

beforeAll(async () => {
  testDb.exec(SCHEMA_SQL);
  const created = createApp();
  app = created.app;

  // Start a real HTTP server on a random port
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      port = info.port;
      resolve();
    });
    created.injectWebSocket(server);
  });
});

beforeEach(() => {
  clearAuthState();
  testDb.exec("DELETE FROM paired_devices");
  enableRemoteAccess();
});

afterAll(() => {
  closeAllWs();
  server?.close();
  testDb.close();
  // Clean up temp directory
  try {
    fs.rmSync(TEST_DIR, { recursive: true });
  } catch {
    // Best-effort temp cleanup
  }
});

// ============================================================================
// Tests
// ============================================================================

describe("WebSocket: localhost auto-auth", () => {
  it("auto-authenticates localhost connections on open", async () => {
    const { ws, firstMessage } = connectWs();
    try {
      const msg = await firstMessage;
      expect(msg.type).toBe("connected");
      expect(msg.connectionId).toBeTruthy();
    } finally {
      ws.close();
    }
  });
});

describe("WebSocket: who may open a localhost socket", () => {
  /** Open /ws from loopback with these headers: "connected", or the HTTP status that refused it. */
  async function open(headers: Record<string, string>): Promise<string | number> {
    const socket = new RemoteWebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    try {
      return await new Promise<string | number>((resolve, reject) => {
        socket.once("message", (data) => resolve(JSON.parse(String(data)).type));
        socket.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        socket.once("error", reject);
      });
    } finally {
      socket.terminate();
    }
  }

  it("admits the app's window and callers that are not a page", async () => {
    expect(await open({ Origin: "app://deus" })).toBe("connected");
    expect(await open({})).toBe("connected");
  });

  it("refuses any other page, and a name rebound to this computer, before upgrading", async () => {
    expect(await open({ Origin: "https://evil.example" })).toBe(403);
    expect(await open({ Origin: "null" })).toBe(403);
    expect(await open({ Origin: "file://" })).toBe(403);
    expect(await open({ Origin: `http://127.0.0.1:${port}` })).toBe(403);
    expect(await open({ Host: `evil.example:${port}` })).toBe(403);
  });
});

describe("WebSocket: token validation via real hash path", () => {
  it("createDeviceToken + validateDeviceToken agree on SHA-256 hashing", async () => {
    // This verifies end-to-end: create token -> hash stored in DB -> validate by re-hashing
    const token = createTestToken();

    // Use non-public path to exercise auth middleware's token validation
    const res = await app.request("/api/relay/status", {
      headers: {
        "x-forwarded-for": "203.0.113.50",
        authorization: `Bearer ${token}`,
      },
    });
    expect(res.status).toBe(200);

    // Wrong token fails
    const res2 = await app.request("/api/relay/status", {
      headers: {
        "x-forwarded-for": "203.0.113.50",
        authorization: "Bearer wrong-token",
      },
    });
    expect(res2.status).toBe(401);
  });
});

it("reports the live relay client count in CLI status and local diagnostics", async () => {
  const local = { headers: { host: "localhost", "x-forwarded-for": "127.0.0.1" } };
  const count = vi.spyOn(relay, "relayClientCount");
  for (const clients of [2, 0]) {
    count.mockReturnValue(clients);
    const status = await app.request("/api/relay/status", local);
    const diagnostics = await app.request("/api/relay/diagnostics", local);
    expect(status.status).toBe(200);
    expect(diagnostics.status).toBe(200);
    const snapshot = await status.json();
    expect(snapshot).toMatchObject({ clients });
    expect(await diagnostics.json()).toMatchObject({ status: snapshot });
  }
});

describe("WebSocket: protocol messages", () => {
  it("handles subscribe and pong messages", async () => {
    const { ws, firstMessage } = connectWs();
    try {
      const connected = await firstMessage;
      expect(connected.type).toBe("connected");

      // Send subscribe -- fire-and-forget, no response expected
      ws.send(JSON.stringify({ type: "subscribe", topics: ["session:abc"] }));

      // Send pong -- response to server's heartbeat ping
      ws.send(JSON.stringify({ type: "pong" }));

      // Send unsubscribe
      ws.send(JSON.stringify({ type: "unsubscribe", topics: ["session:abc"] }));

      // Connection stays alive after all protocol messages
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      ws.close();
    }
  });

  it("ignores malformed JSON messages without closing", async () => {
    const { ws, firstMessage } = connectWs();
    try {
      await firstMessage;
      // Send garbage -- should be silently ignored
      ws.send("not json at all");
      ws.send("{broken json");

      // Let server process the messages
      await new Promise((r) => setTimeout(r, 100));
      expect(ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      ws.close();
    }
  });
});

describe("WebSocket: connection lifecycle", () => {
  it("revokes a paired device through HTTP while its real socket is subscribed", async () => {
    // Keep the real server bound to loopback; emulate only the connection's remote address.
    const getClientIp = network.getClientIp;
    vi.spyOn(network, "getClientIp").mockImplementation((c) =>
      c.req.header("x-test-remote") ? "203.0.113.50" : getClientIp(c)
    );
    const { token, device } = createDeviceToken("Phone", null, null);
    const remote = new RemoteWebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { "x-test-remote": "1" },
    });
    try {
      await once(remote, "open");
      const initialized = once(remote, "message");
      remote.send(JSON.stringify({ type: "initialize", token }));
      const connected = JSON.parse(String((await initialized)[0]));
      expect(getConnection(connected.connectionId)?.caller).toEqual({
        kind: "local-device",
        deviceId: device.id,
      });

      const snapshot = once(remote, "message");
      remote.send(
        JSON.stringify({
          type: "q:subscribe",
          id: "workspaces",
          resource: "workspaces",
          params: {},
        })
      );
      expect(JSON.parse(String((await snapshot)[0]))).toMatchObject({
        type: "q:snapshot",
        id: "workspaces",
      });

      const closed = once(remote, "close");
      expect(revokeDevice(device.id)).toBe(true);
      const [code, reason] = await closed;
      expect(code).toBe(4001);
      expect(String(reason)).toBe("Device access revoked");
      expect(getConnection(connected.connectionId)).toBeUndefined();

      const revokedRequest = await app.request("/api/relay/status", {
        headers: { "x-test-remote": "1", authorization: `Bearer ${token}` },
      });
      expect(revokedRequest.status).toBe(401);
    } finally {
      remote.terminate();
    }
  });

  it("cleans up on client disconnect", async () => {
    const { ws, firstMessage } = connectWs();
    const connected = await firstMessage;
    expect(connected.connectionId).toBeTruthy();

    // Close from client side
    ws.close();

    // Wait for close to propagate
    const closeCode = await waitForClose(ws);
    // Normal close code (1000 or 1005 for no-status)
    expect([1000, 1005]).toContain(closeCode);
  });
});
