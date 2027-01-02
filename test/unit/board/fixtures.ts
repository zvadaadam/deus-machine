import type { BoardDetail, BoardListItem, BoardRow, BoardThread } from "@shared/boards";

// A board and its posts as the host sends them. A test names only what it is about.

export const makeBoard = (changes: Partial<BoardDetail> = {}): BoardDetail => ({
  id: "board-1",
  name: "Release desk",
  workspace_id: "lead",
  coordinator_name: "Lead",
  project_name: "Studio",
  last_seq: 4,
  delivery_session_id: "chat-1",
  read_only: null,
  coordinator_model: "claude-code:sonnet",
  worker_models: ["claude-code:sonnet"],
  instructions: "",
  workspaces: {},
  questions: [],
  ...changes,
});

/** A board on the list, with the workspaces its coordinator started. */
export const listedBoard = (
  id: string,
  workspace_id: string,
  ...workspace_ids: string[]
): BoardListItem => ({
  ...makeBoard({ id, name: id, workspace_id }),
  waiting: 0,
  waiting_workspace_ids: [],
  workspace_ids,
});

/** The person's, delivered to the coordinator's chat. What the coordinator posts goes to no chat. */
export const makePost = (changes: Partial<BoardRow> = {}): BoardRow => ({
  id: "p1",
  seq: 1,
  thread_seq: null,
  author_kind: "person",
  about_workspace_id: null,
  body: "Ship it?",
  reactions: [],
  created_at: "2026-12-01 10:00:00",
  reply_count: 0,
  delivery_refusal: null,
  ...(changes.author_kind === "bot"
    ? {
        delivery_session_id: null,
        delivery_title: null,
        delivery_chat: null,
        delivery_harness: null,
        delivery_hidden: null,
      }
    : {
        delivery: "delivered",
        delivery_session_id: "chat-1",
        delivery_title: "Release room",
        delivery_chat: 3,
        delivery_harness: "claude-code",
        delivery_hidden: 0,
      }),
  ...changes,
});

/** The coordinator's post in the channel, with two replies. */
export const makeThread = (
  changes: Partial<BoardRow<BoardThread>> = {}
): BoardRow<BoardThread> => ({
  ...makePost({ author_kind: "bot", body: "Release checklist", reply_count: 2 }),
  last_seq: 3,
  last_line: "Ready to go",
  last_reply_at: "2026-12-01 12:30:00",
  ...changes,
});
