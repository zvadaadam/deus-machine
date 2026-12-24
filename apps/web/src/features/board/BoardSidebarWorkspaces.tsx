import { useContext, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Layers, Network } from "lucide-react";
import type { BoardDetail, BoardListItem } from "@shared/boards";
import { Collapse } from "@/components/ui/collapse";
import { useUnreadStore } from "@/features/session/store/unreadStore";
import { needsPerson } from "@/features/sidebar/lib/status";
import { SidebarRow, SidebarRowMain } from "@/features/sidebar/ui/SidebarRow";
import { WorkspaceMenu } from "@/features/sidebar/ui/WorkspaceMenu";
import { showWorkspace } from "@/features/workspace/lib/openWorkspace";
import { openChat } from "@/features/session/lib/openChat";
import { boardChatTarget } from "./chatLink";
import { waitingByWorkspace } from "./questions";
import { fewWorkers } from "./sidebar";
import { useBoardChannel } from "./queries";
import { BoardWorkspaceProvider, useWorkspaceMark } from "./WorkspaceChip";
import { BoardWorkspaces, useBoardWorkspace } from "./workspaces";

function WorkerIcon({ id }: { id: string }) {
  return useWorkspaceMark(id).icon;
}

function WorkspaceRow({
  id,
  name,
  icon,
  isActive,
  onOpen,
}: {
  id: string;
  name: string;
  icon: ReactNode;
  isActive: boolean;
  onOpen: () => void;
}) {
  const workspace = useBoardWorkspace(id);
  const rowRef = useRef<HTMLDivElement>(null);
  const row = (
    <SidebarRow ref={rowRef} variant="workspace" isActive={isActive} asChild>
      <button
        type="button"
        title={name}
        aria-current={isActive ? "page" : undefined}
        onClick={onOpen}
      >
        <SidebarRowMain className="text-text-secondary text-sm">
          <span aria-hidden className="grid size-4 shrink-0 place-items-center">
            {icon}
          </span>
          <span className="truncate">{name}</span>
        </SidebarRowMain>
      </button>
    </SidebarRow>
  );
  // The rows come with the board, the workspaces with their own read.
  if (!workspace) return row;
  return (
    <WorkspaceMenu
      workspace={workspace}
      isActive={isActive}
      trigger={row}
      rowRef={rowRef}
      onOpenWorkspace={onOpen}
    />
  );
}

/**
 * Under its board in the sidebar: the coordinator, then the workspaces that belong to the board.
 * The sidebar reads a board's channel only here, so only while its rows are showing.
 */
export function BoardSidebarWorkspaces(props: Omit<ComponentProps<typeof Rows>, "board">) {
  const board = useBoardChannel({ boardId: props.listed.id }).data?.board;
  if (!board) return null;
  return (
    <Collapse>
      <BoardWorkspaceProvider>
        <Rows board={board} {...props} />
      </BoardWorkspaceProvider>
    </Collapse>
  );
}

function Rows({
  board,
  listed,
  selectedWorkspaceId,
  onOpen,
}: {
  board: BoardDetail;
  /** The board as the list has it, with the workspaces its coordinator started. */
  listed: BoardListItem;
  selectedWorkspaceId: string | null;
  onOpen: () => void;
}) {
  const [all, showAll] = useState(false);
  const { chat } = boardChatTarget(board, board);
  const waiting = waitingByWorkspace(board);
  const live = useContext(BoardWorkspaces);
  const unread = useUnreadStore((s) => s.unreadSessionIds);
  const workers = Object.entries(board.workspaces).filter(
    ([id, { archived }]) => !archived && listed.workspace_ids.includes(id)
  );
  // The one on screen and those that need the person are never behind "All workers".
  const few = fewWorkers(workers, ([id]) => {
    const workspace = live.get(id);
    return (
      id === selectedWorkspaceId ||
      waiting.has(id) ||
      (!!workspace && needsPerson(workspace, unread))
    );
  });
  const row = (id: string, name: string, icon: ReactNode, open = () => showWorkspace(id)) => (
    <WorkspaceRow
      key={id}
      id={id}
      name={name}
      icon={icon}
      isActive={id === selectedWorkspaceId}
      onOpen={() => {
        open();
        onOpen();
      }}
    />
  );
  return (
    <div
      role="group"
      aria-label="Board workspaces"
      className="border-border-subtle ml-4.5 border-l pl-1"
    >
      {row(
        board.workspace_id,
        "Coordinator",
        <Network size={13} className="text-text-muted" />,
        // The chat its posts go to, which the workspace may not have on screen.
        chat ? () => openChat(board.workspace_id, chat) : undefined
      )}
      {(all ? workers : few).map(([id, { name }]) => row(id, name, <WorkerIcon id={id} />))}
      {workers.length > few.length && (
        <SidebarRow variant="workspace" asChild>
          <button type="button" aria-expanded={all} onClick={() => showAll(!all)}>
            <SidebarRowMain className="text-text-muted text-sm">
              <span aria-hidden className="grid size-4 shrink-0 place-items-center">
                <Layers size={13} />
              </span>
              {all ? "Show fewer" : `All workers (${workers.length})`}
            </SidebarRowMain>
          </button>
        </SidebarRow>
      )}
    </div>
  );
}
