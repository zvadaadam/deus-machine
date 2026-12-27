/**
 * Query protocol integration tests.
 *
 * Spins up a real HTTP server + SQLite DB + WebSocket, then exercises every
 * q:* frame type end-to-end:
 *   - q:request → q:response (one-shot queries)
 *   - q:subscribe → q:snapshot (initial + live push on invalidation)
 *   - q:subscribe → q:event (a stream: scoped delivery, replay, reset)
 *   - q:unsubscribe (stops receiving pushes)
 *   - q:mutate → q:mutate_result (archiveWorkspace, updateWorkspaceTitle, sendMessage)
 *   - Error handling (unknown frames, missing params, connection cleanup)
 *
 * Pattern follows ws-auth.test.ts: real DB created in vi.hoisted(), real
 * server on port 0, native WebSocket clients.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { serve } from "@hono/node-server";

// ---- Hoisted setup: create DB before vi.mock factories run ----

const { testDb, TEST_DB_PATH, TEST_DIR } = await vi.hoisted(async () => {
  const { default: Database } = await import("better-sqlite3");
  const os = await import("node:os");
  const path = await import("node:path");
  const fs = await import("node:fs");

  const testDir = path.join(os.tmpdir(), `deus-test-query-${process.pid}-${Date.now()}`);
  fs.mkdirSync(testDir, { recursive: true });
  const dbPath = path.join(testDir, "deus.db");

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

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/node", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentry/node")>()),
  captureException,
}));

import fs from "fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { SCHEMA_SQL } from "@shared/schema";
import { createApp } from "../../src/app";
import {
  addConnection,
  removeConnection,
  closeAll as closeAllWs,
} from "../../src/services/ws.service";
import { api } from "@shared/api";
import { AgentServerDisconnectedError } from "../../src/lib/errors";
import { publish } from "../../src/services/streams";
import * as queries from "../../src/db";
import type { Caller } from "../../src/api/registry";
import { handleFrame, invalidate, runAsThisComputer } from "../../src/services/query-engine";
import * as agentService from "../../src/services/agent/service";
import { saveSetting } from "../../src/services/settings.service";

// ---- Constants ----

const REPO_ID = "repo-q-001";
const WS_ID = "ws-q-001";
const SESS_ID = "sess-q-001";

// ---- Server state ----

let server: ReturnType<typeof serve>;
let port: number;

// ---- Seed helpers ----

function seedTestData() {
  testDb
    .prepare(
      `
    INSERT INTO repositories (id, name, root_path, git_default_branch)
    VALUES (?, 'test-repo', '/tmp/test-repo', 'main')
  `
    )
    .run(REPO_ID);

  testDb
    .prepare(
      `
    INSERT INTO workspaces (id, repository_id, slug, title, state, current_session_id)
    VALUES (?, ?, 'tokyo', 'Tokyo workspace', 'ready', ?)
  `
    )
    .run(WS_ID, REPO_ID, SESS_ID);

  testDb
    .prepare(
      `
    INSERT INTO sessions (id, workspace_id, agent_harness, status)
    VALUES (?, ?, 'claude-code', 'idle')
  `
    )
    .run(SESS_ID, WS_ID);

  seedMessages();
}

function seedMessages() {
  const msgs = [
    { id: "msg-q-001", role: "user" },
    { id: "msg-q-002", role: "assistant" },
    { id: "msg-q-003", role: "user" },
  ];
  for (const m of msgs) {
    testDb
      .prepare(
        `
      INSERT INTO messages (id, session_id, role, sent_at)
      VALUES (?, ?, ?, datetime('now'))
    `
      )
      .run(m.id, SESS_ID, m.role);
  }
}

// ---- WS helpers ----

/** Connect and wait for the "connected" frame. Returns ws + connectionId. */
async function connectAndAuth(): Promise<{ ws: WebSocket; connectionId: string }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);

  const connectionId = await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("WS connect timeout")), 5000);
    ws.onmessage = (evt) => {
      clearTimeout(timeout);
      const msg = JSON.parse(evt.data as string);
      if (msg.type === "connected") resolve(msg.connectionId);
      else reject(new Error(`Expected connected, got ${msg.type}`));
    };
    ws.onerror = (err) => {
      clearTimeout(timeout);
      reject(err);
    };
  });

  return { ws, connectionId };
}

/**
 * Send a q:* frame and wait for the next message matching the expected type.
 * Skips intermediate messages (e.g., legacy broadcasts) that don't match.
 */
interface QueryFrame {
  type: string;
  id?: string;
  seq?: number;
  ok?: boolean;
  message?: string;
  error?: string;
  data?: unknown;
  upserted?: unknown[];
  removed?: string[];
  [key: string]: unknown;
}

function sendAndReceive<T = QueryFrame>(
  ws: WebSocket,
  frame: object,
  expectType: string,
  timeoutMs = 5000
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`Timeout waiting for ${expectType}`)),
      timeoutMs
    );
    const handler = (evt: MessageEvent) => {
      const msg = JSON.parse(evt.data as string) as QueryFrame;
      if (msg.type === expectType) {
        clearTimeout(timeout);
        ws.removeEventListener("message", handler);
        resolve(msg as T);
      }
      // else: skip non-matching messages (legacy broadcasts, etc.)
    };
    ws.addEventListener("message", handler);
    ws.send(JSON.stringify(frame));
  });
}

/**
 * Wait for the next message of a given type without sending anything.
 * Used after invalidate() to catch pushed snapshots/deltas.
 */
function waitForMessage<T = QueryFrame>(
  ws: WebSocket,
  expectType: string,
  timeoutMs = 3000
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`Timeout waiting for ${expectType}`)),
      timeoutMs
    );
    const handler = (evt: MessageEvent) => {
      const msg = JSON.parse(evt.data as string) as QueryFrame;
      if (msg.type === expectType) {
        clearTimeout(timeout);
        ws.removeEventListener("message", handler);
        resolve(msg as T);
      }
    };
    ws.addEventListener("message", handler);
  });
}

/**
 * Collect all messages within a time window. Resolves with the array.
 * Used to assert that NO messages are received (expect empty array).
 */
function collectMessages(ws: WebSocket, timeoutMs = 300): Promise<QueryFrame[]> {
  return new Promise((resolve) => {
    const messages: QueryFrame[] = [];
    const handler = (evt: MessageEvent) => {
      messages.push(JSON.parse(evt.data as string) as QueryFrame);
    };
    ws.addEventListener("message", handler);
    setTimeout(() => {
      ws.removeEventListener("message", handler);
      resolve(messages);
    }, timeoutMs);
  });
}

// ---- Lifecycle ----

beforeAll(async () => {
  testDb.exec(SCHEMA_SQL);
  seedTestData();

  await agentService.init({ agentless: true });
  const created = createApp();
  await new Promise<void>((resolve) => {
    server = serve({ fetch: created.app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      port = info.port;
      resolve();
    });
    created.injectWebSocket(server);
  });
});

beforeEach(() => {
  // Reset messages to clean state for each test
  testDb.exec("DELETE FROM messages");
  seedMessages();

  // Reset workspace and session state (mutations may have changed them)
  testDb
    .prepare("UPDATE workspaces SET state = 'ready', title = 'Tokyo workspace' WHERE id = ?")
    .run(WS_ID);
  testDb
    .prepare("UPDATE sessions SET status = 'idle', last_user_message_at = NULL WHERE id = ?")
    .run(SESS_ID);
});

afterAll(async () => {
  await agentService.shutdown();
  closeAllWs();
  server?.close();
  testDb.close();
  try {
    fs.rmSync(TEST_DIR, { recursive: true });
  } catch {
    // Best-effort temp cleanup
  }
});

// ============================================================================
// Tests
// ============================================================================

describe("q:request → q:response", () => {
  it("treats a model read without an engine as an expected disconnect", async () => {
    captureException.mockClear();
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        { type: "q:request", id: "models", resource: api.agentModels.name },
        "q:error"
      );
      expect(res).toMatchObject({
        id: "models",
        code: "QUERY_ERROR",
        message: "Agent server is disconnected",
      });
      expect(captureException).not.toHaveBeenCalled();
      await expect(runAsThisComputer(api.agentModels, {})).rejects.toBeInstanceOf(
        AgentServerDisconnectedError
      );
    } finally {
      ws.close();
    }
  });

  it("fetches workspaces as RepoGroup[]", async () => {
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        {
          type: "q:request",
          id: "req-1",
          resource: "workspaces",
        },
        "q:response"
      );

      expect(res.id).toBe("req-1");
      expect(Array.isArray(res.data)).toBe(true);
      // Data is now RepoGroup[] — find workspace inside groups
      const groups = res.data as Array<{
        repo_id: string;
        repo_name: string;
        workspaces: Array<{ id: string; title: string; slug: string }>;
      }>;
      const group = groups.find((g) => g.repo_id === REPO_ID);
      expect(group).toBeTruthy();
      expect(group!.repo_name).toBe("test-repo");
      const found = group!.workspaces.find((w) => w.id === WS_ID);
      expect(found).toBeTruthy();
    } finally {
      ws.close();
    }
  });

  it("fetches sessions by workspaceId", async () => {
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        {
          type: "q:request",
          id: "req-3",
          resource: "sessions",
          params: { workspaceId: WS_ID },
        },
        "q:response"
      );

      expect(res.id).toBe("req-3");
      expect(Array.isArray(res.data)).toBe(true);
      expect((res.data as Array<{ id: string }>).some((s) => s.id === SESS_ID)).toBe(true);
    } finally {
      ws.close();
    }
  });

  it("fetches a single session by sessionId", async () => {
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        {
          type: "q:request",
          id: "req-session",
          resource: "session",
          params: { sessionId: SESS_ID },
        },
        "q:response"
      );

      expect(res.id).toBe("req-session");
      expect(res.data).toBeTruthy();
      const session = res.data as { id: string; status: string };
      expect(session.id).toBe(SESS_ID);
      expect(session.status).toBe("idle");
    } finally {
      ws.close();
    }
  });

  it("returns q:error for session without sessionId", async () => {
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        {
          type: "q:request",
          id: "req-session-missing",
          resource: "session",
        },
        "q:error"
      );

      expect(res.id).toBe("req-session-missing");
      expect(res.code).toBe("QUERY_ERROR");
    } finally {
      ws.close();
    }
  });

  it("fetches messages by sessionId", async () => {
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        {
          type: "q:request",
          id: "req-4",
          resource: "messages",
          params: { sessionId: SESS_ID },
        },
        "q:response"
      );

      expect(res.id).toBe("req-4");
      const page = res.data as { messages: unknown[]; has_older: boolean; has_newer: boolean };
      expect(page.messages).toHaveLength(3);
      expect(page.has_older).toBe(false);
      expect(page.has_newer).toBe(false);
    } finally {
      ws.close();
    }
  });

  it("returns q:error for unknown resource", async () => {
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        {
          type: "q:request",
          id: "req-err",
          resource: "nonexistent",
        },
        "q:error"
      );

      expect(res.id).toBe("req-err");
      expect(res.code).toBe("QUERY_ERROR");
      expect(res.message).toBe("Unknown operation: nonexistent");
    } finally {
      ws.close();
    }
  });

  it("returns q:error for sessions without workspaceId", async () => {
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        {
          type: "q:request",
          id: "req-missing",
          resource: "sessions",
        },
        "q:error"
      );

      expect(res.id).toBe("req-missing");
      expect(res.code).toBe("QUERY_ERROR");
    } finally {
      ws.close();
    }
  });
});

describe("q:subscribe → initial q:snapshot", () => {
  it("returns snapshot with subscription ID for workspaces (RepoGroup[])", async () => {
    const { ws } = await connectAndAuth();
    try {
      const snap = await sendAndReceive(
        ws,
        {
          type: "q:subscribe",
          id: "sub_ws_1",
          resource: "workspaces",
        },
        "q:snapshot"
      );

      expect(snap.id).toBe("sub_ws_1");
      expect(Array.isArray(snap.data)).toBe(true);
      // Data is now RepoGroup[] — find workspace inside groups
      const groups = snap.data as Array<{ repo_id: string; workspaces: Array<{ id: string }> }>;
      const group = groups.find((g) => g.repo_id === REPO_ID);
      expect(group).toBeTruthy();
      expect(group!.workspaces.some((w) => w.id === WS_ID)).toBe(true);
    } finally {
      ws.close();
    }
  });

  it("refuses a subscription to a read that is not live: a transcript is read, then followed", async () => {
    const { ws } = await connectAndAuth();
    try {
      const refused = await sendAndReceive(
        ws,
        {
          type: "q:subscribe",
          id: "sub_msg_1",
          resource: "messages",
          params: { sessionId: SESS_ID },
        },
        "q:error"
      );
      expect(refused).toMatchObject({ id: "sub_msg_1", code: "SUBSCRIBE_ERROR" });
      expect(refused.message).toBe("messages cannot be subscribed to");
    } finally {
      ws.close();
    }
  });
});

describe("q:subscribe → live q:snapshot push", () => {
  it("sends the live read before a save in the same tick pushes a newer value", async () => {
    saveSetting("chat_view", "bubbles");
    const { ws, connectionId } = await connectAndAuth();
    try {
      await sendAndReceive(
        ws,
        { type: "q:subscribe", id: "view", resource: "settings" },
        "q:snapshot"
      );
      const received: string[] = [];
      const reads = ["q:response", "q:snapshot"].map((type) =>
        waitForMessage(ws, type).then((frame) =>
          received.push((frame.data as { chat_view: string }).chat_view)
        )
      );
      handleFrame(connectionId, { type: "q:request", id: "read", resource: "settings" });
      handleFrame(connectionId, {
        type: "q:mutate",
        id: "save",
        action: "saveSetting",
        params: { key: "chat_view", value: "full" },
      });
      await Promise.all(reads);
      expect(received).toEqual(["bubbles", "full"]);
    } finally {
      ws.close();
    }
  });

  it("pushes public preferences to both subscribed connections after either writes", async () => {
    saveSetting("anthropic_api_key", "legacy-a");
    saveSetting("openai_api_key", "legacy-b");
    saveSetting("chat_view", "bubbles");
    const clients = await Promise.all([connectAndAuth(), connectAndAuth()]);
    try {
      for (const { ws } of clients) {
        const first = await sendAndReceive(
          ws,
          { type: "q:subscribe", id: "view", resource: "settings" },
          "q:snapshot"
        );
        expect(first.data).toEqual({ chat_view: "bubbles" });
      }
      const updates = clients.map(({ ws }) => waitForMessage(ws, "q:snapshot"));
      const write = sendAndReceive(
        clients[0].ws,
        {
          type: "q:mutate",
          id: "save",
          action: "saveSetting",
          params: { key: "chat_view", value: "full" },
        },
        "q:mutate_result"
      );
      const [ack, ...pushed] = await Promise.all([write, ...updates]);
      expect(ack.success).toBe(true);
      for (const snapshot of pushed) expect(snapshot.data).toEqual({ chat_view: "full" });
    } finally {
      for (const { ws } of clients) ws.close();
    }
  });

  it("pushes updated snapshot when invalidate() is called", async () => {
    const { ws } = await connectAndAuth();
    try {
      // Subscribe and receive initial snapshot (RepoGroup[])
      const initial = await sendAndReceive(
        ws,
        {
          type: "q:subscribe",
          id: "sub_live_1",
          resource: "workspaces",
        },
        "q:snapshot"
      );
      const initialGroup = (
        initial.data as Array<{ repo_id: string; workspaces: Array<{ id: string }> }>
      ).find((g) => g.repo_id === REPO_ID)!;
      const initialWsCount = initialGroup.workspaces.length;

      // Insert a new workspace
      testDb
        .prepare(
          `
        INSERT INTO workspaces (id, repository_id, slug, state)
        VALUES ('ws-q-new', ?, 'osaka', 'ready')
      `
        )
        .run(REPO_ID);

      try {
        // Trigger invalidation and wait for pushed snapshot
        const pushPromise = waitForMessage(ws, "q:snapshot");
        invalidate(["workspaces"]);
        const pushed = await pushPromise;

        expect(pushed.id).toBe("sub_live_1");
        const pushedGroup = (
          pushed.data as Array<{ repo_id: string; workspaces: Array<{ id: string }> }>
        ).find((g) => g.repo_id === REPO_ID)!;
        expect(pushedGroup.workspaces.length).toBe(initialWsCount + 1);
      } finally {
        testDb.prepare("DELETE FROM workspaces WHERE id = 'ws-q-new'").run();
      }
    } finally {
      ws.close();
    }
  });

  it("only pushes for subscribed resources", async () => {
    const { ws } = await connectAndAuth();
    try {
      // Subscribe to one workspace's sessions only
      await sendAndReceive(
        ws,
        {
          type: "q:subscribe",
          id: "sub_sessions_only",
          resource: "sessions",
          params: { workspaceId: WS_ID },
        },
        "q:snapshot"
      );

      // Invalidate workspaces (not sessions) — should NOT push to this subscriber
      invalidate(["workspaces"]);

      // Collect messages for a short window — expect nothing
      const msgs = await collectMessages(ws, 200);
      const snapshots = msgs.filter((m) => m.type === "q:snapshot");
      expect(snapshots).toHaveLength(0);
    } finally {
      ws.close();
    }
  });
});

describe("q:subscribe → a stream's q:event", () => {
  const events = (frames: QueryFrame[]) => frames.filter((frame) => frame.type === "q:event");
  const subscribe = (id: string, sessionId: string, after?: number) => ({
    type: "q:subscribe",
    id,
    resource: "sessionEvents",
    params: { sessionId },
    ...(after !== undefined ? { after } : {}),
  });
  const envelope = (sessionId: string, seq: number) =>
    ({ sessionId, seq, event: { type: "test.event", sessionId } }) as never;
  const tell = (sessionId: string, seq: number, keep = true) =>
    publish(
      api.sessionEvents,
      { sessionId },
      { type: "event", envelope: envelope(sessionId, seq) },
      { keep }
    );

  it("sends a chat's events to the connections following that chat, and to no other", async () => {
    const watching = await connectAndAuth();
    const elsewhere = await connectAndAuth();
    const idle = await connectAndAuth();
    try {
      watching.ws.send(JSON.stringify(subscribe("mine", "stream-a")));
      elsewhere.ws.send(JSON.stringify(subscribe("other", "stream-b")));
      await new Promise((r) => setTimeout(r, 50));

      const heard = [watching, elsewhere, idle].map(({ ws }) => collectMessages(ws, 200));
      tell("stream-a", 1);
      tell("stream-a", 2, false);
      tell("stream-b", 1);
      const [mine, other, nothing] = await Promise.all(heard);

      const envelopeOf = (frame: QueryFrame) =>
        (frame.data as { envelope: { seq: number; sessionId: string } }).envelope;
      expect(events(mine).map((frame) => [frame.id, frame.event, envelopeOf(frame).seq])).toEqual([
        ["mine", "sessionEvents", 1],
        ["mine", "sessionEvents", 2],
      ]);
      // The event nobody keeps carries the number of the kept one before it.
      expect(events(mine)[1].seq).toBe(events(mine)[0].seq);
      expect(events(other).map((frame) => envelopeOf(frame).sessionId)).toEqual(["stream-b"]);
      // A connection that asked for nothing is sent nothing.
      expect(nothing).toEqual([]);
    } finally {
      for (const { ws } of [watching, elsewhere, idle]) ws.close();
    }
  });

  it("replays what a returning client missed, and tells it to read again when it cannot", async () => {
    const first = await connectAndAuth();
    first.ws.send(JSON.stringify(subscribe("sub", "stream-c")));
    await new Promise((r) => setTimeout(r, 50));
    const before = collectMessages(first.ws, 100);
    tell("stream-c", 1);
    const [seen] = events(await before);
    first.ws.close();

    // While it is away: two events worth keeping, and a token delta.
    tell("stream-c", 2);
    tell("stream-c", 3, false);
    tell("stream-c", 4);

    const back = await connectAndAuth();
    try {
      const replay = collectMessages(back.ws, 200);
      back.ws.send(JSON.stringify(subscribe("sub", "stream-c", seen.seq)));
      expect(
        events(await replay).map(
          (frame) => (frame.data as { envelope: { seq: number } }).envelope.seq
        )
      ).toEqual([2, 4]);

      // A place the host does not hold (another process's number): read again.
      const reset = await sendAndReceive(back.ws, subscribe("stale", "stream-c", 3), "q:reset");
      expect(reset.id).toBe("stale");
      expect(reset.seq).toBeGreaterThan(seen.seq!);
    } finally {
      back.ws.close();
    }
  });

  it("stops at q:unsubscribe, and refuses a stream nobody declared", async () => {
    const { ws } = await connectAndAuth();
    try {
      // A subscription is acknowledged with where its chat stands.
      const ack = await sendAndReceive(ws, subscribe("sub", "stream-d"), "q:subscribed");
      expect(ack.id).toBe("sub");
      expect(ack.seq).toBeGreaterThan(0);
      ws.send(JSON.stringify({ type: "q:unsubscribe", id: "sub" }));
      const refused = await sendAndReceive(
        ws,
        { type: "q:subscribe", id: "nope", resource: "everything" },
        "q:error"
      );
      expect(refused).toMatchObject({ id: "nope", code: "SUBSCRIBE_ERROR" });
      const heard = collectMessages(ws, 150);
      tell("stream-d", 1);
      expect(await heard).toEqual([]);
    } finally {
      ws.close();
    }
  });
});

describe("q:unsubscribe", () => {
  it("stops receiving pushes after unsubscribe", async () => {
    const { ws } = await connectAndAuth();
    try {
      // Subscribe
      await sendAndReceive(
        ws,
        {
          type: "q:subscribe",
          id: "sub_unsub_1",
          resource: "workspaces",
        },
        "q:snapshot"
      );

      // Unsubscribe
      ws.send(JSON.stringify({ type: "q:unsubscribe", id: "sub_unsub_1" }));

      // Small delay for unsubscribe to process
      await new Promise((r) => setTimeout(r, 50));

      // Invalidate — should NOT push
      invalidate(["workspaces"]);

      // Collect messages — expect no snapshots
      const msgs = await collectMessages(ws, 300);
      const snapshots = msgs.filter((m) => m.type === "q:snapshot");
      expect(snapshots).toHaveLength(0);
    } finally {
      ws.close();
    }
  });
});

describe("q:mutate → q:mutate_result", () => {
  it("preserves repository conflict metadata through HTTP delegation and WebSocket", async () => {
    const root = path.join(TEST_DIR, "existing-repo");
    fs.mkdirSync(root, { recursive: true });
    execFileSync("git", ["init", root], { stdio: "ignore" });
    testDb
      .prepare(
        "INSERT INTO repositories (id, name, root_path, git_default_branch) VALUES (?, ?, ?, ?)"
      )
      .run("existing-repo", "existing", fs.realpathSync(root), "main");
    const { ws } = await connectAndAuth();
    try {
      const result = await sendAndReceive(
        ws,
        {
          type: "q:mutate",
          id: "repo-conflict",
          action: "addRepo",
          params: { root_path: root },
        },
        "q:mutate_result"
      );
      expect(result).toMatchObject({
        success: false,
        status: 409,
        details: { id: "existing-repo" },
      });
    } finally {
      ws.close();
      testDb.prepare("DELETE FROM repositories WHERE id = ?").run("existing-repo");
    }
  });

  it("archives a workspace", async () => {
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        {
          type: "q:mutate",
          id: "mut-1",
          action: "archiveWorkspace",
          params: { workspaceId: WS_ID },
        },
        "q:mutate_result"
      );

      expect(res.id).toBe("mut-1");
      expect(res.success).toBe(true);

      // Verify in DB
      const row = testDb.prepare("SELECT state FROM workspaces WHERE id = ?").get(WS_ID) as {
        state: string;
      };
      expect(row.state).toBe("archived");
    } finally {
      ws.close();
    }
  });

  it("updates workspace title", async () => {
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        {
          type: "q:mutate",
          id: "mut-2",
          action: "updateWorkspaceTitle",
          params: { workspaceId: WS_ID, title: "New Title" },
        },
        "q:mutate_result"
      );

      expect(res.id).toBe("mut-2");
      expect(res.success).toBe(true);

      // Verify in DB
      const row = testDb.prepare("SELECT title FROM workspaces WHERE id = ?").get(WS_ID) as {
        title: string;
      };
      expect(row.title).toBe("New Title");
    } finally {
      ws.close();
    }
  });

  it("answers an operation's refusal with its status, without reporting it as unhandled", async () => {
    const { ws } = await connectAndAuth();
    captureException.mockClear();
    try {
      // A keystroke for a terminal that another window closed.
      const typed = await sendAndReceive(
        ws,
        {
          type: "q:mutate",
          id: "mut-gone-terminal",
          action: "writeTerminal",
          params: { id: crypto.randomUUID(), data: "\r" },
        },
        "q:mutate_result"
      );
      expect(typed).toMatchObject({
        success: false,
        status: 404,
        error: "This terminal is closed.",
      });

      const archived = await sendAndReceive(
        ws,
        {
          type: "q:mutate",
          id: "mut-gone-ws",
          action: "archiveWorkspace",
          params: { workspaceId: "ws-q-missing" },
        },
        "q:mutate_result"
      );
      expect(archived).toMatchObject({ success: false, status: 404, error: "Workspace not found" });

      expect(captureException).not.toHaveBeenCalled();
    } finally {
      ws.close();
    }
  });

  it("tells who follows a workspace's terminals of a change before it answers the write", async () => {
    const { ws } = await connectAndAuth();
    try {
      await sendAndReceive(
        ws,
        {
          type: "q:subscribe",
          id: "sub-terminals",
          resource: "terminals",
          params: { workspaceId: WS_ID },
        },
        "q:snapshot"
      );
      const change = async (action: string, params: object) => {
        const heard = collectMessages(ws);
        ws.send(JSON.stringify({ type: "q:mutate", id: action, action, params }));
        return (await heard).map(({ type, data, success }) => ({ type, data, success }));
      };
      const id = crypto.randomUUID();
      expect(await change("openTerminal", { workspaceId: WS_ID, id })).toEqual([
        { type: "q:snapshot", data: [{ id, title: "Terminal 1" }] },
        { type: "q:mutate_result", success: true },
      ]);
      expect(await change("closeTerminal", { id })).toEqual([
        { type: "q:snapshot", data: [] },
        { type: "q:mutate_result", success: true },
      ]);
    } finally {
      ws.close();
    }
  });

  it("refuses a write nothing answers, and a read sent as a write", async () => {
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        {
          type: "q:mutate",
          id: "mut-err",
          action: "deleteEverything",
          params: {},
        },
        "q:mutate_result"
      );

      expect(res.id).toBe("mut-err");
      expect(res.success).toBe(false);
      expect(res.error).toBe("Unknown operation: deleteEverything");
      expect(res.status).toBe(404);

      // The frame decides what may run: a read cannot be asked as a write.
      const wrongKind = await sendAndReceive(
        ws,
        { type: "q:mutate", id: "mut-kind", action: "workspaces", params: {} },
        "q:mutate_result"
      );
      expect(wrongKind).toMatchObject({ success: false, status: 400 });
    } finally {
      ws.close();
    }
  });
});

describe("sending and stopping", () => {
  it("refuses a send no agent can run, and says so in the result", async () => {
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        {
          type: "q:mutate",
          id: "cmd-1",
          action: "sendMessage",
          params: {
            sessionId: SESS_ID,
            content: "command test",
            model: "sonnet",
            agentHarness: "claude-code",
            turnId: "turn-cmd-1",
          },
        },
        "q:mutate_result"
      );

      expect(res.id).toBe("cmd-1");
      // There is no agent server behind this test, so NO turn was admitted and
      // the result must say so. The frontend's optimistic bubble is the only
      // copy of the user's prompt until the engine echoes it (the send writes
      // no message row, see the count below), and only a refusal runs the
      // rollback. A success would strand the bubble for a turn that never ran.
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/disconnected/i);

      // No user message row is written here — the send only flips the session
      // (the 3 seeded messages are all that remain).
      const messageCount = testDb
        .prepare("SELECT count(*) as n FROM messages WHERE session_id = ?")
        .get(SESS_ID) as { n: number };
      expect(messageCount.n).toBe(3);

      // The session still lands on "error": the refusal tells the caller,
      // the status tells every other subscriber.
      const sessionRow = testDb
        .prepare("SELECT status FROM sessions WHERE id = ?")
        .get(SESS_ID) as { status: string };
      expect(sessionRow.status).toBe("error");
    } finally {
      ws.close();
    }
  });

  it("answers Stop as unconfirmed when no agent link can confirm it", async () => {
    const { ws } = await connectAndAuth();
    try {
      // First set session to working
      testDb.prepare("UPDATE sessions SET status = 'working' WHERE id = ?").run(SESS_ID);

      const res = await sendAndReceive(
        ws,
        {
          type: "q:mutate",
          id: "cmd-stop-1",
          action: "stopSession",
          params: { sessionId: SESS_ID },
        },
        "q:mutate_result"
      );

      expect(res.id).toBe("cmd-stop-1");
      expect(res.success).toBe(true);
      expect(res.data).toEqual({ unconfirmed: true });

      // This fixture has no native agent link; a Stop that was sent is not
      // evidence that the turn stopped.
      const sessionRow = testDb
        .prepare("SELECT status FROM sessions WHERE id = ?")
        .get(SESS_ID) as { status: string };
      expect(sessionRow.status).toBe("working");
    } finally {
      ws.close();
    }
  });

  it("no longer speaks q:command: the frame is refused as unknown", async () => {
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        {
          type: "q:command",
          id: "cmd-old",
          command: "stopSession",
          params: { sessionId: SESS_ID },
        },
        "q:error"
      );
      expect(res).toMatchObject({ id: "cmd-old", code: "UNKNOWN_FRAME" });
    } finally {
      ws.close();
    }
  });

  it("pushes workspace delta after sendMessage command", async () => {
    const { ws } = await connectAndAuth();
    try {
      // Subscribe to workspaces
      await sendAndReceive(
        ws,
        {
          type: "q:subscribe",
          id: "sub_ws_delta",
          resource: "workspaces",
        },
        "q:snapshot"
      );

      // Send a message: triggers invalidation with sessionId context
      const deltaPromise = waitForMessage(ws, "q:delta");
      ws.send(
        JSON.stringify({
          type: "q:mutate",
          id: "cmd-delta-1",
          action: "sendMessage",
          params: {
            sessionId: SESS_ID,
            content: "delta check",
            model: "claude-sonnet-4-6",
            agentHarness: "claude-code",
          },
        })
      );

      // Wait for both the result and the delta push
      const [ack, delta] = await Promise.all([waitForMessage(ws, "q:mutate_result"), deltaPromise]);

      // Rejected (no agent server in this test) — but the point here is the
      // INVALIDATION, which fires on the optimistic "working" flip before the
      // no-turn guard is reached. Subscribers see the flip either way; the
      // caller learns separately that its turn was refused.
      expect(ack.success).toBe(false);
      expect(delta.id).toBe("sub_ws_delta");
      const upserted = delta.upserted as Array<{ id: string; session_status: string }>;
      expect(upserted).toHaveLength(1);
      expect(upserted[0].id).toBe(WS_ID);
      expect(upserted[0].session_status).toBe("working");
    } finally {
      ws.close();
    }
  });
});

describe("Error handling", () => {
  it("returns q:error for unknown q:* frame type", async () => {
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        {
          type: "q:bogus",
          id: "err-1",
        },
        "q:error"
      );

      expect(res.id).toBe("err-1");
      expect(res.code).toBe("UNKNOWN_FRAME");
    } finally {
      ws.close();
    }
  });

  it("returns q:error for malformed q:* frames", async () => {
    const { ws } = await connectAndAuth();
    try {
      const res = await sendAndReceive(
        ws,
        {
          type: "q:mutate",
          id: 123,
          action: "sendMessage",
          params: { sessionId: SESS_ID, content: "bad" },
        },
        "q:error"
      );

      expect(res.id).toBe("unknown");
      expect(res.code).toBe("INVALID_FRAME");
      expect(res.message).toContain("Frame requires string id");
    } finally {
      ws.close();
    }
  });

  it("handles invalidation after client disconnect without crashing", async () => {
    const { ws } = await connectAndAuth();

    await sendAndReceive(
      ws,
      {
        type: "q:subscribe",
        id: "sub_cleanup",
        resource: "workspaces",
      },
      "q:snapshot"
    );

    ws.close();
    await new Promise((r) => setTimeout(r, 100));

    expect(() => invalidate(["workspaces"])).not.toThrow();
  });
});

describe("invalidation sharing and filtered deltas", () => {
  function viewer(caller: Caller = { kind: "relay-device", deviceId: "same-device" }) {
    const frames: Array<{
      type: string;
      id: string;
      data?: Array<{ workspaces: Array<{ id: string; title: string }> }>;
      upserted?: Array<{ id: string }>;
    }> = [];
    const id = addConnection(
      { send: (raw) => frames.push(JSON.parse(String(raw))), close: () => {} },
      caller
    );
    return {
      frames,
      subscribe: (sub: string, resource: string, params = {}) =>
        handleFrame(id, { type: "q:subscribe", id: sub, resource, params }),
      close: () => removeConnection(id),
    };
  }

  it("runs an identical query once per invalidation for the same authorized scope", () => {
    const a = viewer(),
      b = viewer();
    const read = vi.spyOn(queries, "getWorkspacesByRepo");
    try {
      a.subscribe("one", "workspaces", { state: "ready", unused: 1 });
      a.subscribe("two", "workspaces", { unused: 1, state: "ready" });
      b.subscribe("three", "workspaces", { state: "ready", unused: 1 });
      read.mockClear();
      a.frames.length = 0;
      b.frames.length = 0;
      invalidate(["workspaces"]);
      expect(read).toHaveBeenCalledTimes(1);
      expect(a.frames.map((frame) => frame.id)).toEqual(["one", "two"]);
      expect(b.frames.map((frame) => frame.id)).toEqual(["three"]);
      testDb.prepare("UPDATE workspaces SET title = 'Second invalidation' WHERE id = ?").run(WS_ID);
      invalidate(["workspaces"]);
      expect(read).toHaveBeenCalledTimes(2);
      expect(
        b.frames
          .at(-1)
          ?.data?.flatMap((group) => group.workspaces)
          .find((ws) => ws.id === WS_ID)?.title
      ).toBe("Second invalidation");
    } finally {
      a.close();
      b.close();
      read.mockRestore();
    }
  });

  it("never shares query work between device or transport authorization scopes", () => {
    const viewers = [
      viewer({ kind: "relay-device", deviceId: "device-a" }),
      viewer({ kind: "relay-device", deviceId: "device-b" }),
      viewer({ kind: "local-device", deviceId: "device-a" }),
      viewer({ kind: "window" }),
    ];
    const read = vi.spyOn(queries, "getWorkspacesByRepo");
    try {
      viewers.forEach((v) => v.subscribe("same-id", "workspaces"));
      read.mockClear();
      invalidate(["workspaces"]);
      expect(read).toHaveBeenCalledTimes(4);
    } finally {
      viewers.forEach((v) => v.close());
      read.mockRestore();
    }
  });

  it("removes filtered-out workspaces even when the same delta contains matching rows", () => {
    const v = viewer();
    testDb
      .prepare(
        "INSERT INTO workspaces (id, repository_id, slug, state, current_session_id) VALUES ('ws-filter', ?, 'filter', 'ready', 'sess-filter')"
      )
      .run(REPO_ID);
    testDb
      .prepare(
        "INSERT INTO sessions (id, workspace_id, agent_harness, status) VALUES ('sess-filter', 'ws-filter', 'claude-code', 'idle')"
      )
      .run();
    try {
      v.subscribe("filtered", "workspaces", { state: "ready" });
      v.frames.length = 0;
      testDb.prepare("UPDATE workspaces SET state = 'archived' WHERE id = 'ws-filter'").run();
      invalidate(["workspaces"], { sessionIds: [SESS_ID, "sess-filter"] });
      expect(v.frames).toHaveLength(1);
      expect(v.frames[0]).toMatchObject({
        type: "q:delta",
        id: "filtered",
        removed: ["ws-filter"],
      });
      expect(v.frames[0].upserted?.map((ws) => ws.id)).toEqual([WS_ID]);
    } finally {
      v.close();
      testDb.prepare("DELETE FROM workspaces WHERE id = 'ws-filter'").run();
    }
  });

  it("sends every visible sibling on one row when multiple chats change", async () => {
    const v = viewer();
    const sibling = "background-chat";
    testDb.prepare("UPDATE sessions SET error_category = NULL WHERE id = ?").run(SESS_ID);
    testDb
      .prepare(
        `INSERT INTO sessions (id, workspace_id, status, last_user_message_at)
      VALUES (?, ?, 'working', '2026-11-24T05:00:00Z')`
      )
      .run(sibling, WS_ID);
    try {
      const chats = [
        {
          id: sibling,
          status: "working",
          error_category: null,
          last_user_message_at: "2026-11-24T05:00:00Z",
        },
        { id: SESS_ID, status: "idle", error_category: null, last_user_message_at: null },
      ];
      expect(await runAsThisComputer(api.workspace, { workspaceId: WS_ID })).toMatchObject({
        chats,
      });
      v.subscribe("siblings", "workspaces");
      expect(v.frames.at(-1)?.data?.flatMap((group) => group.workspaces)).toContainEqual(
        expect.objectContaining({ id: WS_ID, chats })
      );
      invalidate(["workspaces"], { sessionIds: [SESS_ID, sibling] });
      expect(v.frames.at(-1)).toMatchObject({
        type: "q:delta",
        upserted: [{ id: WS_ID, current_session_id: SESS_ID, session_status: "idle", chats }],
      });

      testDb.prepare("UPDATE sessions SET is_hidden = 1 WHERE id = ?").run(sibling);
      invalidate(["workspaces"], { sessionIds: [sibling] });
      const hidden = v.frames.at(-1);
      const rows = hidden?.upserted ?? hidden?.data?.flatMap((group) => group.workspaces);
      expect(rows).toContainEqual(expect.objectContaining({ id: WS_ID, chats: [chats[1]] }));
    } finally {
      v.close();
      testDb.prepare("DELETE FROM sessions WHERE id = ?").run(sibling);
    }
  });

  it("falls back to a full snapshot when a removed session cannot locate its workspace", () => {
    const v = viewer();
    try {
      v.subscribe("snapshot", "workspaces");
      v.frames.length = 0;
      invalidate(["workspaces"], { sessionIds: [SESS_ID, "removed-session"] });
      expect(v.frames).toHaveLength(1);
      expect(v.frames[0].type).toBe("q:snapshot");
    } finally {
      v.close();
    }
  });
});

describe("client liveness probes", () => {
  it("echoes the probe through an authenticated real WebSocket without creating a subscription", async () => {
    const { ws } = await connectAndAuth();
    try {
      expect(await sendAndReceive(ws, { type: "ping", id: "probe-1" }, "pong")).toEqual({
        type: "pong",
        id: "probe-1",
      });
      const response = await sendAndReceive(
        ws,
        { type: "q:request", id: "after-probe", resource: "workspaces" },
        "q:response"
      );
      expect(response.id).toBe("after-probe");
    } finally {
      ws.close();
    }
  });
});

describe("missing resource snapshots", () => {
  it("serializes absent sessions as explicit null for both reads and subscriptions", async () => {
    const { ws } = await connectAndAuth();
    try {
      for (const type of ["q:request", "q:subscribe"]) {
        const response = await sendAndReceive(
          ws,
          { type, id: "missing", resource: "session", params: { sessionId: "missing" } },
          type === "q:request" ? "q:response" : "q:snapshot"
        );
        expect(response).toHaveProperty("data", null);
      }
    } finally {
      ws.close();
    }
  });
});
