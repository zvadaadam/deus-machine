import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import type { BoardListItem } from "@shared/boards";
import { queryKeys } from "@/shared/api/queryKeys";
import { SIDEBAR_WORKSPACE_STATE } from "@/features/workspace/api";
import { BoardsSection } from "@/features/board/BoardsSection";
import { boardOnScreen, useFold } from "@/features/board/sidebar";

const { address, channel } = vi.hoisted(() => ({
  address: { boardId: undefined as string | undefined },
  channel: vi.fn(),
}));
const boards = [
  { id: "one", name: "One", workspace_id: "lead-1", workspace_ids: ["shared", "lead-2"] },
  { id: "two", name: "Two", workspace_id: "lead-2", workspace_ids: ["shared", "worker"] },
  { id: "three", name: "Three", workspace_id: "lead-3", workspace_ids: [] },
] as unknown as BoardListItem[];

vi.mock("@/features/board/queries", () => ({
  useBoardSeenScope: () => "",
  useBoardChannel: channel,
}));
vi.mock("@/features/board/address", async (original) => ({
  ...(await original<typeof import("@/features/board/address")>()),
  useBoardAddress: () => (address.boardId ? { boardId: address.boardId } : undefined),
}));
vi.mock("@/components/ui/sidebar", () => ({ useSidebar: () => ({}) }));
vi.mock("@/shared/components/RenameDialog", () => ({ RenameDialog: () => null }));
vi.mock("@/shared/hooks/useExperimentalFeature", () => ({ useExperimentalFeature: () => false }));

beforeEach(() => {
  channel.mockReset().mockReturnValue({});
});

it("finds the board on screen, else the one board that owns the workspace on screen", () => {
  expect(boardOnScreen(boards, "three", null)).toBe("three");
  expect(boardOnScreen(boards, undefined, "worker")).toBe("two");
  // Two boards list it: the first one opens.
  expect(boardOnScreen(boards, undefined, "shared")).toBe("one");
  // A coordinator's own board comes before one that only mentions it.
  expect(boardOnScreen(boards, undefined, "lead-2")).toBe("two");
  expect(boardOnScreen(boards, undefined, "elsewhere")).toBeUndefined();
  expect(boardOnScreen(boards, undefined, null)).toBeUndefined();
});

it("follows the channel of the one open board, and of none when no board is on screen", () => {
  const render = (boardId: string | undefined, selectedWorkspaceId: string | null) => {
    address.boardId = boardId;
    channel.mockClear();
    const html = renderToStaticMarkup(
      createElement(BoardsSection, { boards, selectedWorkspaceId })
    );
    return [html.match(/aria-label="Hide workspaces in ([^"]*)"/g), channel.mock.calls.flat()];
  };
  const open = (name: string) => [`aria-label="Hide workspaces in ${name}"`];
  expect(render("three", null)).toEqual([open("three"), [{ boardId: "three" }]]);
  expect(render(undefined, "shared")).toEqual([open("one"), [{ boardId: "one" }]]);
  expect(render(undefined, "elsewhere")).toEqual([null, []]);
});

it("gives a board its own workspaces, never hiding one that needs the person", () => {
  let listed = boards;
  let named = ["lead-1", "shared", "worker", "lead-2", "mine"];
  const client = new QueryClient();
  channel.mockImplementation(({ boardId }: { boardId: string }) => ({
    data: {
      board: {
        ...listed.find(({ id }) => id === boardId),
        workspaces: Object.fromEntries(named.map((id) => [id, { name: id, archived: false }])),
      },
    },
  }));
  const rows = (boardId: string) => {
    address.boardId = boardId;
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(BoardsSection, { boards: listed, selectedWorkspaceId: null })
      )
    );
    return [...html.matchAll(/<button type="button" title="([^"]*)"/g)].map(([, name]) => name);
  };
  // Two boards name "shared", which is on the first. The person started "mine", which stays out.
  expect(rows("one")).toEqual(["Coordinator", "shared"]);
  expect(rows("two")).toEqual(["Coordinator", "worker"]);

  named = ["a", "b", "c", "failed", "asking"];
  listed = [{ ...boards[2]!, workspace_ids: named }];
  expect(rows("three")).toEqual(["Coordinator", "a", "b", "c"]);
  const started = { state: "ready", status: "backlog", setup_status: "completed" };
  const asking = { id: "chat", status: "needs_response" };
  client.setQueryData(queryKeys.workspaces.byRepo(SIDEBAR_WORKSPACE_STATE), [
    {
      workspaces: [
        { ...started, id: "failed", state: "error" },
        { ...started, id: "asking", chats: [asking] },
      ],
    },
  ]);
  expect(rows("three")).toEqual(["Coordinator", "a", "failed", "asking"]);
});

it("keeps a board folded only while the same thing is on screen", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }));
  const root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
  let fold!: ReturnType<typeof useFold>;
  function Fold({ board, workspace }: { board?: string; workspace: string | null }) {
    fold = useFold(board, workspace);
    return null;
  }
  const show = (workspace: string | null, board?: string) => {
    act(() => root.render(createElement(Fold, { workspace, board })));
    return fold[0];
  };
  const toggle = () => act(() => fold[1]());
  show("worker");
  toggle();
  expect(show("worker")).toBe(true);
  expect(show("shared")).toBe(false);
  // Leaving ends the fold, so coming back by a link shows the row.
  expect(show("worker")).toBe(false);
  toggle();
  expect(show("worker", "two")).toBe(false);
  toggle();
  toggle();
  expect(fold[0]).toBe(false);
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
