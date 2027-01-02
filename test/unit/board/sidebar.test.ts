import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceStatus } from "@shared/enums";
import { queryKeys } from "@/shared/api/queryKeys";
import { SIDEBAR_WORKSPACE_STATE } from "@/features/workspace/api";
import { BoardsSection } from "@/features/board/BoardsSection";
import { boardOnScreen } from "@/features/board/sidebar";
import { byStatus } from "@/features/board/workspaces";
import type { Workspace } from "@/features/workspace/types";
import { listedBoard } from "./fixtures";

const { address, view } = vi.hoisted(() => ({
  address: { boardId: undefined as string | undefined },
  view: { folded: [] as string[] },
}));
const boards = [
  listedBoard("one", "lead-1", "shared"),
  listedBoard("two", "lead-2", "worker"),
  listedBoard("three", "lead-3"),
];
const live = (id: string, status: WorkspaceStatus, more: object = {}) =>
  ({
    id,
    title: id,
    state: "ready",
    status,
    setup_status: "completed",
    chats: [],
    ...more,
  }) as unknown as Workspace;

// A static render reads a store's first state only. The board journey folds for real.
vi.mock("@/features/board/view", () => ({
  useBoardView: (read: (state: typeof view) => unknown) => read(view),
}));
vi.mock("@/features/board/queries", () => ({ useBoardSeenScope: () => "" }));
vi.mock("@/features/board/address", async (original) => ({
  ...(await original<typeof import("@/features/board/address")>()),
  useBoardAddress: () => (address.boardId ? { boardId: address.boardId } : undefined),
}));
vi.mock("@/components/ui/sidebar", () => ({ useSidebar: () => ({}) }));
vi.mock("@/shared/components/RenameDialog", () => ({ RenameDialog: () => null }));

const client = new QueryClient();
const open = (...workspaces: Workspace[]) =>
  client.setQueryData(queryKeys.workspaces.byRepo(SIDEBAR_WORKSPACE_STATE), [
    { workspaces: [...boards.map((b) => live(b.workspace_id, "in-progress")), ...workspaces] },
  ]);
/** The sidebar's boards, with this board's page or this workspace on screen. */
function section(boardId?: string, selectedWorkspaceId: string | null = null, list = boards) {
  address.boardId = boardId;
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(BoardsSection, { boards: list, selectedWorkspaceId })
    )
  );
}

beforeEach(() => {
  client.clear();
  view.folded = [];
});

it("finds the board on screen, else the one that lists the workspace on screen", () => {
  expect(boardOnScreen(boards, "three", null)).toBe("three");
  expect(boardOnScreen(boards, undefined, "worker")).toBe("two");
  expect(boardOnScreen(boards, undefined, "lead-2")).toBe("two");
  expect(boardOnScreen(boards, undefined, "elsewhere")).toBeUndefined();
  expect(boardOnScreen(boards, undefined, null)).toBeUndefined();
});

it("puts what goes on first and what is over last, each in the order given", () => {
  const groups = byStatus([
    live("merged", "done"),
    live("newer", "in-progress"),
    live("dropped", "canceled"),
    live("older", "in-progress"),
    live("open", "in-review"),
  ]);
  expect(groups.map(({ status, rows }) => [status, ...rows.map(({ id }) => id)])).toEqual([
    ["in-progress", "newer", "older"],
    ["in-review", "open"],
    ["done", "merged"],
    ["canceled", "dropped"],
  ]);
});

it("gives a board its own unfinished workspaces, never hiding one that needs the person", () => {
  const rows = (...screen: Parameters<typeof section>) =>
    [...section(...screen).matchAll(/<button type="button" title="([^"]*)"/g)].map(
      ([, name]) => name
    );
  open(live("shared", "in-progress"), live("worker", "in-progress"), live("mine", "in-progress"));
  expect(rows("one")).toEqual(["Coordinator", "shared"]);
  expect(rows("two")).toEqual(["Coordinator", "worker"]);

  const ids = ["merged", "a", "b", "failed", "asking", "questioned", "archived"];
  const three = [
    { ...listedBoard("three", "lead-3", ...ids), waiting_workspace_ids: ["questioned"] },
  ];
  const going = [live("a", "in-review"), live("b", "in-progress")];
  open(live("merged", "done"), ...going);
  expect(rows("three", null, three)).toEqual(["Coordinator", "b", "a"]);
  // One that is over stays while it is on screen.
  expect(rows("three", "merged", three)).toEqual(["Coordinator", "b", "a", "merged"]);
  open(
    ...going,
    live("failed", "done", { state: "error" }),
    live("asking", "done", { chats: [{ id: "chat", status: "needs_response" }] }),
    live("questioned", "done")
  );
  expect(rows("three", null, three)).toEqual([
    "Coordinator",
    "b",
    "a",
    "failed",
    "asking",
    "questioned",
  ]);
});

it("opens the board on screen only, and keeps a folded one folded with its row lit for the workspace inside", () => {
  const folds = (html: string) =>
    [...html.matchAll(/aria-label="(Hide|Show) workspaces in ([^"]*)"/g)].map(([, does, board]) => [
      does,
      board,
    ]);
  const lit = (html: string) =>
    [...html.matchAll(/<button(?=[^>]*data-active)[^>]*data-board-id="([^"]*)"/g)].map(
      ([, id]) => id
    );
  expect(folds(section("three"))).toEqual([["Hide", "three"]]);
  expect(folds(section(undefined, "elsewhere"))).toEqual([]);
  view.folded = ["two"];
  expect(folds(section("two"))).toEqual([["Show", "two"]]);
  const inside = section(undefined, "worker");
  expect(folds(inside)).toEqual([["Show", "two"]]);
  expect(lit(inside)).toEqual(["two"]);
  // The lit row is not the page: pressing it opens the board.
  expect(inside).not.toContain("aria-current");
  // Another board keeps its own, and its row leaves the light to the workspace's.
  const other = section(undefined, "shared");
  expect(folds(other)).toEqual([["Hide", "one"]]);
  expect(lit(other)).toEqual([]);
});
