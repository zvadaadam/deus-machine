import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import type { BoardDetail } from "@shared/boards";
import type { WorkspaceStatus } from "@shared/enums";
import { queryKeys } from "@/shared/api/queryKeys";
import { SIDEBAR_WORKSPACE_STATE } from "@/features/workspace/api";
import { BoardPanel } from "@/features/board/BoardPanel";
import { BoardWorkspaceProvider } from "@/features/board/workspaces";
import { makeBoard } from "./fixtures";

const { asked } = vi.hoisted(() => ({ asked: vi.fn() }));
vi.mock("@/features/workspace/api", async (original) => ({
  ...(await original<typeof import("@/features/workspace/api")>()),
  usePRStatus: asked,
}));
vi.mock("@/platform/ws/useRuntimeClient", () => ({ useRuntimeClient: () => ({}) }));
vi.mock("@/components/ui/sidebar", () => ({ useSidebar: () => ({}) }));
vi.mock("@/shared/components/RenameDialog", () => ({ RenameDialog: () => null }));
vi.mock("@/assets/agents", () => ({ getAgentLogo: () => null }));
vi.stubGlobal("window", { location: new URL("http://localhost:1420/s/local/b/board-1") });

const pr = (number: number) => ({ number, url: `https://github.com/a/b/pull/${number}` });
const board = makeBoard({
  workspaces: {
    icons: { name: "New icons", archived: false, pr: pr(12) },
    export: { name: "Export presets", archived: false },
    sound: { name: "Sound check", archived: false, pr: pr(11) },
    intro: { name: "Intro screen", archived: false, pr: pr(9) },
    old: { name: "Old branch", archived: true, pr: pr(4) },
  },
});
const live = (id: string, status: WorkspaceStatus, more: object = {}) => ({
  id,
  title: board.workspaces[id]?.name,
  state: "ready",
  status,
  setup_status: "completed",
  chats: [],
  ...more,
});
const lead = (...statuses: string[]) =>
  live("lead", "in-progress", {
    chats: statuses.map((status, i) => ({ id: `chat-${i + 1}`, status })),
  });
const workers = [
  live("intro", "done", { pr_state: "merged" }),
  live("icons", "in-review", { pr_state: "open", pr_ci_status: "passing" }),
  live("export", "in-progress", { chats: [{ id: "c", status: "working" }] }),
  live("sound", "in-review", { pr_state: "open", pr_ci_status: "pending" }),
];

function panel(changes: Partial<BoardDetail> = {}, workspaces = [lead("working"), ...workers]) {
  const client = new QueryClient();
  client.setQueryData(queryKeys.workspaces.byRepo(SIDEBAR_WORKSPACE_STATE), [{ workspaces }]);
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        BoardWorkspaceProvider,
        null,
        createElement(BoardPanel, { board: { ...board, ...changes } })
      )
    )
  );
  return { html, text: html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|") };
}

beforeEach(() => asked.mockReset());

it("opens on the workspaces: each group with what its work waits for, the finished on one line", () => {
  const { html, text } = panel();
  expect(text).toContain("|Workspaces|Models|Settings|Coordinator|Working|");
  expect(text).toContain("|In Progress|1|Export presets|Working|");
  expect(text).toContain(
    "|In Review|2|New icons|Checks passed|#12|Sound check|Checks running|#11|"
  );
  expect(text).toContain("|Done|1|Archive all|Intro screen|#9|Archived|1|");
  // The person opens the archived ones.
  expect(text).not.toContain("Old branch");
  const links = [...html.matchAll(/<a href="([^"]*)"[^>]*>#(\d+)<\/a>/g)];
  expect(links.map(([, url, number]) => ({ number: Number(number), url }))).toEqual([
    pr(12),
    pr(11),
    pr(9),
  ]);
});

it("asks GitHub about what is in review, and about nothing else", () => {
  panel();
  expect(asked.mock.calls.flatMap(([workspace]) => workspace?.id ?? [])).toEqual([
    "icons",
    "sound",
  ]);
});

it("counts a workspace's questions in its row, a finished one's too", () => {
  const question = { thread: 1, title: "Which build?", created_at: "2026-03-01" };
  const { text } = panel({
    questions: [
      { ...question, seq: 1, about_workspace_id: "sound" },
      { ...question, seq: 2, about_workspace_id: "sound" },
      { ...question, seq: 3, about_workspace_id: "intro" },
      { ...question, seq: 4, about_workspace_id: null },
    ],
  });
  expect(text).toContain("|Sound check|2 questions · |Checks running|");
  expect(text).toContain("|Intro screen|1 question · |Merged|");
  expect(text.match(/question/g)).toHaveLength(2);
});

it("calls the coordinator working only while the chat the board delivers to works", () => {
  expect(panel({}, [lead("idle", "working")]).text).toContain("|Coordinator|Idle|");
});

it("offers to archive a finished group only when something in it can be", () => {
  const failed = live("intro", "done", { state: "error", start_recoverable: true });
  const { text } = panel({}, [lead("idle"), failed]);
  expect(text).toContain("|Done|1|Intro screen|");
});

it("says what a board without workspaces is for, and opens no coordinator on a closed one", () => {
  expect(panel({ workspaces: {} }).text).toContain("The coordinator starts one for each task.");
  const { html, text } = panel({ read_only: "archived" });
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Coordinator/);
  expect(text).toContain("|Coordinator|In Progress|");
});
