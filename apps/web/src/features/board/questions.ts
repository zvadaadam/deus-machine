import type { BoardDetail } from "@shared/boards";

export const questionCount = (count: number) =>
  `${count} ${count === 1 ? "question" : "questions"}`;

/** How many open questions wait on the person, by the workspace each is about. A board that takes no answer waits on none. */
export function waitingByWorkspace(board: BoardDetail) {
  const waiting = new Map<string, number>();
  for (const { about_workspace_id: id } of board.read_only ? [] : board.questions) {
    if (id) waiting.set(id, (waiting.get(id) ?? 0) + 1);
  }
  return waiting;
}
