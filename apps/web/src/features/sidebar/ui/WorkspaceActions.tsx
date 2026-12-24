import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import type { WorkspaceStatus } from "@shared/enums";
import { getWorkspaceDisplayName } from "@shared/lib/workspace-name";
import { useSidebar } from "@/components/ui/sidebar";
import { useArchiveWorkspace, useUpdateWorkspaceStatus } from "@/features/workspace/api";
import { RenameDialog } from "@/shared/components/RenameDialog";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import type { Workspace } from "@/shared/types";

interface WorkspaceActions {
  archive: (workspaceId: string) => void;
  setStatus: (workspaceId: string, status: WorkspaceStatus) => void;
  /** The row takes the focus back when the dialog closes. */
  rename: (workspace: Workspace, row: HTMLElement | null) => void;
  renameOpen: boolean;
}

const Actions = createContext<WorkspaceActions | null>(null);

/** What any workspace row in the sidebar can do to its workspace. Null where the browser has no host to ask. */
export const useWorkspaceRowActions = () => useContext(Actions);

/** Around the whole sidebar: a rename stays open when the pointer leaves and the rows fold away. */
export function WorkspaceActionsProvider({ children }: { children: ReactNode }) {
  const { isMobile, setOpenMobile } = useSidebar();
  const archive = useArchiveWorkspace();
  const { mutate: updateStatus } = useUpdateWorkspaceStatus();
  const [renaming, setRenaming] = useState<{ workspace: Workspace; row: HTMLElement | null }>();
  const [renameOpen, setRenameOpen] = useState(false);
  const actions = useMemo<WorkspaceActions>(
    () => ({
      archive: (workspaceId) => {
        if (isMobile) setOpenMobile(false);
        void archive(workspaceId);
      },
      setStatus: (workspaceId, status) => updateStatus({ workspaceId, status }),
      rename: (workspace, row) => {
        setRenaming({ workspace, row });
        setRenameOpen(true);
      },
      renameOpen,
    }),
    [archive, isMobile, renameOpen, setOpenMobile, updateStatus]
  );
  return (
    <Actions.Provider value={isCloudDirectWebMode() ? null : actions}>
      {children}
      <RenameDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        target={renaming ? { kind: "workspace", id: renaming.workspace.id } : null}
        initialValue={renaming ? getWorkspaceDisplayName(renaming.workspace) : ""}
        currentTitle={renaming?.workspace.title}
        getReturnFocusElement={() => renaming?.row}
      />
    </Actions.Provider>
  );
}
