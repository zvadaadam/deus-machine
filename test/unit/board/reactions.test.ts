import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { Board, BoardPost, BoardReaction } from "@shared/boards";
import { BoardReactions } from "@/features/board/BoardReactions";

vi.mock("@/platform/ws/useRuntimeClient", () => ({
  useRuntimeClient: () => ({ call: vi.fn() }),
}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: ReactNode }) => children,
  TooltipContent: () => null,
}));
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => children,
  PopoverTrigger: ({ children }: { children: ReactNode }) => children,
  PopoverContent: () => null,
}));

const baseBoard: Board = {
  id: "board-1",
  name: "Release desk",
  workspace_id: "lead",
  coordinator_name: "Lead",
  last_seq: 4,
  waiting: 0,
  delivery_session_id: "chat-1",
  delivery_title: "Release room",
  delivery_chat: 3,
  delivery_harness: "claude-code",
  read_only: null,
};

function renderReactions(
  reactions: BoardReaction[],
  options: { readOnly?: boolean; actions?: ReactNode } = {}
) {
  const client = new QueryClient();
  const post: BoardPost = {
    id: "post-1",
    seq: 1,
    thread_seq: null,
    author_kind: "person",
    about_workspace_id: null,
    body: "Hello",
    reactions,
    created_at: "2026-12-01 10:00:00",
    reply_count: 0,
    delivery_session_id: "chat-1",
    delivery_refusal: null,
    delivery_title: "Release room",
    delivery_chat: 3,
    delivery_harness: "claude-code",
    delivery_hidden: 0,
  };
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(BoardReactions, {
        board: { ...baseBoard, read_only: options.readOnly ? "archived" : null },
        post,
        actions: options.actions,
      })
    )
  );
}

const addReactionMatches = (html: string) => html.match(/aria-label="Add reaction"/g) ?? [];

describe("BoardReactions", () => {
  it("keeps a single Add reaction trigger in the top-right bar when there are no reactions", () => {
    const html = renderReactions([], {
      actions: createElement("button", { type: "button", "aria-label": "Copy thread link" }),
    });
    expect(addReactionMatches(html)).toHaveLength(1);
    expect(html).toContain("absolute top-2 right-3");
    expect(html).toContain('aria-label="Copy thread link"');
    expect(html).not.toContain("-ml-2");
  });

  it("moves Add reaction inline after existing reaction pills with optical left-edge alignment and no duplicate", () => {
    const html = renderReactions(
      [
        { emoji: "👍", author_kind: "person" },
        { emoji: "✅", author_kind: "bot" },
      ],
      {
        actions: createElement("button", { type: "button", "aria-label": "Copy thread link" }),
      }
    );
    expect(addReactionMatches(html)).toHaveLength(1);
    expect(html).toContain("-ml-2");
    expect(html).not.toContain("min-w-9");

    const copyIdx = html.indexOf('aria-label="Copy thread link"');
    const pillIdx = html.indexOf('aria-label="Check mark, 1 reaction · Coordinator"');
    const addIdx = html.indexOf('aria-label="Add reaction"');
    expect(copyIdx).toBeGreaterThan(-1);
    expect(pillIdx).toBeGreaterThan(copyIdx);
    expect(addIdx).toBeGreaterThan(pillIdx);
  });

  it("omits Add reaction completely on read-only boards", () => {
    expect(addReactionMatches(renderReactions([], { readOnly: true }))).toHaveLength(0);
    expect(
      addReactionMatches(
        renderReactions([{ emoji: "👍", author_kind: "person" }], { readOnly: true })
      )
    ).toHaveLength(0);
  });
});
