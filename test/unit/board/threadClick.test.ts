import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { BoardDetail, BoardRow } from "@shared/boards";
import { BoardRows } from "@/features/board/BoardMessage";
import { shouldOpenThreadOnClick, type RowClickEvent } from "@/features/board/threadClick";

vi.stubGlobal("window", { location: new URL("http://localhost:1420/s/local/b/board-1") });
vi.mock("@/features/board/BoardReceipt", () => ({ BoardReceipt: () => null }));
vi.mock("@/features/board/BoardReactions", () => ({ BoardReactions: () => null }));
vi.mock("@/features/file-browser/lib/pierreIcons", () => ({ PierreFileIcon: () => null }));

function makeEvent(
  overrides: Partial<RowClickEvent> = {},
  matchedInteractive = false
): RowClickEvent {
  const target = {
    closest: (selector: string) => (matchedInteractive && selector ? {} : null),
  };
  return {
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    target,
    currentTarget: { contains: () => true },
    ...overrides,
  };
}

describe("shouldOpenThreadOnClick", () => {
  it("opens on a plain primary click on non-interactive message body", () => {
    expect(shouldOpenThreadOnClick(makeEvent(), "")).toBe(true);
    // Text node targets fall back to parentElement.closest
    expect(
      shouldOpenThreadOnClick(makeEvent({ target: { parentElement: { closest: () => null } } }), "")
    ).toBe(true);
  });

  it("ignores non-primary clicks, prevented events, and modifier keys", () => {
    expect(shouldOpenThreadOnClick(makeEvent({ defaultPrevented: true }), "")).toBe(false);
    expect(shouldOpenThreadOnClick(makeEvent({ button: 1 }), "")).toBe(false);
    expect(shouldOpenThreadOnClick(makeEvent({ button: 2 }), "")).toBe(false);
    expect(shouldOpenThreadOnClick(makeEvent({ metaKey: true }), "")).toBe(false);
    expect(shouldOpenThreadOnClick(makeEvent({ ctrlKey: true }), "")).toBe(false);
    expect(shouldOpenThreadOnClick(makeEvent({ altKey: true }), "")).toBe(false);
    expect(shouldOpenThreadOnClick(makeEvent({ shiftKey: true }), "")).toBe(false);
  });

  it("ignores clicks when text is selected", () => {
    expect(shouldOpenThreadOnClick(makeEvent(), "selected text")).toBe(false);
  });

  it("ignores clicks inside interactive elements or data-no-thread-open", () => {
    const interactiveTags = [
      "a",
      "button",
      "input",
      "textarea",
      "select",
      "summary",
      "video",
      "img",
      '[role="button"]',
      '[role="link"]',
      '[role="menuitem"]',
      '[role="dialog"]',
      "[data-no-thread-open]",
    ];
    for (const token of interactiveTags) {
      const target = {
        closest: (selector: string) => (selector.includes(token) ? {} : null),
      };
      expect(shouldOpenThreadOnClick(makeEvent({ target }), "")).toBe(false);
    }
    expect(
      shouldOpenThreadOnClick(makeEvent({ target: { parentElement: { closest: () => ({}) } } }), "")
    ).toBe(false);
  });

  it("ignores synthetic clicks bubbling from portaled elements outside the row", () => {
    expect(
      shouldOpenThreadOnClick(makeEvent({ currentTarget: { contains: () => false } }), "")
    ).toBe(false);
  });
});

const board: BoardDetail = {
  id: "board-1",
  name: "Release desk",
  workspace_id: "lead",
  coordinator_name: "Lead",
  last_seq: 1,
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

const post: BoardRow = {
  id: "p1",
  seq: 1,
  thread_seq: null,
  author_kind: "person",
  about_workspace_id: null,
  body: "Ship it?",
  reactions: [],
  created_at: "2026-12-01 10:00:00",
  reply_count: 3,
  delivery: "delivered",
  delivery_session_id: "chat-1",
  delivery_refusal: null,
  delivery_title: "Release room",
  delivery_chat: 1,
  delivery_harness: "claude-code",
  delivery_hidden: 0,
};

describe("BoardRows presentation", () => {
  it("adds cursor-pointer, subtle hover, and right-chevron reply button on channel rows only", () => {
    const channelHtml = renderToStaticMarkup(
      createElement(BoardRows, {
        board,
        profile: { displayName: "Ada" },
        posts: [post],
        channel: true,
      })
    );
    expect(channelHtml).toContain("cursor-pointer");
    expect(channelHtml).toContain("hover:bg-bg-raised/50");
    expect(channelHtml).toContain("3 replies");
    expect(channelHtml).toContain("lucide-chevron-right");

    const selectedHtml = renderToStaticMarkup(
      createElement(BoardRows, {
        board,
        profile: { displayName: "Ada" },
        posts: [post],
        channel: true,
        selected: 1,
      })
    );
    expect(selectedHtml).toContain("bg-bg-raised");
    expect(selectedHtml).not.toContain("hover:bg-bg-raised/50");
    expect(selectedHtml).not.toContain("cursor-pointer");

    const threadHtml = renderToStaticMarkup(
      createElement(BoardRows, { board, profile: { displayName: "Ada" }, posts: [post] })
    );
    expect(threadHtml).not.toContain("cursor-pointer");
    expect(threadHtml).toContain("hover:bg-bg-raised/50");
    expect(threadHtml).not.toContain("lucide-chevron-right");
  });
});
