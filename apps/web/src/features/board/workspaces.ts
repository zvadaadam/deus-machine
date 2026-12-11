import { createContext, useContext } from "react";
import type { Workspace } from "@/features/workspace/types";

export const BoardWorkspaces = createContext<ReadonlyMap<string, Workspace>>(new Map());
export function useBoardWorkspace(id: string | null) {
  const workspaces = useContext(BoardWorkspaces);
  return id ? workspaces.get(id) : undefined;
}
