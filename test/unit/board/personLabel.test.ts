import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { BoardDetail, BoardRow } from "@shared/boards";
import { BoardRows } from "@/features/board/BoardMessage";

vi.mock("@/features/board/BoardReceipt", () => ({ BoardReceipt: () => null }));
vi.mock("@/features/board/BoardReactions", () => ({ BoardReactions: () => null }));
vi.mock("@/features/file-browser/lib/pierreIcons", () => ({ PierreFileIcon: () => null }));

const board: BoardDetail = {
  id: "board-1",
  name: "Release desk",
  workspace_id: "mars",
  coordinator_name: "Mobile",
  last_seq: 2,
  waiting: 0,
  delivery_session_id: null,
  delivery_title: null,
  delivery_chat: null,
  delivery_harness: null,
  read_only: null,
  coordinator_model: "claude-code:sonnet",
  worker_models: ["claude-code:sonnet"],
  workspaces: {},
};
const post = (seq: number, author_kind: BoardRow["author_kind"], body: string): BoardRow => ({
  id: "post-" + seq,
  seq,
  thread_seq: null,
  author_kind,
  about_workspace_id: null,
  body,
  reactions: [],
  created_at: "2026-11-29 10:00:00",
  reply_count: 0,
  delivery_session_id: null,
  delivery_refusal: null,
  delivery_title: null,
  delivery_chat: null,
  delivery_harness: null,
  delivery_hidden: null,
});
const posts = [post(1, "person", "Ship it?"), post(2, "bot", "Can @you check the notes?")];

function render(profile: Parameters<typeof BoardRows>[0]["profile"]) {
  return renderToStaticMarkup(createElement(BoardRows, { board, profile, posts }));
}

it("signed out, the board calls the person You, in their posts and in mentions", () => {
  const html = render({ login: null, displayName: null, avatarUrl: null });
  expect(html).toContain(">You</strong>");
  expect(html).toMatch(/<span class="[^"]*text-primary[^"]*">@You<\/span>/);
  expect(html).not.toContain("My Account");
});

it("signed in, the board uses the person's display name, else their login", () => {
  expect(render({ displayName: "Ada Lovelace", login: "ada" })).toContain(">@Ada Lovelace</span>");
  expect(render({ displayName: null, login: "ada" })).toContain(">@ada</span>");
});
