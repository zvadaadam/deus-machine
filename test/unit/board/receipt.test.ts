import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Board, BoardRow } from "@shared/boards";
import { BoardReceipt } from "@/features/board/BoardReceipt";

vi.stubGlobal("window", { location: new URL("http://localhost:1420/s/local/b/board-1") });
vi.mock("@/platform/ws/useRuntimeClient", () => ({
  useRuntimeClient: () => ({ call: vi.fn() }),
}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => createElement("span", null, children),
  TooltipTrigger: ({ children }: { children: ReactNode }) => children,
  TooltipContent: ({ children }: { children: ReactNode }) =>
    createElement("span", { "data-test-tooltip": "true" }, children),
}));

afterEach(() => {
  vi.clearAllMocks();
});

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

const basePost: BoardRow = {
  id: "post-1",
  seq: 2,
  thread_seq: 1,
  author_kind: "person",
  about_workspace_id: null,
  body: "Ready to ship?",
  reactions: [],
  created_at: "2026-12-01 10:00:00",
  reply_count: 0,
  delivery: "delivered",
  delivery_session_id: "chat-1",
  delivery_refusal: null,
  delivery_title: "Release room",
  delivery_chat: 3,
  delivery_harness: "claude-code",
  delivery_hidden: 0,
};

function renderReceipt(
  postChanges: Partial<BoardRow>,
  placement: "header" | "body",
  boardChanges: Partial<Board> = {}
) {
  const client = new QueryClient();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(BoardReceipt, {
        board: { ...baseBoard, ...boardChanges },
        post: { ...basePost, ...postChanges },
        placement,
      })
    )
  );
}

describe("BoardReceipt", () => {
  it("renders waiting delivery as a compact single-check header link with coordinator tooltip and no body row", () => {
    const headerHtml = renderReceipt({ delivery: "waiting" }, "header");
    expect(headerHtml).toContain("<a ");
    expect(headerHtml).toContain('href="http://localhost:1420/s/local/w/lead?session=chat-1"');
    expect(headerHtml).toContain('aria-label="Queued for Coordinator · Release room"');
    expect(headerHtml).toContain('data-board-avatar="bot"');
    expect(headerHtml).toContain("Queued for Coordinator · Release room");
    expect(headerHtml).toContain("lucide-check");
    expect(headerHtml).not.toContain("lucide-check-check");

    expect(renderReceipt({ delivery: "waiting" }, "body")).toBe("");
  });

  it("renders delivered state as a compact double-check header link with coordinator tooltip and no body row", () => {
    const headerHtml = renderReceipt({ delivery: "delivered" }, "header");
    expect(headerHtml).toContain("<a ");
    expect(headerHtml).toContain('href="http://localhost:1420/s/local/w/lead?session=chat-1"');
    expect(headerHtml).toContain('aria-label="Sent to Coordinator · Release room"');
    expect(headerHtml).toContain('data-board-avatar="bot"');
    expect(headerHtml).toContain("Sent to Coordinator · Release room");
    expect(headerHtml).toContain("lucide-check-check");

    expect(renderReceipt({ delivery: "delivered" }, "body")).toBe("");
  });

  it("falls back to a focusable status span with tooltip when the board is read-only or the chat is hidden", () => {
    for (const [postChanges, boardChanges] of [
      [{ delivery: "delivered" as const }, { read_only: "archived" as const }],
      [{ delivery: "delivered" as const, delivery_hidden: 1 }, {}],
      [{ delivery: "waiting" as const, delivery_session_id: null }, {}],
    ]) {
      const html = renderReceipt(postChanges, "header", boardChanges);
      expect(html).not.toContain("<a ");
      expect(html).not.toContain("href=");
      expect(html).toContain('tabindex="0"');
      expect(html).toContain('role="status"');
      expect(html).toContain("data-no-thread-open");
      expect(html).toContain('data-board-avatar="bot"');
    }
  });

  it("renders not_delivered with a header error icon and a highlighted inline callout with Send again", () => {
    const headerHtml = renderReceipt({ delivery: "not_delivered" }, "header");
    expect(headerHtml).toContain('aria-label="Not delivered"');
    expect(headerHtml).toContain("text-destructive");
    expect(headerHtml).toContain("Not delivered");

    const defaultBodyHtml = renderReceipt({ delivery: "not_delivered" }, "body");
    expect(defaultBodyHtml).toContain('role="status"');
    expect(defaultBodyHtml).toContain("bg-destructive-tint");
    expect(defaultBodyHtml).toContain("border-destructive/30");
    expect(defaultBodyHtml).toContain("Not delivered:");
    expect(defaultBodyHtml).toContain("the coordinator chat didn&#x27;t get this.");
    expect(defaultBodyHtml).toContain("Send again");
    expect(defaultBodyHtml).toContain("bg-destructive-surface");

    const refusalBodyHtml = renderReceipt(
      {
        delivery: "not_delivered",
        delivery_refusal: "Turn Plan off there with /plan, then choose Send again.",
      },
      "body"
    );
    expect(refusalBodyHtml).toContain("Turn Plan off there with /plan, then choose Send again.");

    const readOnlyBodyHtml = renderReceipt({ delivery: "not_delivered" }, "body", {
      read_only: "archived",
    });
    expect(readOnlyBodyHtml).toContain("Not delivered:");
    expect(readOnlyBodyHtml).not.toContain("Send again");
  });
});
