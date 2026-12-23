import { useMemo, useState } from "react";
import type { BoardListItem } from "@shared/boards";

/**
 * The one board a workspace belongs to: its coordinator's, else the first in the list that names
 * it. It decides which board the sidebar opens, which workspaces leave their project and which
 * rows a board has.
 */
export const boardOf = (boards: readonly BoardListItem[], workspaceId: string) =>
  boards.find((board) => board.workspace_id === workspaceId) ??
  boards.find((board) => board.workspace_ids.includes(workspaceId));

/** The board whose workspaces show: the one on screen, else that of the workspace on screen. */
export const boardOnScreen = (
  boards: readonly BoardListItem[],
  boardId: string | undefined,
  workspaceId: string | null
) => boardId ?? (workspaceId ? boardOf(boards, workspaceId)?.id : undefined);

/** Folded by the person, for as long as the same board or workspace stays on screen. */
export function useFold(boardId: string | undefined, workspaceId: string | null) {
  const screen = useMemo(() => ({ boardId, workspaceId }), [boardId, workspaceId]);
  const [foldedOn, setFoldedOn] = useState<typeof screen>();
  const folded = foldedOn === screen;
  return [folded, () => setFoldedOn(folded ? undefined : screen)] as const;
}

/** The workers in view: three, and every one that is `pinned`. They keep their order. */
export function fewWorkers<T>(workers: readonly T[], pinned: (worker: T) => boolean) {
  let room = 3 - workers.filter(pinned).length;
  return workers.filter((worker) => pinned(worker) || room-- > 0);
}
