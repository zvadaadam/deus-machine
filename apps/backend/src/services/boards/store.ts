import type { ParsedInputOf } from "@shared/api/op";
import type {
  createBoard as createBoardOp,
  renameBoard as renameBoardOp,
  setBoardInstructions as setBoardInstructionsOp,
  updateBoardModels as updateBoardModelsOp,
} from "@shared/api/boards";
import { parseModelValue } from "@shared/models";
import { createChat } from "../../db";
import type { StagedAttachment } from "./attachments";
import { boardQuestionTitle } from "@shared/board-mentions";
import { boardOptions } from "@shared/board-options";
import {
  BOARD_PAGE_SIZE,
  boardReadOnlyReason,
  type Board,
  type BoardAttachment,
  type BoardDetail,
  type BoardListItem,
  type BoardPost,
  type BoardPostInput,
  type BoardThread,
  type BoardReaction,
} from "@shared/boards";
import { isPastedTextKind } from "@shared/pasted-text";
import { holdingTurn } from "../agent/chat-turn";
import { invalidate } from "../query-engine";
import { uuidv7 } from "@shared/lib/uuid";
import { getDatabase } from "../../lib/database";
import { ConflictError, NotFoundError, ValidationError } from "../../lib/errors";
import { HAS_OR_WILL_PIN_BOARD_TOOLS } from "./coordinator";

import { awaitingQuestions, questionCandidates } from "./questions";

const boardCandidates = `(SELECT ${questionCandidates("q.board_id = b.id")}) AS candidates`;

function markAwaiting(posts: BoardPost[], awaiting: ReturnType<typeof awaitingQuestions>) {
  for (const post of posts) {
    if (awaiting.has(post.seq)) post.awaiting = true;
  }
}

// A chat that runs the board's agent.
const runsBoardAgent = `(s.gateway_revision IS NULL
  AND s.agent_harness = substr(b.coordinator_model, 1, instr(b.coordinator_model, ':') - 1))`;
const boardFields = `b.id, b.name, b.workspace_id, b.last_seq, s.id AS delivery_session_id,
  COALESCE(w.title, w.slug) AS coordinator_name,
  CASE WHEN w.state != 'ready' THEN w.state END AS read_only`;
// The chat a board's posts go to: the last one chosen for it while it fits, else the newest that does.
// Keep outer columns in WHERE: Bun's SQLite cannot resolve them in a subquery's ORDER BY.
const eligibleBoardChat = `s.workspace_id = b.workspace_id AND NOT s.is_hidden
  AND s.bot_id IS NULL AND ${HAS_OR_WILL_PIN_BOARD_TOOLS} AND ${runsBoardAgent}`;
const boardTables = `FROM boards b JOIN workspaces w ON w.id = b.workspace_id
  LEFT JOIN sessions s ON s.id = COALESCE(
    (SELECT s.id FROM sessions s WHERE s.id = b.delivery_session_id AND ${eligibleBoardChat}),
    (SELECT s.id FROM sessions s WHERE ${eligibleBoardChat} ORDER BY s.chat DESC LIMIT 1)
  )`;

// Workspaces go newest first: a workspace's id starts with the time it was made.
export function listBoards(): BoardListItem[] {
  return getDatabase()
    .prepare<[], Board & { candidates: string; workspace_ids: string }>(
      `SELECT ${boardFields}, ${boardCandidates}, (SELECT json_group_array(workspace_id) FROM (
         SELECT workspace_id FROM board_workers WHERE board_id = b.id ORDER BY workspace_id DESC)) AS workspace_ids
       ${boardTables} WHERE w.state != 'archived' ORDER BY b.id`
    )
    .all()
    .map(({ candidates, workspace_ids, ...board }) => {
      const waiting = [...awaitingQuestions(candidates).values()];
      const about = new Set(waiting.flatMap((question) => question.about_workspace_id ?? []));
      return {
        ...board,
        waiting: waiting.length,
        waiting_workspace_ids: [...about],
        workspace_ids: JSON.parse(workspace_ids) as string[],
      };
    });
}

/** Any chat of a board's workspace can hold a receipt, or gain or lose the board's posts when it changes. */
export function boardsOfChats(sessionIds: string[]) {
  return getDatabase()
    .prepare<[string], { id: string }>(
      `SELECT DISTINCT b.id FROM boards b JOIN sessions s ON s.workspace_id = b.workspace_id
       WHERE s.id IN (SELECT value FROM json_each(?))`
    )
    .all(JSON.stringify(sessionIds))
    .map((row) => row.id);
}

export function getBoard(id: string) {
  const row = getDatabase()
    .prepare<
      [string],
      Board & { coordinator_model: string }
    >(`SELECT ${boardFields}, b.coordinator_model ${boardTables} WHERE b.id = ?`)
    .get(id);
  if (!row) throw new NotFoundError("This board does not exist.");
  return row;
}

/** The workspaces a channel names: its workers, and any other a post is about, such as one the person started. */
function boardWorkspaces(boardId: string): BoardDetail["workspaces"] {
  const rows = getDatabase()
    .prepare<
      { boardId: string },
      {
        id: string;
        name: string;
        archived: number;
        pr_number: number | null;
        pr_url: string | null;
      }
    >(
      `SELECT w.id, COALESCE(w.title, w.slug) AS name, w.state = 'archived' AS archived,
       w.pr_number, w.pr_url
     FROM (SELECT p.about_workspace_id AS id FROM board_messages p JOIN boards b ON b.id = p.board_id
       WHERE p.board_id = @boardId AND p.about_workspace_id != b.workspace_id
       UNION SELECT workspace_id FROM board_workers WHERE board_id = @boardId) subject
     JOIN workspaces w ON w.id = subject.id
     ORDER BY w.id DESC`
    )
    .all({ boardId });
  return Object.fromEntries(
    rows.map(({ id, name, archived, pr_number, pr_url }) => [
      id,
      {
        name,
        archived: Boolean(archived),
        ...(pr_number && pr_url && { pr: { number: pr_number, url: pr_url } }),
      },
    ])
  );
}

export function channelPage(id: string, before?: number) {
  const row = getDatabase()
    .prepare<
      [string],
      Board & {
        project_name: string;
        coordinator_model: string;
        worker_models: string;
        instructions: string;
        candidates: string;
      }
    >(
      `SELECT ${boardFields}, r.name AS project_name, b.coordinator_model, b.worker_models, b.instructions, ${boardCandidates}
       ${boardTables} JOIN repositories r ON r.id = w.repository_id WHERE b.id = ?`
    )
    .get(id);
  if (!row) return null;
  const { candidates, worker_models, ...fields } = row;
  const awaiting = awaitingQuestions(candidates);
  const board = {
    ...fields,
    worker_models: JSON.parse(worker_models) as string[],
    workspaces: boardWorkspaces(id),
  };
  const posts = withAttachments(readChannel(id, before).reverse());
  markAwaiting(posts, awaiting);
  return { board, posts, questions: [...awaiting.values()].sort((a, b) => a.seq - b.seq) };
}

function writableBoard(id: string) {
  const board = getBoard(id);
  if (board.read_only) throw new ConflictError(boardReadOnlyReason[board.read_only]);
  return board;
}

/** In the same transaction as the workspace. Its first chat is reserved, not yet inserted. */
export function reserveBoard(
  id: string,
  workspaceId: string,
  input: ParsedInputOf<typeof createBoardOp>
) {
  getDatabase()
    .prepare(
      "INSERT INTO boards (id, name, workspace_id, coordinator_model, worker_models) VALUES (?, ?, ?, ?, ?)"
    )
    .run(id, input.name, workspaceId, input.coordinatorModel, JSON.stringify(input.workerModels));
}

export function updateBoardModels({
  boardId,
  coordinatorModel,
  workerModels,
}: ParsedInputOf<typeof updateBoardModelsOp>) {
  const db = getDatabase();
  const opened = db.transaction(() => {
    writableBoard(boardId);
    db.prepare(
      `UPDATE boards SET coordinator_model = COALESCE(?, coordinator_model),
       worker_models = COALESCE(?, worker_models) WHERE id = ?`
    ).run(coordinatorModel ?? null, workerModels ? JSON.stringify(workerModels) : null, boardId);
    return coordinatorModel && coordinatorChat(getBoard(boardId)).opened;
  })();
  // A changed chat pushes its boards too.
  if (opened) invalidate(["workspaces", "sessions"], { sessionIds: [opened] });
  else invalidate(["boards", "boardChannel"], { boardIds: [boardId] });
}

export function setBoardInstructions({
  boardId,
  instructions,
}: ParsedInputOf<typeof setBoardInstructionsOp>) {
  const db = getDatabase();
  db.transaction(() => {
    writableBoard(boardId);
    db.prepare("UPDATE boards SET instructions = ? WHERE id = ?").run(instructions, boardId);
  })();
  invalidate(["boardChannel"], { boardIds: [boardId] });
}

export function assignWorker(boardId: string, workspaceId: string, model: string) {
  // The model list can change while start_session checks the CLI and finds a branch name.
  const inserted = getDatabase()
    .prepare(
      `INSERT INTO board_workers (board_id, workspace_id, model)
     SELECT id, ?, ? FROM boards WHERE id = ?
       AND ? IN (SELECT value FROM json_each(worker_models))`
    )
    .run(workspaceId, model, boardId, model);
  if (!inserted.changes)
    throw new ConflictError("The board's worker models changed. Check whoami and choose again.");
}

export function renameBoard({ boardId, name }: ParsedInputOf<typeof renameBoardOp>) {
  const db = getDatabase();
  db.transaction(() => {
    writableBoard(boardId);
    db.prepare("UPDATE boards SET name = ? WHERE id = ?").run(name, boardId);
  })();
  invalidate(["boards", "boardChannel", "boardThread"], { boardIds: [boardId] });
}

/** The board of this chat's workspace. `model` is the board's own, while this chat runs its agent. */
export function boardForChat(sessionId: string) {
  return getDatabase()
    .prepare<
      [string],
      {
        id: string;
        name: string;
        worker_models: string;
        instructions: string;
        model: string | null;
      }
    >(
      `SELECT b.id, b.name, b.worker_models, b.instructions, CASE WHEN ${runsBoardAgent} THEN b.coordinator_model END AS model
    FROM boards b JOIN sessions s ON s.workspace_id = b.workspace_id WHERE s.id = ? AND NOT s.is_hidden`
    )
    .get(sessionId);
}

/**
 * The board's delivery chat, recorded so it stays the one. It opens one when none fits, or when
 * the chat is on its first turn through a gateway, whose row does not say so yet.
 */
function coordinatorChat(board: ReturnType<typeof getBoard>) {
  const db = getDatabase();
  const { harness, model } = parseModelValue(board.coordinator_model)!;
  const current = board.delivery_session_id;
  const opened =
    !current || holdingTurn(current)?.gateway
      ? createChat(db, board.workspace_id, { harness, select: true })
      : undefined;
  const chat = opened ?? current!;
  db.prepare(
    "UPDATE boards SET delivery_session_id = ? WHERE id = ? AND delivery_session_id IS NOT ?"
  ).run(chat, board.id, chat);
  return { chat, opened, model };
}

/** Pick the post's chat and write its receipt in one step, so the first push shows both. */
export function beginDelivery(boardId: string, seq: number) {
  const { opened, ...delivery } = getDatabase().transaction(() => {
    const board = writableBoard(boardId);
    const picked = coordinatorChat(board);
    recordDelivery(boardId, seq, picked.chat, null);
    return { name: board.name, ...picked };
  })();
  if (opened) invalidate(["workspaces", "sessions"], { sessionIds: [opened] });
  return delivery;
}

/** The model a coordinator chose for this chat's workspace, while the chat runs that agent. */
export function assignedModel(sessionId: string) {
  const worker = getDatabase()
    .prepare<[string], { model: string; harness: string }>(
      `SELECT a.model, s.agent_harness AS harness FROM board_workers a
       JOIN sessions s ON s.workspace_id = a.workspace_id WHERE s.id = ?`
    )
    .get(sessionId);
  if (!worker) return;
  const pick = parseModelValue(worker.model);
  if (pick?.harness === worker.harness) return pick.model;
}

/** The workers of this chat's board that are in review. */
export function inReview(sessionId: string) {
  return getDatabase()
    .prepare<[string], { id: string }>(
      `SELECT w.id FROM sessions s JOIN boards b ON b.workspace_id = s.workspace_id
       JOIN board_workers a ON a.board_id = b.id JOIN workspaces w ON w.id = a.workspace_id
       WHERE s.id = ? AND w.state = 'ready' AND w.status = 'in-review'`
    )
    .all(sessionId)
    .map((row) => row.id);
}

type StoredPost<T extends BoardPost> = Omit<T, "reactions"> & { reactions: string };
function withReactions<T extends BoardPost>(row: StoredPost<T>) {
  return { ...row, reactions: JSON.parse(row.reactions) as BoardReaction[] };
}

export function setReaction(board: string, seq: number, reaction: BoardReaction, active: boolean) {
  const db = getDatabase();
  const changes = db.transaction(() => {
    writableBoard(board);
    const post = getPost(board, seq);
    const statement = active
      ? db.prepare(
          "INSERT INTO board_message_reactions (message_id, emoji, author_kind) VALUES (?, ?, ?) ON CONFLICT DO NOTHING"
        )
      : db.prepare(
          "DELETE FROM board_message_reactions WHERE message_id = ? AND emoji = ? AND author_kind = ?"
        );
    return statement.run(post.id, reaction.emoji, reaction.author_kind).changes;
  })();
  if (changes) invalidate(["boardChannel", "boardThread"], { boardIds: [board] });
  return { seq };
}

const postFields = `m.id, m.seq, m.thread_seq, NULLIF(m.answer_to, 0) AS answer_to, m.author_kind, m.about_workspace_id,
  m.body, m.created_at, m.reply_count, m.delivery_session_id, m.delivery_refusal,
  (SELECT substr(a.body, 1, 200) FROM board_messages a
   WHERE a.board_id = m.board_id AND a.answer_to = m.seq AND a.answer_to > 0) AS answer_preview,
  (SELECT json_group_array(json_object('emoji', r.emoji, 'author_kind', r.author_kind))
   FROM board_message_reactions r WHERE r.message_id = m.id) AS reactions,
  s.title AS delivery_title, s.chat AS delivery_chat, s.agent_harness AS delivery_harness,
  s.is_hidden AS delivery_hidden`;
const posts = "board_messages m LEFT JOIN sessions s ON s.id = m.delivery_session_id";

function withAttachments<T extends BoardPost>(posts: T[]) {
  if (!posts.length) return posts;
  const byId = new Map(posts.map((post) => [post.id, post]));
  const rows = getDatabase()
    .prepare<
      [string],
      {
        post_id: string;
        id: string;
        name: string;
        mimeType: string;
        sizeBytes: number | null;
        lineCount: number | null;
        textKind: string | null;
      }
    >(
      `SELECT post_id, id, name, mime_type AS mimeType, size_bytes AS sizeBytes, line_count AS lineCount, text_kind AS textKind
       FROM board_attachments
       WHERE post_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`
    )
    .all(JSON.stringify([...byId.keys()]));
  for (const { post_id, id, name, mimeType, sizeBytes, lineCount, textKind } of rows) {
    const attachment: BoardAttachment = {
      id,
      name,
      mimeType,
      ...(sizeBytes !== null && { sizeBytes }),
      ...(lineCount !== null && { lineCount }),
      ...(isPastedTextKind(textKind) && { textKind }),
    };
    (byId.get(post_id)!.attachments ??= []).push(attachment);
  }
  return posts;
}

export function getPost(board: string, seq: number): BoardPost {
  const post = getDatabase()
    .prepare<
      [string, number],
      StoredPost<BoardPost>
    >(`SELECT ${postFields} FROM ${posts} WHERE m.board_id = ? AND m.seq = ?`)
    .get(board, seq);
  if (!post) throw new NotFoundError(`Post #${seq} does not exist on this board.`);
  const hydrated = withReactions<BoardPost>(post);
  withAttachments([hydrated]);
  return hydrated;
}

function rootPost(board: string, seq: number) {
  const root = getPost(board, seq);
  if (root.thread_seq !== null)
    throw new ValidationError(`#${seq} is a reply. Use thread #${root.thread_seq}.`);
  return root;
}

function sameAttachments(post: BoardPost, files: StagedAttachment[]) {
  if (files.length !== (post.attachments?.length ?? 0)) return false;
  if (!files.length) return true;
  const stored = getDatabase()
    .prepare<
      [string],
      { name: string; mimeType: string; digest: string }
    >("SELECT name, mime_type AS mimeType, digest FROM board_attachments WHERE post_id = ? ORDER BY rowid")
    .all(post.id);
  return stored.every((row, index) => {
    const file = files[index]!;
    return row.name === file.name && row.mimeType === file.mimeType && row.digest === file.digest;
  });
}

/** The post, its root summary and the board sequence commit together. */
export function savePost(
  boardId: string,
  input: BoardPostInput,
  by: { kind: "bot"; aboutWorkspaceId?: string } | { kind: "person"; postId: string },
  files: StagedAttachment[] = []
) {
  const db = getDatabase();
  const { body, thread, answerTo } = input;
  const result = db.transaction(() => {
    if (by.kind === "person") {
      const existing = db
        .prepare<
          [string],
          { board_id: string; seq: number }
        >("SELECT board_id, seq FROM board_messages WHERE id = ?")
        .get(by.postId);
      if (existing) {
        const post = getPost(existing.board_id, existing.seq);
        if (
          existing.board_id !== boardId ||
          post.author_kind !== "person" ||
          post.body !== body ||
          post.answer_to !== (answerTo ?? null) ||
          !sameAttachments(post, files) ||
          post.thread_seq !== (thread ?? null)
        )
          throw new ConflictError("This post ID belongs to a different message.");
        return { post, created: false };
      }
    }
    const board = writableBoard(boardId);
    const recipient = by.kind === "person" ? board.delivery_session_id : null;
    if (thread) rootPost(boardId, thread);
    if (answerTo !== undefined) {
      const { candidates } = db
        .prepare<
          [string, number],
          { candidates: string }
        >(`SELECT ${questionCandidates("q.board_id = ? AND q.seq = ?")}`)
        .get(boardId, answerTo)!;
      const question = awaitingQuestions(candidates).get(answerTo);
      if (by.kind !== "person" || !question || question.thread !== thread || question.answer)
        throw new ConflictError("This question is no longer waiting for an answer in this thread.");
    }
    const seq = board.last_seq + 1;
    db.prepare("UPDATE boards SET last_seq = ? WHERE id = ?").run(seq, boardId);
    const postId = by.kind === "person" ? by.postId : uuidv7();
    db.prepare(
      `INSERT INTO board_messages (id, board_id, seq, thread_seq, answer_to, author_kind,
      about_workspace_id, body, last_seq, delivery_session_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      postId,
      boardId,
      seq,
      thread ?? null,
      by.kind === "person" && thread ? (answerTo ?? 0) : null,
      by.kind,
      by.kind === "bot" ? (by.aboutWorkspaceId ?? null) : null,
      body,
      thread ? null : seq,
      recipient
    );
    for (const file of files)
      db.prepare(
        "INSERT INTO board_attachments (id,post_id,name,mime_type,digest,size_bytes,line_count,text_kind) VALUES (?,?,?,?,?,?,?,?)"
      ).run(
        file.id,
        postId,
        file.name,
        file.mimeType,
        file.digest,
        file.sizeBytes ?? null,
        file.lineCount ?? null,
        file.textKind ?? null
      );
    if (thread)
      db.prepare(
        `UPDATE board_messages SET reply_count = reply_count + 1, last_seq = ?
      WHERE board_id = ? AND seq = ?`
      ).run(seq, boardId, thread);
    return { post: getPost(boardId, seq), created: true };
  })();
  if (result.created && by.kind === "bot")
    invalidate(["boards", "boardChannel", "boardThread"], { boardIds: [boardId] });
  return result;
}

/** A coordinator can see questions buried between a thread's first and last message. */
export function questionsForThreads(board: string, threads: number[]) {
  const { candidates } = getDatabase()
    .prepare<[string, string], { candidates: string }>(
      `SELECT ${questionCandidates("q.board_id = ? AND COALESCE(q.thread_seq, q.seq) IN (SELECT value FROM json_each(?))")}`
    )
    .get(board, JSON.stringify(threads))!;
  return awaitingQuestions(candidates);
}

export function readThread(board: string, thread: number, after = 0) {
  rootPost(board, thread);
  const rows = getDatabase()
    .prepare<[string, number, number, number, number], StoredPost<BoardPost>>(
      `SELECT ${postFields} FROM ${posts} WHERE m.board_id = ? AND (m.seq = ? OR m.thread_seq = ?)
      AND m.seq > ? ORDER BY m.seq LIMIT ?`
    )
    .all(board, thread, thread, after, BOARD_PAGE_SIZE)
    .map(withReactions<BoardPost>);
  return withAttachments(rows);
}

/** The window reads the newest replies, then pages back. The agent reads forward from its cursor. */
export function threadPage(board: string, thread: number, before?: number) {
  const root = rootPost(board, thread);
  // An answer can be many pages away from the question it quotes.
  const replies = getDatabase()
    .prepare<
      [string, number, number, number],
      StoredPost<BoardPost> & { question_body: string | null }
    >(
      `SELECT ${postFields}, q.body AS question_body FROM ${posts}
     LEFT JOIN board_messages q ON q.board_id = m.board_id AND q.seq = m.answer_to
     WHERE m.board_id = ? AND m.thread_seq = ?
     AND m.seq < ? ORDER BY m.seq DESC LIMIT ?`
    )
    .all(board, thread, before ?? Number.MAX_SAFE_INTEGER, BOARD_PAGE_SIZE + 1)
    .map(({ question_body, ...row }) => {
      if (question_body)
        row.question_title = boardQuestionTitle(question_body) || `Question #${row.answer_to}`;
      return withReactions<BoardPost>(row);
    });
  const hasEarlier = replies.length > BOARD_PAGE_SIZE;
  if (hasEarlier) replies.pop();
  const awaiting = questionsForThreads(board, [thread]);
  const page = [root, ...replies];
  markAwaiting(page, awaiting);
  for (const post of page) {
    if (!post.awaiting || awaiting.get(post.seq)?.answer) continue;
    const choices = boardOptions(post.body)?.options;
    if (choices) post.answer_choices = choices.map(({ number, text }) => `${number}. ${text}`);
  }
  return { root, replies: withAttachments(replies.reverse()), hasEarlier };
}

function roots(board: string, activity: boolean, cursor: number) {
  return getDatabase()
    .prepare<[string, number, number], StoredPost<BoardThread>>(
      `SELECT ${postFields}, m.last_seq,
       CASE WHEN m.reply_count THEN last.created_at END AS last_reply_at, substr(last.body, 1, 200) AS last_line
     FROM ${posts} JOIN board_messages last ON last.board_id = m.board_id AND last.seq = m.last_seq
     WHERE m.board_id = ? AND m.thread_seq IS NULL AND ${activity ? "m.last_seq > ? ORDER BY m.last_seq" : "m.seq < ? ORDER BY m.seq DESC"} LIMIT ?`
    )
    .all(board, cursor, BOARD_PAGE_SIZE)
    .map(withReactions<BoardThread>);
}

export const readChannel = (board: string, before = Number.MAX_SAFE_INTEGER) =>
  roots(board, false, before);
export const readThreads = (board: string, after = 0) => roots(board, true, after);

/** The post this chat turn delivers. Words in a prompt cannot name one. */
export function deliverySource(sessionId: string, turnId: string) {
  return getDatabase()
    .prepare<[string, string], { thread: number; seq: number }>(
      `SELECT seq, COALESCE(thread_seq, seq) AS thread FROM board_messages
    WHERE id = ? AND author_kind = 'person' AND delivery_session_id = ?`
    )
    .get(turnId, sessionId);
}

export function recordDelivery(
  board: string,
  seq: number,
  sessionId: string | null,
  refusal: string | null
) {
  getDatabase()
    .prepare(
      `UPDATE board_messages SET delivery_session_id = ?, delivery_refusal = ?
    WHERE board_id = ? AND seq = ? AND author_kind = 'person' AND (delivery_session_id IS NOT ? OR delivery_refusal IS NOT ?)`
    )
    .run(sessionId, refusal, board, seq, sessionId, refusal);
}
