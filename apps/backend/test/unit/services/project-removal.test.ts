import { wireTestTurnNotices } from "../../fixtures/turn-notices";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as api from "@shared/api/repos";
import { sessionEvents } from "@shared/api/sessions";
import { SCHEMA_SQL } from "@shared/schema";
import { CLOUD_PROJECT_REMOVAL_REASON } from "@shared/types/repository";
import handlers from "../../../src/api/repos";
import { getAllRepositories } from "../../../src/db";
import { groupWorkspacesByRepo } from "../../../src/lib/workspace-grouping";
import { admitTurn, claimTurn, forgetChatTurns } from "../../../src/services/agent/chat-turn";
import { createAgentEventHandler } from "../../../src/services/agent/event-handler";
import { _reset, dropConnection, subscribe } from "../../../src/services/streams";
import {
  changeWorkspaceState,
  deleteEmptyUnnamedProjects,
} from "../../../src/services/workspace-lifecycle";
import { operations } from "../../helpers";

let db: Database.Database;
const invalidate = vi.hoisted(() => vi.fn());
const closeBrowserSession = vi.hoisted(() => vi.fn());
vi.mock("../../../src/services/agent", () => ({ closeBrowserSession }));
let events: ReturnType<typeof createAgentEventHandler>;
const frames: { type: string; id: string; seq: number }[] = [];
vi.mock("../../../src/lib/database", () => ({
  getDatabase: () => db,
  canonicalDatabaseFile: () => ":memory:",
}));
vi.mock("../../../src/services/query-engine", () => ({ invalidate }));
vi.mock("../../../src/services/pr-snapshot.service", () => ({
  refreshPrSnapshotForSession: vi.fn(),
}));
vi.mock("../../../src/services/ws.service", () => ({
  sendFrame: (_id: string, frame: (typeof frames)[number]) => frames.push(frame),
}));

const call = operations(handlers);
async function preview(repoId: string) {
  const result = await call(api.repoRemoval, { repoId });
  if (result.step !== "remove") throw new Error("Expected a removal confirmation");
  return result;
}
const review = (repoId: string) => call(api.repoRemoval, { repoId, includeOpen: true });
const archive = (repoId: string, workspaceIds: string[]) =>
  call(api.archiveRepoWorkspaces, { repoId, workspaceIds });
const remove = (repoId: string, confirmed: api.RepoRemovalConfirmation) =>
  call(api.removeRepo, { repoId, confirmed });

function finishTurn(sessionId: string) {
  events.handle({
    sessionId,
    seq: 1,
    event: { type: "turn.ended", sessionId, turnId: "turn", stopReason: "end_turn", timestamp: 1 },
  });
}

beforeEach(() => {
  invalidate.mockClear();
  closeBrowserSession.mockClear();
  frames.length = 0;
  _reset();
  forgetChatTurns();
  events = createAgentEventHandler();
  wireTestTurnNotices({ stored: events.turnStored });
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA_SQL);
});
afterEach(() => db.close());

it("removes only this project's archived history and local automation links, keeping its files", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(path.join(tmpdir(), "deus-project-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, ".deus", "one"), { recursive: true });
  const files = [path.join(root, "project.txt"), path.join(root, ".deus", "one", "work.txt")];
  for (const file of files) writeFileSync(file, "keep");

  db.prepare("INSERT INTO repositories (id, name, root_path) VALUES ('removed', 'Local', ?)").run(
    root
  );
  db.exec(`
    INSERT INTO repositories (id, name) VALUES ('kept', 'Other');
    INSERT INTO workspaces (id, repository_id, slug, state) VALUES
      ('one', 'removed', 'one', 'archived'), ('two', 'removed', 'two', 'archived'),
      ('other', 'kept', 'other', 'ready');
    INSERT INTO sessions (id, workspace_id, is_hidden) VALUES
      ('first', 'one', 0), ('second', 'one', 1), ('third', 'two', 0), ('other', 'other', 0);
    INSERT INTO messages (id, session_id, role, turn_id) SELECT id, id, 'user', id FROM sessions;
    INSERT INTO turns (turn_id, session_id, ended_at) SELECT id, id, 1 FROM sessions;
    INSERT INTO parts (id, message_id, session_id, type) SELECT id, id, session_id, 'text' FROM messages;
    INSERT INTO compactions (compaction_id, turn_id, session_id, status)
      SELECT session_id, turn_id, session_id, 'completed' FROM turns;
    INSERT INTO automations (id, name, prompt, environment, repository_id, workspace_id) VALUES
      ('a', 'Daily', 'task', 'env-a', 'removed', 'one'), ('b', 'Weekly', 'task', 'env-b', 'kept', 'other');
    INSERT INTO automation_runs (id, automation_id, provider_session_id, workspace_id, session_id) VALUES
      ('run-a', 'a', 'platform-a', 'one', 'first'), ('run-b', 'b', 'platform-b', 'other', 'other'),
      ('run-c', 'a', 'platform-c', 'two', NULL), ('run-d', 'a', 'platform-d', NULL, 'second');
  `);

  const counts = { archivedWorkspaces: 2, chats: 3, automations: 1, artifacts: 0 };
  expect(groupWorkspacesByRepo([], getAllRepositories(db))).toContainEqual(
    expect.objectContaining({ repo_id: "removed", removal: "offered" })
  );
  const confirmed = await preview("removed");
  expect(confirmed).toEqual({ step: "remove", rootPath: root, folderExists: true, counts });
  await remove("removed", confirmed);

  expect(db.prepare("SELECT id FROM repositories").pluck().all()).toEqual(["kept"]);
  for (const [table, key] of [
    ["workspaces", "id"],
    ["sessions", "id"],
    ["messages", "id"],
    ["turns", "turn_id"],
    ["parts", "id"],
    ["compactions", "compaction_id"],
  ]) {
    expect(db.prepare(`SELECT ${key} FROM ${table}`).pluck().all(), table).toEqual(["other"]);
  }
  for (const file of files) expect(readFileSync(file, "utf8")).toBe("keep");
  expect(
    db.prepare("SELECT id, repository_id, workspace_id FROM automations ORDER BY id").all()
  ).toEqual([
    { id: "a", repository_id: null, workspace_id: null },
    { id: "b", repository_id: "kept", workspace_id: "other" },
  ]);
  expect(
    db
      .prepare(
        "SELECT id, provider_session_id, workspace_id, session_id FROM automation_runs ORDER BY id"
      )
      .all()
  ).toEqual([
    { id: "run-a", provider_session_id: "platform-a", workspace_id: null, session_id: null },
    { id: "run-b", provider_session_id: "platform-b", workspace_id: "other", session_id: "other" },
    { id: "run-c", provider_session_id: "platform-c", workspace_id: null, session_id: null },
    { id: "run-d", provider_session_id: "platform-d", workspace_id: null, session_id: null },
  ]);
  expect(invalidate).toHaveBeenCalledExactlyOnceWith([
    "workspaces",
    "sessions",
    "session",
    "repos",
    "automations",
    "automationRuns",
  ]);
});

it("removes a project with no workspaces or folder, and reports a missing project", async () => {
  db.exec("INSERT INTO repositories (id, name) VALUES ('r', 'remote')");
  expect(groupWorkspacesByRepo([], getAllRepositories(db))[0].removal).toBe("offered");
  const counts = { archivedWorkspaces: 0, chats: 0, automations: 0, artifacts: 0 };
  const confirmed = await preview("r");
  expect(confirmed).toEqual({ step: "remove", rootPath: null, folderExists: false, counts });
  await remove("r", confirmed);
  await expect(preview("r")).rejects.toMatchObject({ statusCode: 404 });
  await expect(remove("r", confirmed)).rejects.toMatchObject({ statusCode: 404 });
});

it("offers only this project's open local workspaces for archive and still requires a new confirmation", async () => {
  db.exec(`
    INSERT INTO repositories (id, name) VALUES ('r', 'Project'), ('other', 'Other');
    INSERT INTO workspaces (id, repository_id, slug, state, status) VALUES
      ('a', 'r', 'one', 'error', 'in-progress'), ('b', 'r', 'two', 'ready', 'in-review'),
      ('c', 'r', 'old', 'archived', 'done'), ('d', 'other', 'other', 'ready', 'in-progress');
    INSERT INTO sessions (id, workspace_id) VALUES ('chat', 'a');
  `);
  expect(await review("r")).toEqual({ step: "archive", workspaceIds: ["a", "b"] });
  await expect(preview("r")).rejects.toThrow("Archive the remaining 2 workspaces first.");
  await archive("r", ["a", "b"]);
  expect(closeBrowserSession).toHaveBeenCalledExactlyOnceWith("chat");
  expect(invalidate).toHaveBeenCalledExactlyOnceWith(["workspaces"]);
  // Archiving says nothing about how far the work got.
  expect(
    db.prepare("SELECT status FROM workspaces WHERE state='archived' ORDER BY id").pluck().all()
  ).toEqual(["in-progress", "in-review", "done"]);
  const after = await preview("r");
  expect(after.counts).toEqual({ archivedWorkspaces: 3, chats: 1, automations: 0, artifacts: 0 });
  await remove("r", after);
  expect(db.prepare("SELECT id FROM workspaces").pluck().all()).toEqual(["d"]);
});

it("rechecks the whole group after earlier workspace operations and rolls back a failed archive", async () => {
  db.exec(`
    INSERT INTO repositories (id, name) VALUES ('r', 'Project');
    INSERT INTO workspaces (id, repository_id, slug, state) VALUES
      ('a', 'r', 'one', 'ready'), ('b', 'r', 'two', 'ready');
    INSERT INTO sessions (id, workspace_id) VALUES ('chat', 'b');
  `);
  expect(await review("r")).toEqual({ step: "archive", workspaceIds: ["a", "b"] });
  await expect(archive("r", ["a"])).rejects.toThrow("open workspaces changed");
  await expect(archive("r", ["a", "other"])).rejects.toThrow("open workspaces changed");
  const previous = changeWorkspaceState("b", async () => {
    claimTurn("chat", "turn");
  });
  await expect(archive("r", ["a", "b"])).rejects.toThrow("still active");
  await previous;
  finishTurn("chat");
  invalidate.mockClear();
  db.exec(`CREATE TRIGGER fail_second BEFORE UPDATE OF state ON workspaces
    WHEN NEW.id = 'b' BEGIN SELECT RAISE(ABORT, 'second archive failed'); END;`);
  await expect(archive("r", ["a", "b"])).rejects.toThrow("second archive failed");
  expect(await review("r")).toEqual({ step: "archive", workspaceIds: ["a", "b"] });
  expect(closeBrowserSession).not.toHaveBeenCalled();
  expect(invalidate).not.toHaveBeenCalled();
});

it("reconfirms a newly published artifact and removes its versions and comments", async () => {
  db.exec(`
    INSERT INTO repositories (id, name) VALUES ('r', 'Project');
    INSERT INTO workspaces (id, repository_id, slug, state) VALUES ('w', 'r', 'one', 'archived');
  `);
  const original = await preview("r");
  db.exec(`
    INSERT INTO artifacts (id, workspace_id, directory, title, created_at_ms, updated_at_ms)
      VALUES ('a', 'w', 'test', 'Demo', 1, 1);
    INSERT INTO artifact_versions (artifact_id, version, title, digest, size_bytes, created_at_ms)
      VALUES ('a', 1, 'Demo', 'abc', 123, 1);
    INSERT INTO artifact_comments (id, artifact_id, version, number, comment, mark_json, created_at_ms, updated_at_ms)
      VALUES ('c', 'a', 1, 1, 'Feedback', '{}', 1, 1);
  `);
  await expect(remove("r", original)).rejects.toThrow("This project changed");
  const current = await preview("r");
  expect(current.counts.artifacts).toBe(1);
  await remove("r", current);
  for (const table of ["artifacts", "artifact_versions", "artifact_comments"])
    expect(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()).toBe(0);
  expect(invalidate).toHaveBeenCalledWith(["artifacts", "artifactDetail", "artifactComments"]);
});

it("does not offer bulk archive with an active chat, unfinished setup, failed start or cloud workspace", async () => {
  db.exec(`
    INSERT INTO repositories (id, name) VALUES ('r', 'Project');
    INSERT INTO workspaces (id, repository_id, slug, state) VALUES
      ('a', 'r', 'one', 'ready'), ('b', 'r', 'two', 'initializing');
    INSERT INTO sessions (id, workspace_id, is_hidden) VALUES ('chat', 'a', 1);
  `);
  await expect(review("r")).rejects.toThrow("Wait for workspace setup");
  db.exec("UPDATE workspaces SET state = 'error' WHERE id = 'b'");
  await expect(review("r")).rejects.toThrow("failed workspace start");
  db.exec("UPDATE workspaces SET state = 'ready', setup_status = 'running' WHERE id = 'b'");
  await expect(review("r")).rejects.toThrow("Wait for workspace setup");
  db.exec("UPDATE workspaces SET setup_status = 'none' WHERE id = 'b'");
  claimTurn("chat", "turn");
  await expect(review("r")).rejects.toThrow("A chat in this project is still active");
  db.exec("UPDATE workspaces SET state = 'archived', kind = 'cloud' WHERE id = 'b'");
  await expect(review("r")).rejects.toThrow(CLOUD_PROJECT_REMOVAL_REASON);
  expect(invalidate).not.toHaveBeenCalled();
});

it("checks a missing local folder when the removal confirmation opens", async ({
  onTestFinished,
}) => {
  const parent = mkdtempSync(path.join(tmpdir(), "deus-missing-project-"));
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
  const root = path.join(parent, "gone");
  db.prepare("INSERT INTO repositories (id, name, root_path) VALUES ('r', 'Project', ?)").run(root);
  const confirmed = await preview("r");
  expect(confirmed).toMatchObject({ rootPath: root, folderExists: false });
  mkdirSync(root);
  expect(await preview("r")).toMatchObject({ folderExists: true });
  await remove("r", confirmed);
  expect(db.prepare("SELECT id FROM repositories").all()).toEqual([]);
});

it.each([
  ["ready", "worktree", "Archive the remaining workspace first."],
  ["ready", "cloud", CLOUD_PROJECT_REMOVAL_REASON],
  ["archived", "cloud", CLOUD_PROJECT_REMOVAL_REASON],
])("rechecks a %s %s workspace added after the dialog opens", async (state, kind, reason) => {
  db.exec("INSERT INTO repositories (id, name) VALUES ('r', 'project')");
  const confirmed = await preview("r");
  db.prepare(
    "INSERT INTO workspaces (id, repository_id, slug, state, kind) VALUES ('w', 'r', 'w', ?, ?)"
  ).run(state, kind);
  expect(groupWorkspacesByRepo([], getAllRepositories(db))[0].removal).toBe(
    kind === "cloud" ? "cloud" : "offered"
  );
  await expect(preview("r")).rejects.toThrow(reason);
  await expect(remove("r", confirmed)).rejects.toThrow(reason);
  expect(db.prepare("SELECT id FROM workspaces").all()).toEqual([{ id: "w" }]);
  expect(invalidate).not.toHaveBeenCalled();
});

it.each([
  [
    "an archived workspace gains a chat",
    "INSERT INTO sessions (id, workspace_id) VALUES ('late', 'w')",
  ],
  [
    "another archived workspace appears",
    "INSERT INTO workspaces (id, repository_id, slug, state) VALUES ('new', 'r', 'new', 'archived')",
  ],
  [
    "an automation links to the project",
    "INSERT INTO automations (id, name, prompt, environment, repository_id) VALUES ('a', 'Daily', 'check', 'env', 'r')",
  ],
  [
    "a folder is attached to the GitHub project",
    "UPDATE repositories SET root_path = '/repos/project' WHERE id = 'r'",
  ],
])("requires confirmation again when %s", async (_when, change) => {
  db.exec(`
    INSERT INTO repositories (id, name, git_origin_url) VALUES ('r', 'project', 'https://github.com/acme/project');
    INSERT INTO workspaces (id, repository_id, slug, state) VALUES ('w', 'r', 'work', 'archived');
  `);
  const confirmed = await preview("r");
  db.exec(change);
  const changed = await preview("r");
  await expect(remove("r", confirmed)).rejects.toMatchObject({
    statusCode: 409,
    message: "This project changed. Review what will be removed and confirm again.",
  });
  expect(await preview("r")).toEqual(changed);
  expect(invalidate).not.toHaveBeenCalled();
  await remove("r", changed);
  expect(db.prepare("SELECT id FROM repositories").all()).toEqual([]);
});

it.each([
  ["working", "working", false],
  ["waiting for an answer", "needs_response", false],
  ["waiting for plan approval", "needs_plan_response", false],
  ["admitted before its first event", "idle", true],
] as const)(
  "keeps an archived chat that is %s until it settles",
  async (_when, status, admitted) => {
    db.exec(`
    INSERT INTO repositories (id, name) VALUES ('r', 'Project'), ('other', 'Other');
    INSERT INTO workspaces (id, repository_id, slug, state) VALUES
      ('w', 'r', 'work', 'archived'), ('other', 'other', 'other', 'ready');
    INSERT INTO sessions (id, workspace_id, is_hidden) VALUES ('s', 'w', 1), ('other', 'other', 0);
  `);
    const confirmed = await preview("r");
    db.prepare("UPDATE sessions SET status = ? WHERE id = 's'").run(status);
    if (admitted) {
      claimTurn("s", "turn");
      admitTurn("s", "turn");
    } else admitTurn("s", "turn", "start");
    const reason = {
      statusCode: 409,
      message:
        "A chat in an archived workspace is still working. Restore the workspace and stop it, or wait for it to finish.",
    };
    await expect(preview("r")).rejects.toMatchObject(reason);
    await expect(remove("r", confirmed)).rejects.toMatchObject(reason);
    expect(db.prepare("SELECT id FROM sessions WHERE id = 's'").get()).toEqual({ id: "s" });
    expect(invalidate).not.toHaveBeenCalled();

    claimTurn("other", "unrelated");
    finishTurn("s");
    expect(await preview("r")).toEqual(confirmed);
    await remove("r", confirmed);
    expect(db.prepare("SELECT id FROM sessions").pluck().all()).toEqual(["other"]);
  }
);

it("resets a reconnecting reader of each deleted chat and keeps another chat's replay", async () => {
  db.exec(`
    INSERT INTO repositories (id, name) VALUES ('r', 'Project'), ('other', 'Other');
    INSERT INTO workspaces (id, repository_id, slug, state) VALUES
      ('w', 'r', 'work', 'archived'), ('other', 'other', 'other', 'ready');
    INSERT INTO sessions (id, workspace_id) VALUES ('first', 'w'), ('second', 'w'), ('kept', 'other');
  `);
  const chats = ["first", "second", "kept"];
  for (const sessionId of chats) subscribe("window", sessionId, sessionEvents, { sessionId });
  const cursors = frames.splice(0);
  dropConnection("window");
  for (const sessionId of chats) finishTurn(sessionId);
  await remove("r", await preview("r"));
  for (const { id, seq } of cursors) subscribe("back", id, sessionEvents, { sessionId: id }, seq);
  const received = (id: string) =>
    frames.filter((frame) => frame.id === id).map((frame) => frame.type);
  expect(received("first")).toEqual(["q:reset", "q:subscribed"]);
  expect(received("second")).toEqual(["q:reset", "q:subscribed"]);
  expect(received("kept")).toEqual(["q:event", "q:subscribed"]);
});

it("at startup unlinks automations and deletes only unnamed projects without workspaces", () => {
  db.exec(`
    DROP TRIGGER validate_project_insert;
    INSERT INTO repositories (id, name) VALUES ('blank', ''), ('used', ''), ('empty', 'Named');
    INSERT INTO workspaces (id, repository_id, slug, state) VALUES ('w', 'used', 'work', 'archived');
    INSERT INTO automations (id, name, prompt, environment, repository_id)
      SELECT id, 'Check', 'check', 'env', id FROM repositories;
  `);
  db.exec(SCHEMA_SQL);
  deleteEmptyUnnamedProjects();
  expect(invalidate).toHaveBeenCalledExactlyOnceWith(["workspaces", "repos", "automations"]);
  expect(db.prepare("SELECT id FROM repositories ORDER BY id").pluck().all()).toEqual([
    "empty",
    "used",
  ]);
  expect(db.prepare("SELECT id FROM workspaces").pluck().all()).toEqual(["w"]);
  expect(db.prepare("SELECT id, repository_id FROM automations ORDER BY id").all()).toEqual([
    { id: "blank", repository_id: null },
    { id: "empty", repository_id: "empty" },
    { id: "used", repository_id: "used" },
  ]);
});
