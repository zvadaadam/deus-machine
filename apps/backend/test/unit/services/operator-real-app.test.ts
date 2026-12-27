// The session tools' host against the backend's own modules: its database, turn records, queue,
// open questions and operations. Nothing is stood in for (no `vi.mock`). What needs an engine
// (a turn that starts or stops) is in `assistant-path.test.ts`.
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionCaller } from "@zvada/agent-server/operator";
import { Registry } from "../../../src/api/registry";
import sessionHandlers from "../../../src/api/sessions";
import workspaceHandlers from "../../../src/api/workspaces";
import { closeDatabase, getDatabase, initDatabase } from "../../../src/lib/database";
import { claimTurn, forgetChatTurns } from "../../../src/services/agent/chat-turn";
import { queuedMessages, resetQueues } from "../../../src/services/agent/queue";
import { clearAll, pendingFor, relay } from "../../../src/services/agent/tool-relay";
import { _resetOperator, operatorTools } from "../../../src/services/operator";
import { createDeusHost } from "../../../src/services/operator/host";
import { serveOperations } from "../../../src/services/query-engine";
import { wireTestTurnNotices } from "../../fixtures/turn-notices";

vi.hoisted(() => {
  vi.stubEnv("DATABASE_PATH", " "); // Blank is SQLite in memory (`lib/database.ts`).
});

afterAll(() => vi.unstubAllEnvs());

const lead = {
  sessionId: "lead",
  turnId: "lead-turn",
  harness: "claude-code",
  permissionMode: "bypass_permissions",
} as const;
const LEAD: SessionCaller = { kind: "session", ...lead };
const BY_LEAD = { kind: "session", sessionId: "lead" } as const;
const byLead = JSON.stringify(BY_LEAD);

beforeEach(() => {
  wireTestTurnNotices();
  serveOperations(new Registry([...sessionHandlers, ...workspaceHandlers]));
  initDatabase().exec(`
    INSERT INTO repositories (id, name, root_path) VALUES ('r', 'demo-shop', '/repos/demo-shop');
    INSERT INTO workspaces (id, repository_id, slug, state) VALUES
      ('w-lead', 'r', 'lead', 'ready'), ('w-work', 'r', 'work', 'ready');
    INSERT INTO sessions (id, workspace_id, status) VALUES ('lead', 'w-lead', 'idle');
    INSERT INTO sessions (id, workspace_id, status, started_by, agent_harness) VALUES
      ('one', 'w-work', 'idle', '${byLead}', 'claude-code'), ('two', 'w-work', 'idle', '${byLead}', 'claude-code');
    INSERT INTO turns (session_id, turn_id, started_at, ended_at, outcome) VALUES
      ('one', 't1', 1, 2, '{"stopReason":"end_turn"}');
    INSERT INTO messages (id, session_id, role, turn_id) VALUES ('m1', 'one', 'user', 't1');
    INSERT INTO parts (id, message_id, session_id, type, data) VALUES
      ('p1', 'm1', 'one', 'text', '{"id":"p1","messageId":"m1","sessionId":"one","type":"text","text":"Hello"}');
    UPDATE workspaces SET current_session_id = 'two' WHERE id = 'w-work';`);
});
afterEach(() => {
  clearAll();
  resetQueues();
  forgetChatTurns();
  _resetOperator();
  closeDatabase();
});

const ask = (name: string, args: Record<string, unknown>) =>
  operatorTools().call(name, args, lead, new AbortController().signal);

it("lists each chat where the backend's own records put it, and changes no row", async () => {
  const host = createDeusHost();
  claimTurn("one", "t2");
  void relay({
    requestId: "q",
    sessionId: "two",
    method: "askUserQuestion",
    params: { questions: [{ question: "Which?", options: ["a", "b"] }] },
    timeoutMs: 60_000,
  } as never).catch(() => {});
  expect(pendingFor("two")).toHaveLength(1);
  const before = getDatabase().prepare("SELECT total_changes()").pluck().get();
  const list = await host.list(LEAD, {});
  expect(list.map((entry) => [entry.id, entry.chat, entry.status])).toEqual([
    ["lead", 1, "idle"],
    ["one", 1, "working"],
    ["two", 2, "needs_input"],
  ]);
  const view = await host.view(LEAD, "one", {});
  expect(view.turns).toMatchObject([
    { turnId: "t1", outcome: "done", messages: [{ role: "user" }] },
  ]);
  expect(view.running).toBe("t2");
  expect(getDatabase().prepare("SELECT total_changes()").pluck().get()).toBe(before);
});

it("renames through the app's own operation, and refuses an archived chat in its words", async () => {
  await expect(ask("rename", { session: "work:1", name: "Cart" })).resolves.toStrictEqual({
    content: [{ type: "text", text: 'Named "work:1": "Cart".' }],
  });
  const title = getDatabase().prepare("SELECT title FROM sessions WHERE id = 'one'").pluck();
  expect(title.get()).toBe("Cart");
  getDatabase().exec("UPDATE sessions SET is_hidden = 1 WHERE id = 'one'");
  await expect(ask("rename", { session: "work:1", name: "Late" })).resolves.toStrictEqual({
    isError: true,
    content: [
      { type: "text", text: "refused (unsupported): This chat is archived. Nothing was done." },
    ],
  });
  expect(title.get()).toBe("Cart");
});

it("queues behind a running turn with its sender recorded, and refuses to archive it", async () => {
  const host = createDeusHost();
  claimTurn("one", "t2");
  const origin = { ...BY_LEAD, name: "lead:1" };
  await host.queue!(LEAD, "one", { turnId: "t3", message: "Next", origin });
  const unchanged = () =>
    expect(
      queuedMessages("one").items.map(({ text, origin, state }) => ({ text, origin, state }))
    ).toStrictEqual([{ text: "Next", origin, state: "waiting" }]);
  unchanged();
  await expect(host.archive!(LEAD, { kind: "session", id: "one" })).rejects.toMatchObject({
    refusal: { code: "busy" },
  });
  unchanged();
  expect(
    getDatabase().prepare("SELECT is_hidden FROM sessions WHERE id = 'one'").pluck().get()
  ).toBe(0);
  getDatabase().exec("UPDATE sessions SET is_hidden = 1 WHERE id = 'one'");
  await expect(
    host.queue!(LEAD, "one", { turnId: "t4", message: "Late", origin })
  ).rejects.toMatchObject({ refusal: { code: "archived" } });
  unchanged();
});
