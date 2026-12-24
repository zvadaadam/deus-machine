import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardDetail, BoardRow, BoardThread } from "@shared/boards";
import { api } from "@shared/api";
import { BoardRows } from "@/features/board/BoardMessage";
import { BoardOptions } from "@/features/board/BoardOptions";
import { boardOptions } from "@shared/board-options";
import { boardThreadSeenKey } from "@/features/board/queries";
import {
  MAX_SEEN_BOARD_THREADS,
  migrateUnreadStore,
  useUnreadStore,
} from "@/features/session/store/unreadStore";

const mocks = vi.hoisted(() => ({
  runtimeCall: vi.fn(),
  optionButtons: [] as Array<ComponentProps<"button">>,
}));

const memoryStorage = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => memoryStorage.get(k) ?? null,
  setItem: (k: string, v: string) => void memoryStorage.set(k, v),
  removeItem: (k: string) => void memoryStorage.delete(k),
});
vi.stubGlobal("window", { location: new URL("http://localhost:1420/s/local/b/board-1") });
vi.mock("@/features/board/BoardReceipt", () => ({ BoardReceipt: () => null }));
vi.mock("@/features/board/BoardReactions", () => ({ BoardReactions: () => null }));
vi.mock("@/features/file-browser/lib/pierreIcons", () => ({ PierreFileIcon: () => null }));
vi.mock("@/platform/ws/useRuntimeClient", () => ({
  useRuntimeClient: () => ({ call: mocks.runtimeCall, identity: { host: "local", account: null } }),
}));
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  return {
    ...actual,
    Button: (props: ComponentProps<typeof actual.Button>) => {
      mocks.optionButtons.push(props);
      return createElement(actual.Button, props);
    },
  };
});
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
  coordinator_model: "claude-code:sonnet",
  worker_models: ["claude-code:sonnet"],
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

function renderChannel(
  post: BoardRow<BoardThread>,
  options: { selected?: number; boardChanges?: Partial<BoardDetail> } = {}
) {
  return renderToStaticMarkup(
    createElement(BoardRows, {
      board: { ...board, ...options.boardChanges },
      profile: { displayName: "Ada" },
      posts: [post],
      channel: true,
      selected: options.selected,
      seenScope: scope,
    })
  );
}

afterEach(() => {
  useUnreadStore.setState({ seenBoardThreads: {}, seenBoardThreadsFloor: {} });
  mocks.runtimeCall.mockReset();
  mocks.optionButtons.length = 0;
});

describe("seeBoardThread store & migration", () => {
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

  it("caps seenBoardThreads at MAX_SEEN_BOARD_THREADS using LRU eviction", () => {
    const { seeBoardThread } = useUnreadStore.getState();
    for (let i = 1; i <= MAX_SEEN_BOARD_THREADS; i++) {
      seeBoardThread(boardThreadSeenKey(scope, board.id, i), 1);
    }
    expect(Object.keys(useUnreadStore.getState().seenBoardThreads)).toHaveLength(
      MAX_SEEN_BOARD_THREADS
    );

    // Refresh thread #1 (advancing seq) and thread #2 (equal-seq revisit) so both survive eviction.
    seeBoardThread(boardThreadSeenKey(scope, board.id, 1), 2);
    seeBoardThread(boardThreadSeenKey(scope, board.id, 2), 1);
    // Older seq must not rewind while refreshing recency.
    seeBoardThread(boardThreadSeenKey(scope, board.id, 1), 1);
    for (let i = MAX_SEEN_BOARD_THREADS + 1; i <= MAX_SEEN_BOARD_THREADS + 5; i++) {
      seeBoardThread(boardThreadSeenKey(scope, board.id, i), 1);
    }

    const stored = useUnreadStore.getState().seenBoardThreads;
    expect(Object.keys(stored)).toHaveLength(MAX_SEEN_BOARD_THREADS);
    expect(stored[boardThreadSeenKey(scope, board.id, 1)]).toBe(2);
    expect(stored[boardThreadSeenKey(scope, board.id, 2)]).toBe(1);
    // Threads 3..7 were the oldest and should be evicted.
    for (let i = 3; i <= 7; i++) {
      expect(stored[boardThreadSeenKey(scope, board.id, i)]).toBeUndefined();
    }
    expect(stored[boardThreadSeenKey(scope, board.id, 8)]).toBe(1);
    expect(stored[boardThreadSeenKey(scope, board.id, MAX_SEEN_BOARD_THREADS + 5)]).toBe(1);
  });

  it("migrates v1 persisted seenBoards into seenBoardThreadsFloor to avoid upgrade dot floods", () => {
    const boardKey = scope + board.id;
    const migrated = migrateUnreadStore(
      {
        unreadSessionIds: { s1: true },
        seenBoards: { [boardKey]: 40 },
      },
      1
    );
    expect(migrated.seenBoardThreads).toEqual({});
    expect(migrated.seenBoardThreadsFloor).toEqual({ [boardKey]: 40 });

    // Apply migrated floor and confirm old threads stay quiet while new replies light up.
    useUnreadStore.setState({
      seenBoardThreads: migrated.seenBoardThreads ?? {},
      seenBoardThreadsFloor: migrated.seenBoardThreadsFloor ?? {},
    });
    expect(renderChannel(makeThread({ reply_count: 2, last_seq: 40 }))).not.toContain(
      'aria-label="Unread replies"'
    );
    expect(renderChannel(makeThread({ reply_count: 3, last_seq: 41 }))).toContain(
      'aria-label="Unread replies"'
    );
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
    expect(renderChannel(post, { selected: 1 })).not.toContain('aria-label="Unread replies"');

    // Cleared once seen up to last_seq.
    const key = boardThreadSeenKey(scope, board.id, 1);
    useUnreadStore.getState().seeBoardThread(key, 3);
    expect(renderChannel(post)).not.toContain('aria-label="Unread replies"');

    // Reappears when a newer reply arrives.
    expect(renderChannel(makeThread({ reply_count: 3, last_seq: 4 }))).toContain(
      'aria-label="Unread replies"'
    );
  });

  it("suppresses unread dots on read-only (archived) boards and when reply_count is 0", () => {
    expect(
      renderChannel(makeThread({ reply_count: 2, last_seq: 3 }), {
        boardChanges: { read_only: "archived" },
      })
    ).not.toContain('aria-label="Unread replies"');

    expect(
      renderChannel(makeThread({ reply_count: 0, last_seq: 1, last_reply_at: null }))
    ).not.toContain('aria-label="Unread replies"');
  });
});

describe("BoardOptions seen tracking", () => {
  it("marks the person's own 1-click option reply as seen in unreadStore", async () => {
    mocks.runtimeCall.mockResolvedValue({ seq: 9 });
    const post = makeThread({
      seq: 4,
      reply_count: 0,
      last_seq: 4,
      awaiting: true,
      body: "Who should sign off?\n\n1. Ask the release captain\n2. Ship directly",
    });
    const choices = boardOptions(post.body)!;
    const client = new QueryClient();

    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(BoardOptions, {
          boardId: board.id,
          post,
          choices,
          seenScope: scope,
        })
      )
    );

    expect(mocks.optionButtons).toHaveLength(2);
    mocks.optionButtons[0]?.onClick?.({} as never);

    await vi.waitFor(() =>
      expect(mocks.runtimeCall).toHaveBeenCalledWith(
        api.postBoardMessage,
        expect.objectContaining({
          boardId: board.id,
          thread: 4,
          answerTo: 4,
          body: "1. Ask the release captain",
        })
      )
    );
    await vi.waitFor(() =>
      expect(
        useUnreadStore.getState().seenBoardThreads[boardThreadSeenKey(scope, board.id, 4)]
      ).toBe(9)
    );
  });
});
