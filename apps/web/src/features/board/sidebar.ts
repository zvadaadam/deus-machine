import type { BoardListItem } from "@shared/boards";

/** The board a workspace is listed under: its coordinator's workspace or one that coordinator started. */
export const boardOf = (boards: readonly BoardListItem[], workspaceId: string) =>
  boards.find(
    (board) => board.workspace_id === workspaceId || board.workspace_ids.includes(workspaceId)
  );

/** The board whose workspaces show: the one on screen, else that of the workspace on screen. */
export const boardOnScreen = (
  boards: readonly BoardListItem[],
  boardId: string | undefined,
  workspaceId: string | null
) => boardId ?? (workspaceId ? boardOf(boards, workspaceId)?.id : undefined);
