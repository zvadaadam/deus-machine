import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { BoardRows } from "@/features/board/BoardMessage";
import { makeBoard, makePost } from "./fixtures";

vi.mock("@/features/board/BoardReceipt", () => ({ BoardReceipt: () => null }));
vi.mock("@/features/board/BoardReactions", () => ({ BoardReactions: () => null }));
vi.mock("@/features/file-browser/lib/pierreIcons", () => ({ PierreFileIcon: () => null }));

const board = makeBoard();
const posts = [
  makePost(),
  makePost({ id: "p2", seq: 2, author_kind: "bot", body: "Can @you check the notes?" }),
];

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
