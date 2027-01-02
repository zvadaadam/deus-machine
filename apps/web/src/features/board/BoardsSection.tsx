import { useRef, useState } from "react";
import { AnimatePresence } from "framer-motion";
import { ChevronDown, Hash, Pencil } from "lucide-react";
import { channelName, type BoardListItem } from "@shared/boards";
import { AnimatedTitle } from "@/components/ui/animated-title";
import { Collapse } from "@/components/ui/collapse";
import { ContextMenu, ContextMenuItem } from "@/components/ui/context-menu";
import { Glide } from "@/components/ui/glide";
import { useSidebar } from "@/components/ui/sidebar";
import { useUnreadStore } from "@/features/session/store/unreadStore";
import {
  SidebarAddRow,
  SidebarHeading,
  SidebarHeadingAdd,
  SidebarRow,
  SidebarRowMain,
} from "@/features/sidebar/ui/SidebarRow";
import { RenameDialog } from "@/shared/components/RenameDialog";
import { cn } from "@/shared/lib/utils";
import { NEW_BOARD, openBoard, useBoardAddress } from "./address";
import { BoardSidebarWorkspaces } from "./BoardSidebarWorkspaces";
import { useBoardSeenScope } from "./queries";
import { questionCount } from "./questions";
import { boardOnScreen } from "./sidebar";
import { boardViewActions, useBoardView } from "./view";
import { BoardWorkspaceProvider } from "./workspaces";

/** A board's row, open on its workspaces while the board or one of them is on screen. */
function BoardEntry({
  board,
  isActive,
  isShown,
  selectedWorkspaceId,
  onOpen,
}: {
  board: BoardListItem;
  /** The board itself is on screen. */
  isActive: boolean;
  /** The board or one of its workspaces is. */
  isShown: boolean;
  selectedWorkspaceId: string | null;
  /** It opened itself or one of its workspaces. */
  onOpen: () => void;
}) {
  const seenKey = useBoardSeenScope() + board.id;
  const unread = useUnreadStore((s) => board.last_seq > (s.seenBoards[seenKey] ?? 0));
  const folded = useBoardView((s) => s.folded.includes(board.id));
  const rowRef = useRef<HTMLButtonElement>(null);
  const [renaming, setRenaming] = useState(false);
  const channel = channelName(board.name);
  const open = () => {
    openBoard(board.id);
    onOpen();
  };
  const row = (
    <SidebarRow
      // Folded, it stands for the workspace on screen too, whose own row is away.
      isActive={isActive || (isShown && folded)}
      variant="action"
      className="pointer-coarse:min-h-10"
      asChild
    >
      <button
        ref={rowRef}
        type="button"
        data-board-id={board.id}
        aria-current={isActive ? "page" : undefined}
        onClick={open}
        className="pr-9"
      >
        <SidebarRowMain>
          <Hash size={14} className="text-text-muted shrink-0" />
          <span className="truncate text-sm">
            <AnimatedTitle text={channel} entityId={board.id} />
          </span>
        </SidebarRowMain>
        <span className="flex shrink-0 items-center gap-1.5 empty:hidden">
          {board.waiting > 0 && (
            <span
              role="img"
              aria-label={`${questionCount(board.waiting)} waiting`}
              className="bg-warning/15 text-warning grid h-4.5 min-w-4.5 place-items-center rounded-full px-1 text-center text-xs font-medium tabular-nums"
            >
              {board.waiting}
            </span>
          )}
          {unread && (
            <span
              className="bg-accent-gold size-1.5 shrink-0 rounded-full"
              aria-label="Unread posts"
            />
          )}
        </span>
      </button>
    </SidebarRow>
  );
  return (
    <div>
      <div className="relative">
        {isActive && board.read_only ? (
          row
        ) : (
          <ContextMenu trigger={row}>
            {!isActive && (
              <ContextMenuItem onSelect={open}>
                <Hash />
                Open board
              </ContextMenuItem>
            )}
            {!board.read_only && (
              <ContextMenuItem onSelect={() => setRenaming(true)}>
                <Pencil />
                Rename
              </ContextMenuItem>
            )}
          </ContextMenu>
        )}
        {isShown && (
          <button
            type="button"
            aria-label={`${folded ? "Show" : "Hide"} workspaces in ${channel}`}
            aria-expanded={!folded}
            onClick={() => boardViewActions.toggleFold(board.id)}
            className="control-interaction text-text-muted hover:bg-control-hover hover:text-foreground absolute inset-y-0 right-2 my-auto grid size-6 place-items-center rounded-md pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5"
          >
            <ChevronDown size={13} className={cn("transition-transform", folded && "-rotate-90")} />
          </button>
        )}
      </div>
      <AnimatePresence initial={false}>
        {isShown && !folded && (
          <Collapse key="workspaces">
            <BoardWorkspaceProvider>
              <BoardSidebarWorkspaces
                board={board}
                selectedWorkspaceId={selectedWorkspaceId}
                onOpen={onOpen}
              />
            </BoardWorkspaceProvider>
          </Collapse>
        )}
      </AnimatePresence>
      <RenameDialog
        open={renaming}
        onOpenChange={setRenaming}
        target={{ kind: "board", id: board.id }}
        initialValue={board.name}
        currentTitle={board.name}
        getReturnFocusElement={() => rowRef.current}
      />
    </div>
  );
}

export function BoardsSection({
  boards,
  selectedWorkspaceId,
}: {
  boards: readonly BoardListItem[];
  selectedWorkspaceId: string | null;
}) {
  const selected = useBoardAddress()?.boardId;
  const shown = boardOnScreen(boards, selected, selectedWorkspaceId);
  const { isMobile, setOpenMobile } = useSidebar();
  const closeSheet = () => {
    if (isMobile) setOpenMobile(false);
  };
  const newBoard = () => {
    openBoard(NEW_BOARD);
    closeSheet();
  };
  return (
    <section aria-label="Boards" className="shrink-0 px-1.5 py-2">
      <SidebarHeading title="Boards">
        {boards.length > 0 && <SidebarHeadingAdd label="New board" onClick={newBoard} />}
      </SidebarHeading>
      {/* As tall as the empty row, so the first board takes its place without moving the projects. */}
      <div className="relative isolate min-h-8">
        <Glide
          rows="[data-sidebar-row]"
          selected="[data-active]"
          className="bg-foreground/[0.04] rounded-lg"
        />
        {boards.length === 0 && <SidebarAddRow label="New board" onClick={newBoard} />}
        {boards.map((board) => (
          <BoardEntry
            key={board.id}
            board={board}
            isActive={board.id === selected}
            isShown={board.id === shown}
            selectedWorkspaceId={selectedWorkspaceId}
            onOpen={closeSheet}
          />
        ))}
      </div>
    </section>
  );
}
