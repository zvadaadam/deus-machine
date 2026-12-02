import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardDetail, BoardRow, BoardThread } from "@shared/boards";
import { BoardRows } from "@/features/board/BoardMessage";
import { boardThreadSeenKey } from "@/features/board/queries";
import { useUnreadStore } from "@/features/session/store/unreadStore";

vi.stubGlobal("window", { location: new URL("http://localhost:1420/s/local/b/board-1") });
vi.mock("@/features/board/BoardReceipt", () => ({ BoardReceipt: () => null }));
vi.mock("@/features/board/BoardReactions", () => ({ BoardReactions: () => null }));
vi.mock("@/features/file-browser/lib/pierreIcons", () => ({ PierreFileIcon: () => null }));
vi.mock("@/features/session/store/unreadStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/session/store/unreadStore")>();
  const bound = Object.assign(
    (selector?: (s: ReturnType<typeof actual.useUnreadStore.getState>) => unknown) => {
      const state = actual.useUnreadStore.getState();
      return selector ? selector(state) : state;
    },
    actual.useUnreadStore
  );
  return { ...actual, useUnreadStore: bound };
});

const scope = '["local",null]:';

const board: BoardDetail = {
  id: "board-1",
  name: "Release desk",
  workspace_id: "lead",
  coordinator_name: "Lead",
  last_seq: 5,
  waiting: 0,
  delivery_session_id: "chat-1",
  delivery_title: "Release room",
  delivery_chat: 1,
  delivery_harness: "claude-code",
  read_only: null,
  workspaces: {},
};

function makeThread(overrides: Partial<BoardRow<BoardThread>> = {}): BoardRow<BoardThread> {
  return {
    id: "p1",
    seq: 1,
    thread_seq: null,
    author_kind: "bot",
    about_workspace_id: null,
    body: "Release checklist",
    reactions: [],
    created_at: "2026-12-01 10:00:00",
    reply_count: 2,
    last_seq: 3,
    last_line: "Ready to go",
    last_reply_at: "2026-12-01 12:30:00",
    delivery_session_id: "chat-1",
    delivery_refusal: null,
    delivery_title: "Release room",
    delivery_chat: 1,
    delivery_harness: "claude-code",
    delivery_hidden: 0,
    ...overrides,
  };
}

function renderChannel(post: BoardRow<BoardThread>, selected?: number) {
  return renderToStaticMarkup(
    createElement(BoardRows, {
      board,
      profile: { displayName: "Ada" },
      posts: [post],
      channel: true,
      selected,
      seenScope: scope,
    })
  );
}

afterEach(() => {
  useUnreadStore.setState({ seenBoardThreads: {} });
});

describe("seeBoardThread store behavior", () => {
  it("advances monotonically and handles undefined persisted seenBoardThreads", () => {
    const key = boardThreadSeenKey(scope, board.id, 1);
    useUnreadStore.setState({ seenBoardThreads: undefined as unknown as Record<string, number> });

    useUnreadStore.getState().seeBoardThread(key, 3);
    expect(useUnreadStore.getState().seenBoardThreads[key]).toBe(3);

    // Older seq must not rewind seen progress.
    useUnreadStore.getState().seeBoardThread(key, 2);
    expect(useUnreadStore.getState().seenBoardThreads[key]).toBe(3);

    // Newer seq advances seen progress.
    useUnreadStore.getState().seeBoardThread(key, 5);
    expect(useUnreadStore.getState().seenBoardThreads[key]).toBe(5);
  });
});

describe("BoardRows unread reply dot", () => {
  it("renders the unread dot after N replies when reply_count > 0 and last_seq > seenSeq", () => {
    const html = renderChannel(makeThread({ reply_count: 2, last_seq: 3 }));
    expect(html).toContain('aria-label="Unread replies"');
    expect(html).toContain("bg-accent-gold");

    const countIdx = html.indexOf("2 replies");
    const dotIdx = html.indexOf('aria-label="Unread replies"');
    const lastReplyIdx = html.indexOf("Last reply");
    expect(countIdx).toBeGreaterThan(-1);
    expect(dotIdx).toBeGreaterThan(countIdx);
    expect(lastReplyIdx).toBeGreaterThan(dotIdx);
  });

  it("clears the dot once seeBoardThread reaches last_seq and while the thread is selected", () => {
    const post = makeThread({ reply_count: 2, last_seq: 3 });

    // Hidden while selected even before seenBoardThreads updates.
    expect(renderChannel(post, 1)).not.toContain('aria-label="Unread replies"');

    // Cleared once seen up to last_seq.
    const key = boardThreadSeenKey(scope, board.id, 1);
    useUnreadStore.getState().seeBoardThread(key, 3);
    expect(renderChannel(post)).not.toContain('aria-label="Unread replies"');

    // Reappears when a newer reply arrives.
    expect(renderChannel(makeThread({ reply_count: 3, last_seq: 4 }))).toContain(
      'aria-label="Unread replies"'
    );
  });

  it("never renders an unread dot when reply_count is 0", () => {
    const html = renderChannel(makeThread({ reply_count: 0, last_seq: 1, last_reply_at: null }));
    expect(html).not.toContain('aria-label="Unread replies"');
  });
});
