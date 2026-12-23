import { useRef, type ReactElement, type RefObject } from "react";
import { Archive, FolderOpen, Link, Pencil } from "lucide-react";
import { ContextMenu, ContextMenuItem, ContextMenuSub } from "@/components/ui/context-menu";
import { canArchive } from "@/features/workspace/lib/startState";
import { copyWorkspaceLink } from "@/features/workspace/lib/workspaceAddress";
import type { Workspace } from "@/shared/types";
import { WorkflowStatusIcon } from "./WorkflowStatusIcon";
import { useWorkspaceRowActions } from "./WorkspaceActions";
import { WorkspaceStatusChoices } from "./WorkspaceStatusMenu";

/** The menu of every row that stands for a workspace: right-click, Shift-F10, or a long press on touch. */
export function WorkspaceMenu({
  workspace,
  isActive,
  trigger,
  rowRef,
  onOpenWorkspace,
  onOpenChange,
}: {
  workspace: Workspace;
  isActive: boolean;
  trigger: ReactElement;
  rowRef: RefObject<HTMLElement>;
  onOpenWorkspace: () => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const actions = useWorkspaceRowActions();
  const openingDialogRef = useRef(false);
  return (
    <ContextMenu
      trigger={trigger}
      onOpenChange={(open) => {
        onOpenChange?.(open);
        if (open) openingDialogRef.current = false;
      }}
      onCloseAutoFocus={(event) => {
        if (openingDialogRef.current) {
          openingDialogRef.current = false;
          event.preventDefault();
        }
      }}
    >
      {!isActive && (
        <ContextMenuItem onSelect={onOpenWorkspace}>
          <FolderOpen />
          Open workspace
        </ContextMenuItem>
      )}
      {actions && workspace.state !== "archived" && (
        <ContextMenuItem
          onSelect={() => {
            openingDialogRef.current = true;
            actions.rename(workspace, rowRef.current);
          }}
        >
          <Pencil />
          Rename
        </ContextMenuItem>
      )}
      <ContextMenuItem onSelect={() => copyWorkspaceLink({ workspaceId: workspace.id })}>
        <Link />
        Copy link
      </ContextMenuItem>
      {actions && (
        <ContextMenuSub
          label={
            <>
              <span aria-hidden="true">
                <WorkflowStatusIcon status={workspace.status} />
              </span>
              Set status
            </>
          }
        >
          <WorkspaceStatusChoices
            Item={ContextMenuItem}
            currentStatus={workspace.status}
            onStatusChange={(status) => actions.setStatus(workspace.id, status)}
          />
        </ContextMenuSub>
      )}
      {actions && canArchive(workspace) && (
        <ContextMenuItem onSelect={() => actions.archive(workspace.id)}>
          <Archive />
          Archive workspace
        </ContextMenuItem>
      )}
    </ContextMenu>
  );
}
