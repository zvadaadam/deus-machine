import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Board, BoardPost } from "@shared/boards";
import { BoardAvatar } from "../../../apps/web/src/features/board/BoardAvatar";
import { makeBoard } from "./fixtures";

it("derives the coordinator's square mark from the board and gives a person a circle", () => {
  function avatar(kind: BoardPost["author_kind"], changes: Partial<Board> = {}) {
    return renderToStaticMarkup(createElement(BoardAvatar, { kind, board: makeBoard(changes) }));
  }
  const mark = avatar("bot");
  expect(mark).toBe(avatar("bot", { name: "Renamed board", delivery_session_id: "new-chat" }));
  expect(mark).not.toBe(avatar("bot", { id: "another-board" }));
  expect(mark).toContain("rounded-[20%]");
  expect(avatar("person")).toContain("rounded-full");
});
