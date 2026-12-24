import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { BoardDetail, BoardRow } from "@shared/boards";
import { BoardRows } from "@/features/board/BoardMessage";
import { filterChoices, insertInto, mentionKey } from "@/features/board/mentions";
import { findMentionTrigger } from "@/features/session/hooks/useFileMention";

vi.stubGlobal("window", { location: new URL("http://localhost:1420/s/local/b/board-1") });
vi.mock("@/features/board/BoardReceipt", () => ({ BoardReceipt: () => null }));
vi.mock("@/features/board/BoardReactions", () => ({ BoardReactions: () => null }));
vi.mock("@/features/file-browser/lib/pierreIcons", () => ({ PierreFileIcon: () => null }));

it("opens on an @ that starts a word and follows the caret until a space", () => {
  expect(findMentionTrigger("@", 1)).toBe(0);
  expect(findMentionTrigger("ask @tai", 8)).toBe(4);
  expect(findMentionTrigger("mail ops@taipei", 15)).toBe(-1);
  expect(findMentionTrigger("@taipei ", 8)).toBe(-1);
});

it("filters the list by the typed name, names that start with it first", () => {
  const choices = [
    { id: "mobile", name: "Mobile" },
    { id: "verify", name: "Mobile verification" },
    { id: "taipei", name: "taipei" },
  ];
  expect(filterChoices(choices, "").map((c) => c.id)).toEqual(["mobile", "verify", "taipei"]);
  expect(filterChoices(choices, "ver").map((c) => c.id)).toEqual(["verify"]);
  expect(filterChoices(choices, "TA").map((c) => c.id)).toEqual(["taipei"]);
  expect(filterChoices(choices, "i").map((c) => c.id)).toEqual(["mobile", "verify", "taipei"]);
  expect(filterChoices(choices, "zz")).toEqual([]);
});

const key = (
  key: string,
  held: Partial<Record<"shiftKey" | "altKey" | "metaKey" | "ctrlKey", boolean>> = {}
) => ({
  key,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ctrlKey: false,
  ...held,
});

it("picks only on a plain Enter or Tab, and lets held keys through", () => {
  expect(mentionKey(key("Enter"), 2)).toBe("pick");
  expect(mentionKey(key("Tab"), 2)).toBe("pick");
  expect(mentionKey(key("Enter", { shiftKey: true }), 2)).toBeUndefined();
  expect(mentionKey(key("Tab", { shiftKey: true }), 2)).toBeUndefined();
  expect(mentionKey(key("Enter", { metaKey: true }), 2)).toBeUndefined();
  expect(mentionKey(key("ArrowDown"), 2)).toBe("down");
  expect(mentionKey(key("ArrowUp"), 2)).toBe("up");
  expect(mentionKey(key("Escape"), 0)).toBe("close");
  // With nothing to pick, Enter sends and Tab moves focus.
  expect(mentionKey(key("Enter"), 0)).toBeUndefined();
  expect(mentionKey(key("Tab"), 0)).toBeUndefined();
});

it("inserts a pick only when the message stays within its limit", () => {
  expect(insertInto("ask @tai now", 4, 8, "@taipei ", 8000)).toBe("ask @taipei  now");
  expect(insertInto("x".repeat(7995) + " @Mob", 7996, 8000, "@Mobile verification ", 8000)).toBe(
    undefined
  );
  expect(insertInto("x".repeat(7990), 7990, 7990, "@abcdefghi", 8000)).toHaveLength(8000);
});

const board: BoardDetail = {
  id: "board-1",
  name: "Release desk",
  workspace_id: "lead",
  coordinator_name: "Lead",
  last_seq: 1,
  waiting: 0,
  delivery_session_id: "chat-1",
  delivery_title: null,
  delivery_chat: 1,
  delivery_harness: "claude-code",
  read_only: null,
  coordinator_model: "claude-code:sonnet",
  worker_models: ["claude-code:sonnet"],
  workspaces: {
    mobile: { name: "Mobile", archived: false },
    verify: { name: "Mobile verification", archived: false },
    cafe: { name: "Cafe", archived: true },
  },
};

function render(body: string, author_kind: "person" | "bot" = "person") {
  const post: BoardRow = {
    id: "p1",
    seq: 1,
    thread_seq: null,
    author_kind,
    about_workspace_id: author_kind === "bot" ? "verify" : null,
    body,
    reactions: [],
    created_at: "2026-11-29 10:00:00",
    reply_count: 0,
    delivery_session_id: "chat-1",
    delivery_refusal: null,
    delivery_title: null,
    delivery_chat: 1,
    delivery_harness: "claude-code",
    delivery_hidden: 0,
  };
  return renderToStaticMarkup(
    createElement(BoardRows, { board, profile: { displayName: "Ada" }, posts: [post] })
  );
}
const pills = (html: string) =>
  [...html.matchAll(/<span class="rounded-full bg-primary\/8[^"]*">([^<]*)<\/span>/g)].map(
    (m) => m[1]
  );

it("draws a person's whole @name of a board workspace as a mention, and nothing else", () => {
  const html = render(
    "@Mobile verification rerun, @Mobile too. `@Mobile` and [@Mobile](https://x.test) stay, as do @Mobiles, a@Mobile and @Café; @Cafe is archived but named."
  );
  expect(pills(html)).toEqual(["@Mobile verification", "@Mobile", "@Cafe"]);
  expect(html).toMatch(/<code[^>]*>@Mobile<\/code>/);
});

it("puts a workspace chip only on the coordinator's posts", () => {
  expect(render("@Mobile verification rerun")).not.toContain("Open workspace");
  expect(render("Done.", "bot")).toContain('aria-label="Open workspace, Mobile verification"');
});
