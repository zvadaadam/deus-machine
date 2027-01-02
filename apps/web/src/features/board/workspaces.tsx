import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { Board } from "@shared/boards";
import type { WorkspaceStatus } from "@shared/enums";
import { useWorkspacesByRepo } from "@/features/workspace/api/workspace.queries";
import type { Workspace } from "@/features/workspace/types";

const OpenWorkspaces = createContext<ReadonlyMap<string, Workspace>>(new Map());

/** The workspaces that are not archived, live, as the sidebar lists them. */
export function BoardWorkspaceProvider({ children }: { children: ReactNode }) {
  const { data } = useWorkspacesByRepo();
  const workspaces = useMemo(
    () => new Map(data?.flatMap((group) => group.workspaces.map((w) => [w.id, w] as const))),
    [data]
  );
  return <OpenWorkspaces.Provider value={workspaces}>{children}</OpenWorkspaces.Provider>;
}

export function useBoardWorkspace(id: string | null) {
  const workspaces = useContext(OpenWorkspaces);
  return id ? workspaces.get(id) : undefined;
}

/** Those of these workspaces that are not archived, in the order given. */
export function useBoardWorkspaces(ids: readonly string[]) {
  const workspaces = useContext(OpenWorkspaces);
  return ids.flatMap((id) => workspaces.get(id) ?? []);
}

/** Whether the chat the board delivers to is working. Another chat of its workspace does not count. */
export function useCoordinatorWorking(board: Board) {
  return useBoardWorkspace(board.workspace_id)?.chats?.some(
    ({ id, status }) => id === board.delivery_session_id && status === "working"
  );
}

export const isFinished = (status: WorkspaceStatus) => status === "done" || status === "canceled";

const order: WorkspaceStatus[] = ["in-progress", "in-review", "backlog", "done", "canceled"];

/** By the status the person or Deus set, what goes on first. The board's panel and the sidebar use this order. */
export const byStatus = (workspaces: readonly Workspace[]) =>
  order.flatMap((status) => {
    const rows = workspaces.filter((workspace) => workspace.status === status);
    return rows.length ? [{ status, rows }] : [];
  });
