import { globSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  boardAttachmentText as boardAttachmentTextOp,
  createBoard as createBoardOp,
  renameBoard as renameBoardOp,
  updateBoardModels as updateBoardModelsOp,
} from "@shared/api/boards";
import { BOARD_HTML_MAX_BYTES } from "@shared/boards";
import { SCHEMA_SQL } from "@shared/schema";
import boardsApi from "../../../src/api/boards";
import { createChat } from "../../../src/db";
import { ValidationError } from "../../../src/lib/errors";
import { questionCandidates } from "../../../src/services/boards/questions";
import { boardSource } from "../../../src/services/boards/tools";
import * as store from "../../../src/services/boards/store";
import { coordinatorTeam } from "../../../src/services/boards/team";
import * as agents from "../../../src/services/agent/service";
import * as queryEngine from "../../../src/services/query-engine";
import * as workspaceInit from "../../../src/services/workspace-init.service";
import { insertBoard, operations } from "../../helpers";

import {
  attachmentImageParts,
  pruneBoardAttachments,
  readBoardAttachmentText,
  withAttachments,
} from "../../../src/services/boards/attachments";
import { resolveBrowserFile } from "../../../src/services/browser-files";

let db: Database.Database;
let dbFile: string;
vi.mock("../../../src/lib/database", () => ({
  getDatabase: () => db,
  canonicalDatabaseFile: () => dbFile,
}));

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  db.exec(`INSERT INTO repositories(id, name) VALUES ('r', 'Project');
    INSERT INTO workspaces(id, repository_id, slug, role, state) VALUES ('w', 'r', 'lead', 'coordinator', 'ready');
    INSERT INTO sessions(id, workspace_id) VALUES ('s', 'w');`);
});
afterEach(() => db.close());

const src = path.resolve(import.meta.dirname, "../../../src");

/** A new post's delivery, up to its send. */
function deliver(board: string) {
  const by = { kind: "person", postId: crypto.randomUUID() } as const;
  const { seq } = store.savePost(board, { body: "Check" }, by).post;
  const delivery = store.beginDelivery(board, seq);
  expect(store.getPost(board, seq).delivery_session_id).toBe(delivery.chat);
  return delivery;
}

it("looks for questions without reading every post on the board", () => {
  const plan = db
    .prepare<
      [string],
      { detail: string }
    >(`EXPLAIN QUERY PLAN SELECT ${questionCandidates("q.board_id = ?")}`)
    .all("board");
  expect(plan.some((step) => step.detail.includes("idx_board_questions"))).toBe(true);
});

it("finds the workspaces a board lists without reading every post, in the list and the channel", () => {
  const { id } = insertBoard(db, "s", "Release");
  const prepare = vi.spyOn(db, "prepare");
  store.listBoards();
  store.channelPage(id);
  const reads = prepare.mock.calls
    .map(([sql]) => sql)
    .filter((sql) => /\bboard_messages\b/.test(sql) && /\bboard_workers\b/.test(sql));
  prepare.mockRestore();
  expect(reads).toHaveLength(2);
  for (const sql of reads) {
    const plan = db.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`);
    const steps = sql.includes("@boardId") ? plan.all({ boardId: id }) : plan.all();
    expect(steps.map((step) => step.detail).join("\n")).toMatch(
      /SEARCH \w+ USING COVERING INDEX idx_board_subjects \(board_id=\?/
    );
  }
});

it("lists under a board only the workspaces its coordinator started, and names every one in the channel", () => {
  const { id } = insertBoard(db, "s", "Release");
  db.exec("INSERT INTO sessions(id, workspace_id, is_hidden) VALUES ('earlier', 'w', 1)");
  const piece = (slug: string, startedBy?: string) => {
    const by = startedBy ? JSON.stringify({ kind: "session", sessionId: startedBy }) : null;
    db.prepare(
      "INSERT INTO workspaces(id, repository_id, slug, state, started_by) VALUES (?, 'r', ?, 'ready', ?)"
    ).run(slug, slug, by);
    db.prepare("INSERT INTO sessions(id, workspace_id) VALUES (?, ?)").run("in-" + slug, slug);
  };
  const mention = (aboutWorkspaceId: string) =>
    store.savePost(id, { body: "News" }, { kind: "bot", aboutWorkspaceId });
  piece("assigned", "s");
  store.assignWorker(id, "assigned", "claude-code:sonnet");
  // A board from before assignments, whose worker a chat now put away started.
  piece("by-mention", "earlier");
  mention("by-mention");
  piece("persons");
  mention("persons");
  piece("workers-own", "in-assigned");
  mention("workers-own");
  expect(store.listBoards()[0]!.workspace_ids).toEqual(["assigned", "by-mention"]);
  expect(Object.keys(store.channelPage(id)!.board.workspaces)).toEqual([
    "assigned",
    "by-mention",
    "persons",
    "workers-own",
  ]);
});

it("keeps a single writer for the board tables", () => {
  const writes =
    /\b(?:insert(?:\s+or\s+\w+)?\s+into|replace\s+into|update(?:\s+or\s+\w+)?|delete\s+from)\s+(?:(?:\w+|"[^"]+"|`[^`]+`|\[[^\]]+\])\s*\.\s*)?["`[]?(?:boards|board_messages|board_workers|board_message_reactions)\b/i;
  for (const sql of [
    'INSERT INTO main."boards"',
    "UPDATE OR IGNORE [main].[board_messages]",
    "DELETE FROM `boards`",
    "DELETE FROM board_message_reactions",
    "INSERT INTO board_workers",
  ])
    expect(writes.test(sql)).toBe(true);
  const writers = globSync("**/*.{ts,tsx,js,mjs,cjs,sql}", { cwd: src }).filter((file) =>
    writes.test(readFileSync(path.join(src, file), "utf8"))
  );
  expect(writers).toEqual(["services/boards/store.ts"]);
});

it("keeps the agent service independent of boards", () => {
  const importsBoard = /(?:from\s*|import\s*(?:\(\s*)?|require\(\s*)["'][^"']*\/boards(?:\/|["'])/;
  const imports = globSync("services/agent/**/*.{ts,tsx,js,mjs,cjs}", { cwd: src }).filter((file) =>
    importsBoard.test(readFileSync(path.join(src, file), "utf8"))
  );
  expect(imports).toEqual([]);
});

it("defaults workspaces to an ordinary role and refuses unknown roles", () => {
  db.exec(
    "INSERT INTO workspaces(id, repository_id, slug, kind) VALUES ('cloud', 'r', 'hosted', 'cloud')"
  );
  expect(db.prepare("SELECT role FROM workspaces WHERE id = 'cloud'").get()).toEqual({
    role: null,
  });
  expect(() => db.exec("UPDATE workspaces SET role = 'other' WHERE id = 'cloud'")).toThrow(/CHECK/);
});

const opus = "claude-code:opus";
it.each([
  ["no worker", opus, []],
  ["a worker twice", opus, [opus, opus]],
  ["a gateway worker", opus, ["gateway:claude-code:rev:opus"]],
  ["a worker on an agent Deus does not run", opus, ["cursor:auto"]],
  ["a worker with no model", opus, ["claude-code:"]],
  ["a coordinator with no agent", "opus", [opus]],
  ["a gateway coordinator", "gateway:claude-code:rev:opus", [opus]],
])("refuses %s when a board is made or changed", async (_, coordinatorModel, workerModels) => {
  const run = operations(boardsApi);
  const models = { coordinatorModel, workerModels };
  await expect(
    run(createBoardOp, { name: "Release", repoId: "r", ...models })
  ).rejects.toMatchObject({ name: "ValidationError" });
  expect(store.listBoards()).toEqual([]);
  const { id: boardId } = insertBoard(db, "s", "Release");
  await expect(run(updateBoardModelsOp, { boardId, ...models })).rejects.toMatchObject({
    name: "ValidationError",
  });
});

it("makes and changes a board with models no list names, reading none, and lands two saves made at once", async () => {
  const lists = [vi.spyOn(agents, "getLocalAgents"), vi.spyOn(queryEngine, "runAsThisComputer")];
  vi.spyOn(workspaceInit, "createLocalWorkspace").mockImplementationOnce(async (_, options) => {
    options!.onInsert!("w");
    return { workspaceId: "w", firstSessionId: "s" };
  });
  const run = operations(boardsApi);
  const { id: boardId } = await run(createBoardOp, {
    name: "Release",
    repoId: "r",
    coordinatorModel: "claude-code:retired",
    workerModels: ["claude-code:gone"],
  });
  const save = (coordinatorModel: string, workerModels: string[]) =>
    run(updateBoardModelsOp, { boardId, coordinatorModel, workerModels });
  await Promise.all([
    save("claude-code:retired", ["claude-code:gone"]),
    save("claude-code:retired", ["claude-code:gone", "codex-app-server:also-gone"]),
  ]);
  expect(store.channelPage(boardId)!.board).toMatchObject({
    coordinator_model: "claude-code:retired",
    worker_models: ["claude-code:gone", "codex-app-server:also-gone"],
  });
  for (const read of lists) expect(read).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

it("reads the chat a delivery would pick, before the first post and after its agent changes", () => {
  const { id } = insertBoard(db, "s", "Release");
  db.exec("UPDATE boards SET delivery_session_id = NULL, coordinator_model = 'claude-code:fable'");
  const shown = () => store.getBoard(id).delivery_session_id;
  const chats = () => db.prepare("SELECT count(*) FROM sessions").pluck().get();
  expect(shown()).toBe("s");
  expect(store.boardsOfChats(["s"])).toEqual([id]);
  // A first message typed in the chat can move it to another agent.
  db.exec("UPDATE sessions SET agent_harness = 'codex-app-server' WHERE id = 's'");
  expect(shown()).toBeNull();
  expect(store.listBoards()[0]!.delivery_session_id).toBeNull();
  // The chat no longer takes posts, and its change is why the board must be read again.
  expect(store.boardsOfChats(["s"])).toEqual([id]);
  expect(chats()).toBe(1);
  const opened = deliver(id).chat;
  expect(opened).not.toBe("s");
  expect(shown()).toBe(opened);
  expect(chats()).toBe(2);
});

it("gives news the board's model only in a workspace with one board, and a post its own board's", () => {
  const { id } = insertBoard(db, "s", "Release");
  db.exec("UPDATE sessions SET board_tools = 1");
  const news = () =>
    coordinatorTeam({
      kind: "session",
      sessionId: "s",
      turnId: "wake",
      harness: "claude-code",
      permissionMode: "plan",
    })!.model;
  expect(news()).toBeUndefined();
  db.exec("UPDATE boards SET coordinator_model = 'claude-code:haiku'");
  expect(news()).toBe("haiku");
  db.exec("UPDATE sessions SET gateway_revision = 'saved'");
  expect(news()).toBeUndefined();
  db.exec("UPDATE sessions SET gateway_revision = NULL, agent_harness = 'codex-app-server'");
  expect(news()).toBeUndefined();
  // Only the sibling runs this chat's agent. That does not make it the board the news is for.
  const other = insertBoard(db, "s", "Other").id;
  db.prepare("UPDATE boards SET coordinator_model = 'codex-app-server:y' WHERE id = ?").run(other);
  expect(news()).toBeUndefined();
  expect(deliver(other)).toMatchObject({ chat: "s", model: "y" });
  expect(deliver(id)).toMatchObject({ model: "haiku" });
});

it("keeps the coordinator chat within a provider and starts a fresh one when the provider changes", () => {
  const { id } = insertBoard(db, "s", "Release");
  const update = (coordinatorModel: string) =>
    store.updateBoardModels({
      boardId: id,
      coordinatorModel,
      workerModels: ["claude-code:sonnet"],
    });
  update("claude-code:fable");
  expect(deliver(id).chat).toBe("s");
  store.savePost(id, { body: "Build" }, { kind: "person", postId: "original" });
  update("codex-app-server:gpt-5");
  const board = store.getBoard(id);
  expect(board.delivery_harness).toBe("codex-app-server");
  expect(deliver(id).chat).toBe(board.delivery_session_id);
  expect(store.getPost(id, 1).delivery_session_id).toBe("s");
  // The first chat still holds that post's receipt.
  expect(store.boardsOfChats(["s"])).toEqual([id]);
  const chats = () =>
    db.prepare("SELECT count(*) FROM sessions WHERE workspace_id = 'w'").pluck().get();
  expect(chats()).toBe(2);
  update("claude-code:fable");
  expect(store.getBoard(id).delivery_session_id).toBe("s");
  expect(chats()).toBe(2);
  // A first message typed in the chat itself can move it to another agent.
  db.exec("UPDATE sessions SET agent_harness = 'gemini' WHERE workspace_id = 'w'");
  const opened = deliver(id).chat;
  expect(store.getBoard(id)).toMatchObject({
    delivery_session_id: opened,
    delivery_harness: "claude-code",
  });
  expect(chats()).toBe(3);
});

it("refuses stale assignments and cleans up worker links when the coordinator project goes away", () => {
  const { id } = insertBoard(db, "s", "Release");
  db.exec(`INSERT INTO repositories(id, name) VALUES ('elsewhere', 'Another');
    INSERT INTO workspaces(id, repository_id, slug) VALUES ('worker', 'elsewhere', 'check');`);
  store.updateBoardModels({
    boardId: id,
    coordinatorModel: "claude-code:fable",
    workerModels: ["claude-code:sonnet"],
  });
  expect(() => store.assignWorker(id, "worker", "claude-code:opus")).toThrow(/changed/);
  store.assignWorker(id, "worker", "claude-code:sonnet");
  db.exec("DELETE FROM repositories WHERE id = 'r'");
  expect(db.prepare("SELECT * FROM board_workers").all()).toEqual([]);
  expect(db.prepare("SELECT id FROM workspaces").all()).toEqual([{ id: "worker" }]);
});

it("pages roots by sequence and agents by last activity, with atomic root summaries", () => {
  const id = insertBoard(db, "s", "Release").id;
  const bot = { kind: "bot" } as const;
  const post = (body: string, thread?: number) => store.savePost(id, { body, thread }, bot).post;
  post("Checks");
  for (let i = 0; i < 40; i++) post("Update " + i);
  post("Green", 1);
  store.savePost(id, { body: "Thanks", thread: 1 }, { kind: "person", postId: "p" });
  expect(store.readChannel(id)).toHaveLength(40);
  expect(store.readChannel(id, 2)).toMatchObject([{ seq: 1, reply_count: 2, last_seq: 43 }]);
  expect(store.readThreads(id, 41)).toMatchObject([{ seq: 1, last_line: "Thanks" }]);
  expect(() => post("Nested", 42)).toThrow(/reply/);
  expect(store.getBoard(id).last_seq).toBe(43);
  expect(store.readChannel(id, 2)[0]?.last_reply_at).toBe(store.getPost(id, 43).created_at);
});

it("keeps the board and subject when the chat is archived and selects its newest eligible chat for delivery", () => {
  const { id } = insertBoard(db, "s", "Release");
  db.exec("UPDATE sessions SET title = 'Release room' WHERE id = 's'");
  expect(store.getBoard(id)).toMatchObject({
    delivery_session_id: "s",
    delivery_title: "Release room",
    delivery_chat: 1,
    delivery_harness: "claude-code",
  });
  store.savePost(id, { body: "Started" }, { kind: "bot", aboutWorkspaceId: "w" });
  store.savePost(id, { body: "Which checks?" }, { kind: "person", postId: "p" });
  db.exec(`INSERT INTO sessions(id, workspace_id) VALUES ('next', 'w');
    UPDATE sessions SET is_hidden = 1 WHERE id = 's'`);
  expect(store.getBoard(id)).toMatchObject({
    workspace_id: "w",
    delivery_session_id: "next",
    delivery_title: null,
  });
  expect(store.boardForChat("next")).toBe(id);
  store.savePost(id, { body: "All green", thread: 1 }, { kind: "bot" });
  expect(store.beginDelivery(id, 4).chat).toBe("next");
  expect(store.getBoard(id).delivery_session_id).toBe("next");
  expect(store.getPost(id, 2).delivery_session_id).toBe("s");
  expect(
    store.savePost(id, { body: "Which checks?" }, { kind: "person", postId: "p" }).created
  ).toBe(false);
  expect(() => store.savePost(id, { body: "Changed" }, { kind: "person", postId: "p" })).toThrow(
    /different message/
  );
  db.exec("DELETE FROM sessions WHERE id = 's'");
  expect(store.getPost(id, 1)).toMatchObject({
    author_kind: "bot",
    about_workspace_id: "w",
  });
  db.exec("UPDATE workspaces SET state = 'archived' WHERE id = 'w'");
  expect(store.listBoards()).toEqual([]);
  expect(store.getBoard(id).read_only).toBe("archived");
  expect(() => store.savePost(id, { body: "Late" }, { kind: "person", postId: "p3" })).toThrow(
    /archived/
  );
  db.exec("UPDATE workspaces SET state = 'ready' WHERE id = 'w'");
  expect(store.listBoards().map((board) => board.id)).toEqual([id]);
  db.exec("DELETE FROM repositories");
  expect(() => store.getBoard(id)).toThrow(/does not exist/);
  expect(db.prepare("SELECT count(*) AS n FROM board_messages").get()).toEqual({ n: 0 });
});

it("pins the chat’s board tools on first use and keeps a resumed conversation ordinary after promotion", () => {
  db.exec("UPDATE workspaces SET role=NULL WHERE id='w'");
  const used = createChat(db, "w", {});
  const empty = createChat(db, "w", {});
  const resumed = createChat(db, "w", {});
  db.prepare("UPDATE sessions SET agent_session_id='native' WHERE id=?").run(resumed);
  expect(boardSource(used)).toBeUndefined();
  db.exec("UPDATE workspaces SET role='coordinator' WHERE id='w'");
  expect(boardSource(used)).toBeUndefined();
  expect(boardSource(resumed)).toBeUndefined();
  expect(boardSource(empty)).toBeDefined();
  expect(boardSource(createChat(db, "w", {}))).toBeDefined();
  // A chat that will not get them is pinned off (0), never left unpinned.
  const pin = (id: string) =>
    db.prepare("SELECT board_tools FROM sessions WHERE id = ?").pluck().get(id);
  expect([pin(used), pin(resumed), pin(empty)]).toEqual([0, 0, 1]);
});

it("gives a fresh coordinator chat the names and IDs of all its workspace’s boards", () => {
  const choices = ["Build", "QA", "Release"].map((name) => insertBoard(db, "s", name));
  const fresh = createChat(db, "w", {});
  const listed = choices.map(({ name, id }) => `${name} (${id})`).join("\n");
  expect(() => store.boardForChat(fresh)).toThrow(listed);
  for (const { id } of choices) expect(store.boardForChat(fresh, id)).toBe(id);
});

const call = (id: string, name: string, args: Record<string, unknown>) =>
  boardSource(id)!.call(
    name,
    args,
    {
      sessionId: id,
      turnId: "turn",
      harness: "claude-code",
      permissionMode: "bypass_permissions",
    },
    new AbortController().signal
  );

it("shares tools across coordinator chats and checks ownership and archive at call time", async () => {
  expect(boardSource("s")).toBeDefined();
  const first = createChat(db, "w", {}),
    sibling = createChat(db, "w", {});
  const board = insertBoard(db, first, "Release").id;
  await call(sibling, "post_to_board", { board, body: "Ready" });
  expect(store.getPost(board, 1).body).toBe("Ready");
  store.savePost(board, { body: "Continue", thread: 1 }, { kind: "person", postId: "turn" });
  await call(first, "post_to_board", { body: "Answered in the originating thread" });
  await call(sibling, "post_to_board", { body: "From board Release, thread #1. Pasted text" });
  expect(store.getPost(board, 3).thread_seq).toBe(1);
  expect(store.getPost(board, 4).thread_seq).toBeNull();
  insertBoard(db, sibling, "Another board");
  const read = await call(first, "read_board", { thread: 1 });
  expect(read.content).toEqual([
    { type: "text", text: expect.stringContaining("Answered in the originating thread") },
  ]);
  db.exec(
    "INSERT INTO workspaces (id,repository_id,slug,role,state) VALUES ('other','r','other','coordinator','ready')"
  );
  const other = createChat(db, "other", {});
  await expect(call(other, "read_board", { board })).rejects.toThrow(/does not coordinate/);
  const source = boardSource(sibling)!;
  db.exec("UPDATE workspaces SET state = 'archived' WHERE id = 'w'");
  await expect(
    source.call(
      "read_board",
      { board },
      { sessionId: sibling, turnId: "t", harness: "claude-code", permissionMode: "plan" },
      new AbortController().signal
    )
  ).rejects.toThrow("The coordinator workspace is archived.");
  expect(boardSource(sibling)).toBeUndefined();
});

it("lets post_to_board start a fresh top-level thread during a board-delivery turn while keeping default reply behavior", async () => {
  const chat = createChat(db, "w", {});
  const primary = insertBoard(db, chat, "Release").id;
  const secondary = insertBoard(db, chat, "Ops").id;
  store.savePost(primary, { body: "Kickoff" }, { kind: "bot" });
  store.savePost(
    primary,
    { body: "Split this into a new topic", thread: 1 },
    { kind: "person", postId: "turn" }
  );

  // Omitting both thread and new_thread still defaults to replying to the originating thread.
  await call(chat, "post_to_board", { body: "Default reply in thread" });
  expect(store.getPost(primary, 3).thread_seq).toBe(1);

  // Explicit new_thread: false preserves the originating thread reply default.
  await call(chat, "post_to_board", { new_thread: false, body: "Still a reply" });
  expect(store.getPost(primary, 4).thread_seq).toBe(1);

  // Explicit new_thread: true opens a fresh top-level thread on the originating board (even with multiple boards).
  await call(chat, "post_to_board", { new_thread: true, body: "Fresh top-level thread" });
  expect(store.getPost(primary, 5).thread_seq).toBeNull();

  // Explicit new_thread: true also works on another board owned by the workspace.
  await call(chat, "post_to_board", {
    board: secondary,
    new_thread: true,
    body: "Fresh thread on secondary board",
  });
  expect(store.getPost(secondary, 1).thread_seq).toBeNull();

  // Combining new_thread: true with thread is rejected on both delivery and normal turns.
  await expect(
    call(chat, "post_to_board", { new_thread: true, thread: 1, body: "Conflicting" })
  ).rejects.toThrow(/thread or new_thread/);
  await expect(
    boardSource(chat)!.call(
      "post_to_board",
      { board: primary, new_thread: true, thread: 1, body: "Conflicting outside delivery" },
      {
        sessionId: chat,
        turnId: "other-turn",
        harness: "claude-code",
        permissionMode: "bypass_permissions",
      },
      new AbortController().signal
    )
  ).rejects.toThrow(/thread or new_thread/);
});

it("reacts to the delivered reply without posting, and keeps each participant’s reaction independent", async () => {
  const first = "s",
    sibling = createChat(db, "w", {});
  const board = insertBoard(db, first, "Release").id;
  insertBoard(db, sibling, "Second board");
  store.savePost(board, { body: "Ready" }, { kind: "bot" });
  store.savePost(board, { body: "Thanks", thread: 1 }, { kind: "person", postId: "turn" });
  const humanHeart = { emoji: "❤️", author_kind: "person" } as const;
  const coordinatorHeart = { ...humanHeart, author_kind: "bot" } as const;
  store.setReaction(board, 2, humanHeart, true);
  await call(first, "react_to_board", { emoji: "❤️" });
  await call(sibling, "react_to_board", { board, seq: 2, emoji: "❤️" });
  const reactions = store.threadPage(board, 1).replies[0]?.reactions;
  expect(reactions).toHaveLength(2);
  expect(reactions).toEqual(expect.arrayContaining([humanHeart, coordinatorHeart]));
  await call(first, "react_to_board", { emoji: "❤️", action: "remove" });
  expect(store.getBoard(board).last_seq).toBe(2);
  expect(store.getPost(board, 2).reactions).toEqual([humanHeart]);
  expect(() => store.setReaction(board, 99, humanHeart, true)).toThrow(/does not exist/);
  const another = store.listBoards().find((b) => b.id !== board)!;
  await expect(call(first, "react_to_board", { board: another.id, emoji: "👍" })).rejects.toThrow(
    /seq/
  );
  const read = await call(first, "read_board", { thread: 1 });
  const content = read.content[0];
  expect(content?.type === "text" && JSON.parse(content.text).messages[1].reactions).toEqual([
    humanHeart,
  ]);
  db.exec("UPDATE workspaces SET state = 'archived' WHERE id = 'w'");
  expect(() => store.setReaction(board, 2, humanHeart, false)).toThrow(/archived/);
});

it("resolves the same workspace and chat references as rename and refuses unfamiliar ones before posting", async () => {
  const caller = createChat(db, "w", {});
  const board = insertBoard(db, caller, "Release");
  db.exec(
    "INSERT INTO workspaces(id,repository_id,slug,title,state) VALUES ('mobile','r','mars','Mobile verification','ready')"
  );
  createChat(db, "mobile", {});
  createChat(db, "mobile", {});
  const { sessionTools } = await import("../../../src/services/session-tools");
  const host = sessionTools(caller).compose({
    name: "base",
    tools: [],
    async call() {
      throw new Error("Unexpected base call");
    },
  });
  const from = {
    sessionId: caller,
    turnId: "turn",
    harness: "claude-code",
    permissionMode: "bypass_permissions",
  } as const;
  const call = (name: string, args: Record<string, unknown>) =>
    host.call(name, args, from, new AbortController().signal);
  expect((await call("list_sessions", {})).content).toEqual(
    expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("mars") })])
  );
  for (const workspace of ["mars", "mars:2"]) {
    const result = await call("post_to_board", { board: board.id, body: workspace, workspace });
    expect(result.isError).not.toBe(true);
  }
  expect(store.readChannel(board.id).map((post) => post.about_workspace_id)).toEqual([
    "mobile",
    "mobile",
  ]);
  const refused = await call("post_to_board", {
    board: board.id,
    body: "Unknown workspace",
    workspace: "jupiter",
  });
  expect(refused).toMatchObject({
    isError: true,
    content: [{ text: expect.stringMatching(/not_found[\s\S]*mars/) }],
  });
  db.exec(
    "INSERT INTO repositories(id,name) VALUES ('second','Second project'); INSERT INTO workspaces(id,repository_id,slug,state) VALUES ('other-mars','second','mars','ready')"
  );
  createChat(db, "other-mars", {});
  expect(
    await call("post_to_board", { body: "Ambiguous workspace", workspace: "mars" })
  ).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("ambiguous") }] });
  expect(store.getBoard(board.id).last_seq).toBe(2);
});

it("counts distinct subjects across roots and replies and retains the words when a subject goes away", () => {
  const { id } = insertBoard(db, "s", "Release");
  expect(store.channelPage(id)?.board.workspaces).toEqual({});
  db.exec(`INSERT INTO repositories (id, name) VALUES ('mobile-project','Phone');
    INSERT INTO workspaces(id,repository_id,slug,title,state) VALUES ('mobile','mobile-project','mars','Mobile verification','ready')`);
  store.savePost(id, { body: "Build" }, { kind: "bot" });
  store.savePost(id, { body: "Release" }, { kind: "bot", aboutWorkspaceId: "w" });
  expect(store.channelPage(id)?.board.workspaces).toEqual({});
  store.savePost(
    id,
    { body: "Mobile started", thread: 1 },
    { kind: "bot", aboutWorkspaceId: "mobile" }
  );
  const reply = store.savePost(
    id,
    { body: "Mobile passed", thread: 1 },
    { kind: "bot", aboutWorkspaceId: "mobile" }
  ).post;
  expect(store.channelPage(id)?.board.workspaces).toEqual({
    mobile: { name: "Mobile verification", archived: false },
  });
  db.exec("UPDATE workspaces SET title='Phone release', state='archived' WHERE id='mobile'");
  expect(store.channelPage(id)?.board.workspaces.mobile).toEqual({
    name: "Phone release",
    archived: true,
  });
  db.exec("DELETE FROM repositories WHERE id='mobile-project'");
  expect(store.channelPage(id)?.board.workspaces).toEqual({});
  expect(store.getPost(id, reply.seq)).toMatchObject({
    about_workspace_id: null,
    body: "Mobile passed",
  });
  db.exec("DELETE FROM repositories WHERE id='r'");
  expect(store.channelPage(id)).toBeNull();
});

it("keeps each question open through comments and preserves the old count for legacy replies", () => {
  const { id } = insertBoard(db, "s", "Release");
  const bot = { kind: "bot" } as const;
  const post = (body: string, thread?: number) =>
    store.savePost(id, { body, thread }, bot).post.seq;
  const reply = (thread: number) =>
    store.savePost(id, { body: "Answer", thread }, { kind: "person", postId: crypto.randomUUID() });
  const root = post("Choose, @You.");
  const report = post("Documentation for `@you`");
  const other = insertBoard(db, "s", "Build").id;
  store.savePost(other, { body: "@you too?" }, bot);
  const check = (expected: number[]) => {
    const page = store.channelPage(id)!;
    expect(
      Object.fromEntries(store.listBoards().map((board) => [board.id, board.waiting]))
    ).toEqual({ [id]: expected.length, [other]: 1 });
    expect(page.board.waiting).toBe(expected.length);
    for (const row of page.posts) {
      const thread = store.threadPage(id, row.seq);
      expect(row.awaiting).toBe(thread.root.awaiting);
      for (const post of [thread.root, ...thread.replies])
        expect(post.awaiting).toBe(expected.includes(post.seq) ? true : undefined);
    }
  };
  check([root]);
  reply(report);
  check([root]);
  const followUp = post("One more for @you", root);
  check([root, followUp]);
  const comment = reply(root);
  check([root, followUp]);
  // Existing databases have NULL on replies sent before explicit answers.
  db.prepare("UPDATE board_messages SET answer_to = NULL WHERE id = ?").run(comment.post.id);
  check([]);
  const latest = post("And &#64;you?", root);
  check([latest]);
});

it("accepts one answer per question, validates the board and thread, and keeps retries idempotent", async () => {
  const { id } = insertBoard(db, "s", "Release");
  const bot = { kind: "bot" } as const;
  const thread = store.savePost(id, { body: "A status update" }, bot).post.seq;
  const answerTo = store.savePost(id, { body: "@you What size?", thread }, bot).post.seq;
  const other = store.savePost(id, { body: "@you Which format?\n\n1. PDF\n2. Web" }, bot).post.seq;
  expect(store.threadPage(id, other).root.answer_choices).toEqual(["1. PDF", "2. Web"]);
  const person = { kind: "person", postId: crypto.randomUUID() } as const;
  const input = { body: "Compact", thread, answerTo };
  const second = insertBoard(db, "s", "Another board");
  store.savePost(second.id, { body: "Same thread number" }, bot);
  expect(() => store.savePost(second.id, input, person)).toThrow(/question/);
  for (const invalid of [
    { thread: other },
    { thread: undefined },
    { answerTo: thread },
    { answerTo: 99 },
  ]) {
    expect(() => store.savePost(id, { ...input, ...invalid }, person)).toThrow(/question/);
  }
  expect(() => store.savePost(id, input, bot)).toThrow(/question/);
  const answer = store.savePost(id, input, person);
  expect(answer.post.answer_to).toBe(answerTo);
  expect(store.threadPage(id, thread).replies.at(-1)).toMatchObject({
    answer_to: answerTo,
    question_title: "What size?",
    body: "Compact",
  });
  expect(store.savePost(id, input, person).created).toBe(false);
  expect(() => store.savePost(id, { ...input, answerTo: other }, person)).toThrow(
    /different message/
  );
  expect(() => store.savePost(id, input, { ...person, postId: crypto.randomUUID() })).toThrow(
    /question/
  );
  expect(store.getBoard(id).last_seq).toBe(4);
  const read = await call("s", "read_board", { board: id });
  const result = read.content[0];
  expect(result?.type === "text" && JSON.parse(result.text).questions).toEqual(
    expect.arrayContaining([
      { seq: answerTo, thread, title: "What size?", answer_seq: answer.post.seq },
      { seq: other, thread: other, title: "Which format?" },
    ])
  );
});

it("recognizes workspace AVIF and MP4 attachments by their major brand", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "board-brands-"));
  dbFile = path.join(dir, "deus.db");
  const checkout = path.join(dir, ".deus", "lead");
  try {
    await mkdir(checkout, { recursive: true });
    db.prepare("UPDATE repositories SET root_path = ? WHERE id = 'r'").run(dir);
    const attach = async (brand: string) => {
      const box = Buffer.alloc(20);
      box.writeUInt32BE(box.length);
      box.write("ftyp" + brand, 4);
      box.write("isom", 16); // A compatible brand must not override the major brand.
      await writeFile(path.join(checkout, "media.mp4"), box);
      return withAttachments({ workspaceId: "w", paths: ["media.mp4"] }, ([file]) => ({
        created: false,
        mimeType: file!.mimeType,
      }));
    };
    for (const brand of ["isom", "iso6", "mp41", "mp42", "M4V ", "MSNV"])
      expect((await attach(brand)).mimeType).toBe("video/mp4");
    for (const brand of ["avif", "avis"]) expect((await attach(brand)).mimeType).toBe("image/avif");
    for (const brand of ["heic", "mif1", "qt  ", "M4A ", "mp71", "zzzz"])
      await expect(attach(brand)).rejects.toThrow(ValidationError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps one durable copy across retries and removes uncommitted or deleted attachments", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "board-attachments-"));
  dbFile = path.join(dir, "deus.db");
  const snapshots = dbFile + ".board-media";
  const checkout = path.join(dir, ".deus", "lead");
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZkAAAAASUVORK5CYII=",
    "base64"
  );
  const image = {
    name: "capture.png",
    data: bytes.toString("base64"),
    mimeType: "image/png" as const,
  };
  try {
    await mkdir(checkout, { recursive: true });
    db.prepare("UPDATE repositories SET root_path = ? WHERE id = 'r'").run(dir);
    const board = insertBoard(db, "s", "Review").id;
    const publish = (images: (typeof image)[]) =>
      withAttachments({ images }, (files) =>
        store.savePost(board, { body: "" }, { kind: "person", postId: "same" }, files)
      );
    const { post } = await publish([image]);
    const id = post.attachments![0]!.id;
    const reaction = { emoji: "👀", author_kind: "bot" } as const;
    store.setReaction(board, post.seq, reaction, true);
    const expected = {
      reactions: [reaction],
      attachments: [{ id, name: image.name, mimeType: image.mimeType }],
    };
    expect(store.channelPage(board)?.posts[0]).toMatchObject(expected);
    expect(store.threadPage(board, post.seq).root).toMatchObject(expected);
    expect(await publish([image])).toMatchObject({ created: false, post: expected });
    await expect(publish([{ ...image, name: "different.png" }])).rejects.toThrow(
      /different message/
    );
    expect(await readdir(snapshots)).toEqual([id]);
    const source = { kind: "boardAttachment" as const, path: id };
    expect(await readFile((await resolveBrowserFile(source)).realPath)).toEqual(bytes);
    await writeFile(path.join(checkout, "local.png"), bytes);
    await writeFile(path.join(dir, "other.png"), bytes);
    await symlink(path.join(dir, "other.png"), path.join(checkout, "outside.png"));
    await expect(
      withAttachments({ workspaceId: "w", paths: ["local.png", "outside.png"] }, (files) =>
        store.savePost(board, { body: "Review" }, { kind: "bot" }, files)
      )
    ).rejects.toThrow("Invalid file path");
    expect(await readdir(snapshots)).toEqual([id]);
    db.exec("DELETE FROM repositories WHERE id = 'r'");
    await expect(resolveBrowserFile(source)).rejects.toThrow("Attachment not found");
    pruneBoardAttachments();
    await vi.waitFor(async () => expect(await readdir(snapshots)).toEqual([]));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("renames writable boards through the store and API and refuses one in an archived workspace", async () => {
  const runBoardOp = operations(boardsApi);
  const first = insertBoard(db, "s", "Release");
  store.savePost(first.id, { body: "@you ship it?" }, { kind: "bot" });

  // Store rename updates name and preserves waiting count
  expect(store.renameBoard(first.id, "Release desk")).toMatchObject({
    id: first.id,
    name: "Release desk",
    waiting: 1,
  });
  expect(() => store.renameBoard("missing", "Nope")).toThrow(/does not exist/);

  // API operation validates with TitleSchema and trims
  await expect(runBoardOp(renameBoardOp, { boardId: first.id, name: "   " })).rejects.toMatchObject(
    { statusCode: 400 }
  );
  await expect(
    runBoardOp(renameBoardOp, { boardId: first.id, name: "Two\nlines" })
  ).rejects.toMatchObject({ statusCode: 400 });
  await expect(
    runBoardOp(renameBoardOp, { boardId: first.id, name: "  Shipping lane  " })
  ).resolves.toMatchObject({ id: first.id, name: "Shipping lane", waiting: 1 });

  // Archived workspace refuses both API and store renames
  db.exec("UPDATE workspaces SET state = 'archived' WHERE id = 'w'");
  expect(() => store.renameBoard(first.id, "After archive")).toThrow(
    "The coordinator workspace is archived."
  );
  await expect(
    runBoardOp(renameBoardOp, { boardId: first.id, name: "After archive" })
  ).rejects.toMatchObject({ statusCode: 409 });
});

it("stages standalone HTML artifacts, validates safety limits, skips them in image delivery, and serves them via boardAttachmentText", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "board-html-artifacts-"));
  dbFile = path.join(dir, "deus.db");
  const checkout = path.join(dir, ".deus", "lead");
  const runBoardOp = operations(boardsApi);
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZkAAAAASUVORK5CYII=",
    "base64"
  );
  const htmlDoc =
    "<!DOCTYPE html><html><head><title>  Audit &amp; Metrics  </title></head><body><h1>Dashboard</h1></body></html>";

  try {
    await mkdir(checkout, { recursive: true });
    db.prepare("UPDATE repositories SET root_path = ? WHERE id = 'r'").run(dir);
    const board = insertBoard(db, "s", "Artifacts").id;
    const otherBoard = insertBoard(db, "s", "Other").id;

    await writeFile(path.join(checkout, "dashboard.html"), htmlDoc, "utf8");
    await writeFile(path.join(checkout, "shot.png"), pngBytes);
    await writeFile(path.join(checkout, "empty.html"), "");
    await writeFile(path.join(checkout, "plain.html"), "Just plain text without any markup.");
    await writeFile(path.join(checkout, "nul.html"), Buffer.from("<div>hi\x00there</div>"));
    await writeFile(
      path.join(checkout, "bad-utf8.html"),
      Buffer.from([0x3c, 0x70, 0x3e, 0xff, 0xfe])
    );
    await writeFile(
      path.join(checkout, "huge.html"),
      "<div>" + "x".repeat(BOARD_HTML_MAX_BYTES + 32) + "</div>"
    );

    // Reject empty, plain text, NUL bytes, invalid UTF-8, and oversized HTML
    for (const bad of ["empty.html", "plain.html", "nul.html", "bad-utf8.html", "huge.html"]) {
      await expect(
        withAttachments({ workspaceId: "w", paths: [bad] }, (files) =>
          store.savePost(board, { body: "Bad" }, { kind: "bot" }, files)
        )
      ).rejects.toThrow(ValidationError);
    }

    // Attach valid HTML + PNG together
    const { post } = await withAttachments(
      { workspaceId: "w", paths: ["dashboard.html", "shot.png"] },
      (files) => store.savePost(board, { body: "Matrix ready." }, { kind: "bot" }, files)
    );
    const htmlAtt = post.attachments!.find((a) => a.name === "dashboard.html")!;
    const pngAtt = post.attachments!.find((a) => a.name === "shot.png")!;
    expect(htmlAtt.mimeType).toBe("text/html");
    expect(pngAtt.mimeType).toBe("image/png");

    // attachmentImageParts only includes image/* attachments, never text/html
    const imageParts = await attachmentImageParts(post.attachments!);
    expect(imageParts).toHaveLength(1);
    expect(imageParts[0]!.mimeType).toBe("image/png");

    // Remove the original checkout file — snapshot still loads via boardAttachmentText (archival-safe!)
    await rm(path.join(checkout, "dashboard.html"));
    const fetched = await runBoardOp(boardAttachmentTextOp, {
      boardId: board,
      attachmentId: htmlAtt.id,
    });
    expect(fetched).toEqual({
      id: htmlAtt.id,
      name: "dashboard.html",
      title: "Audit & Metrics",
      content: htmlDoc,
      sizeBytes: Buffer.byteLength(htmlDoc, "utf8"),
    });

    // Rejects non-HTML attachments, wrong boardId, and missing attachmentId
    await expect(readBoardAttachmentText(board, pngAtt.id)).rejects.toThrow(ValidationError);
    await expect(
      runBoardOp(boardAttachmentTextOp, { boardId: otherBoard, attachmentId: htmlAtt.id })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      runBoardOp(boardAttachmentTextOp, {
        boardId: board,
        attachmentId: "00000000-0000-4000-8000-000000000000",
      })
    ).rejects.toMatchObject({ statusCode: 404 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
