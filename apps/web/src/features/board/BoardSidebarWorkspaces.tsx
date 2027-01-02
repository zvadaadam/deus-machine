import { useRef } from "react";
import { Network } from "lucide-react";
import type { BoardListItem } from "@shared/boards";
import { getWorkspaceDisplayName } from "@shared/lib/workspace-name";
import { useUnreadStore } from "@/features/session/store/unreadStore";
import { needsPerson } from "@/features/sidebar/lib/status";
import { SidebarRow, SidebarRowMain } from "@/features/sidebar/ui/SidebarRow";
import { WorkspaceMenu } from "@/features/sidebar/ui/WorkspaceMenu";
import { showWorkspace } from "@/features/workspace/lib/openWorkspace";
import type { Workspace } from "@/features/workspace/types";
import { openCoordinator } from "./chatLink";
import { useWorkspaceMark } from "./WorkspaceChip";
import { byStatus, isFinished, useBoardWorkspaces } from "./workspaces";

/** The coordinator's row opens the chat the board's posts go to, any other its workspace. */
function WorkspaceRow({
  board,
  workspace,
  isActive,
  onOpen,
}: {
  board: BoardListItem;
  workspace: Workspace;
  isActive: boolean;
  onOpen: () => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const { icon } = useWorkspaceMark(workspace);
  const coordinates = workspace.id === board.workspace_id;
  const name = coordinates ? "Coordinator" : getWorkspaceDisplayName(workspace);
  const open = () => {
    if (coordinates) openCoordinator(board);
    else showWorkspace(workspace.id);
    onOpen();
  };
  return (
    <WorkspaceMenu
      workspace={workspace}
      isActive={isActive}
      rowRef={rowRef}
      onOpenWorkspace={open}
      trigger={
        <SidebarRow ref={rowRef} variant="workspace" isActive={isActive} asChild>
          <button
            type="button"
            title={name}
            aria-current={isActive ? "page" : undefined}
            onClick={open}
          >
            <SidebarRowMain className="text-text-secondary text-sm">
              <span aria-hidden className="grid size-4 shrink-0 place-items-center">
                {coordinates ? <Network size={13} className="text-text-muted" /> : icon}
              </span>
              <span className="truncate">{name}</span>
            </SidebarRowMain>
          </button>
        </SidebarRow>
      }
    />
  );
}

/** Under its board in the sidebar: the coordinator, then the workspaces it started. */
export function BoardSidebarWorkspaces({
  board,
  selectedWorkspaceId,
  onOpen,
}: {
  board: BoardListItem;
  selectedWorkspaceId: string | null;
  onOpen: () => void;
}) {
  const unread = useUnreadStore((s) => s.unreadSessionIds);
  const coordinator = useBoardWorkspaces([board.workspace_id]);
  // A finished one stays while it is on screen or needs the person. The board's panel lists the rest.
  const workers = useBoardWorkspaces(board.workspace_ids).filter(
    (workspace) =>
      !isFinished(workspace.status) ||
      workspace.id === selectedWorkspaceId ||
      board.waiting_workspace_ids.includes(workspace.id) ||
      needsPerson(workspace, unread)
  );
  return (
    <div
      role="group"
      aria-label="Board workspaces"
      className="border-border-subtle ml-4.5 border-l pl-1"
    >
      {[...coordinator, ...byStatus(workers).flatMap(({ rows }) => rows)].map((workspace) => (
        <WorkspaceRow
          key={workspace.id}
          board={board}
          workspace={workspace}
          isActive={workspace.id === selectedWorkspaceId}
          onOpen={onOpen}
        />
      ))}
    </div>
  );
}
