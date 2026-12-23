import { useRef, useState, type ReactNode } from "react";
import { useUnreadStore } from "@/features/session/store/unreadStore";
import { AnimatePresence } from "framer-motion";
import { AnimatedTitle } from "@/components/ui/animated-title";
import { Collapse } from "@/components/ui/collapse";
import { ContextMenu, ContextMenuItem } from "@/components/ui/context-menu";
import { ChevronDown, Hash, Pencil, Plus } from "lucide-react";
import { useSidebar } from "@/components/ui/sidebar";
import { Glide } from "@/components/ui/glide";
import { SidebarRow, SidebarRowMain } from "@/features/sidebar/ui/SidebarRow";
import { RenameDialog } from "@/shared/components/RenameDialog";
import { useExperimentalFeature } from "@/shared/hooks/useExperimentalFeature";
import { cn } from "@/shared/lib/utils";
import { NEW_BOARD, useBoardAddress, openBoard } from "./address";
import { BoardSidebarWorkspaces } from "./BoardSidebarWorkspaces";
import { channelName, type Board, type BoardListItem } from "@shared/boards";
import { boardOnScreen, useFold } from "./sidebar";
import { useBoardSeenScope } from "./queries";

/** A board's row, open on its workspaces while the board or one of them is on screen. */
function BoardEntry({
  board,
  boards,
  current,
  folded,
  onFold,
  selectedWorkspaceId,
  onOpen,
  children,
}: {
  board: Board;
  boards: readonly BoardListItem[];
  current: boolean;
  folded: boolean;
  onFold: () => void;
  selectedWorkspaceId: string | null;
  onOpen: () => void;
  children: ReactNode;
}) {
  return (
    <div>
      <div className="relative">
        {children}
        {current && (
          <button
            type="button"
            aria-label={`${folded ? "Show" : "Hide"} workspaces in ${channelName(board.name)}`}
            aria-expanded={!folded}
            onClick={onFold}
            className="control-interaction text-text-muted hover:bg-control-hover hover:text-foreground absolute inset-y-0 right-1.5 my-auto grid size-6 place-items-center rounded-md pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5"
          >
            <ChevronDown size={13} className={cn("transition-transform", folded && "-rotate-90")} />
          </button>
        )}
      </div>
      <AnimatePresence initial={false}>
        {current && !folded && (
          <BoardSidebarWorkspaces
            key="workspaces"
            boardId={board.id}
            boards={boards}
            selectedWorkspaceId={selectedWorkspaceId}
            onOpen={onOpen}
          />
        )}
      </AnimatePresence>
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
  const scope = useBoardSeenScope();
  const seen = useUnreadStore((s) => s.seenBoards);
  const selected = useBoardAddress()?.boardId;
  const shown = boardOnScreen(boards, selected, selectedWorkspaceId);
  const [folded, toggleFold] = useFold(selected, selectedWorkspaceId);
  const canCreate = useExperimentalFeature("coordinator_workspaces");
  const { isMobile, setOpenMobile } = useSidebar();
  const closeSheet = () => {
    if (isMobile) setOpenMobile(false);
  };
  const open = (boardId: string) => {
    openBoard(boardId);
    closeSheet();
  };
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const openingDialogRef = useRef(false);
  const [renaming, setRenaming] = useState<{ boardId: string; name: string } | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);

  return (
    <>
      <AnimatePresence initial={false}>
        {(boards.length > 0 || canCreate) && (
          <Collapse key="boards" className="shrink-0">
            <section aria-label="Boards" className="shrink-0 px-1.5 py-2">
              <div className="flex min-h-7 items-center justify-between pr-1.5 pl-3">
                <h2 className="text-text-muted text-xs font-medium">Boards</h2>
                {canCreate && (
                  <button
                    type="button"
                    aria-label="New board"
                    title="New board"
                    onClick={() => open(NEW_BOARD)}
                    className="control-interaction text-text-muted hover:bg-control-hover hover:text-foreground relative grid size-6 place-items-center rounded-md pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5"
                  >
                    <Plus size={14} />
                  </button>
                )}
              </div>
              <div className="relative isolate">
                <Glide
                  rows="[data-sidebar-row]"
                  selected="[data-active]"
                  className="bg-foreground/[0.04] rounded-lg"
                />
                {boards.map((board) => {
                  const isActive = board.id === selected;
                  const canRename = !board.read_only;
                  const row = (
                    <SidebarRow
                      isActive={isActive}
                      variant="action"
                      className="pointer-coarse:min-h-10"
                      asChild
                    >
                      <button
                        ref={(node) => {
                          if (node) rowRefs.current.set(board.id, node);
                          else rowRefs.current.delete(board.id);
                        }}
                        type="button"
                        data-board-id={board.id}
                        aria-current={isActive ? "page" : undefined}
                        onClick={() => open(board.id)}
                        className="pr-9"
                      >
                        <SidebarRowMain>
                          <Hash size={14} className="text-text-muted shrink-0" />
                          <span className="truncate text-sm">
                            <AnimatedTitle text={channelName(board.name)} entityId={board.id} />
                          </span>
                        </SidebarRowMain>
                        <span className="flex shrink-0 items-center gap-1.5 empty:hidden">
                          {board.waiting > 0 && (
                            <span
                              role="img"
                              aria-label={`${board.waiting} ${board.waiting === 1 ? "question" : "questions"} waiting`}
                              className="bg-warning/15 text-warning grid h-4.5 min-w-4.5 place-items-center rounded-full px-1 text-center text-xs font-medium tabular-nums"
                            >
                              {board.waiting}
                            </span>
                          )}
                          {board.last_seq > (seen[scope + board.id] ?? 0) && (
                            <span
                              className="bg-accent-gold size-1.5 shrink-0 rounded-full"
                              aria-label="Unread posts"
                            />
                          )}
                        </span>
                      </button>
                    </SidebarRow>
                  );
                  const menu =
                    !canRename && isActive ? (
                      row
                    ) : (
                      <ContextMenu
                        trigger={row}
                        onOpenChange={(open) => {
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
                          <ContextMenuItem onSelect={() => open(board.id)}>
                            <Hash />
                            Open board
                          </ContextMenuItem>
                        )}
                        {canRename && (
                          <ContextMenuItem
                            onSelect={() => {
                              openingDialogRef.current = true;
                              setRenaming({ boardId: board.id, name: board.name });
                              setRenameOpen(true);
                            }}
                          >
                            <Pencil />
                            Rename
                          </ContextMenuItem>
                        )}
                      </ContextMenu>
                    );
                  return (
                    <BoardEntry
                      key={board.id}
                      board={board}
                      boards={boards}
                      current={board.id === shown}
                      folded={folded}
                      onFold={toggleFold}
                      selectedWorkspaceId={selectedWorkspaceId}
                      onOpen={closeSheet}
                    >
                      {menu}
                    </BoardEntry>
                  );
                })}
              </div>
            </section>
          </Collapse>
        )}
      </AnimatePresence>
      <RenameDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        target={renaming ? { kind: "board", id: renaming.boardId } : null}
        initialValue={renaming?.name ?? ""}
        currentTitle={renaming?.name}
        getReturnFocusElement={() => (renaming ? rowRefs.current.get(renaming.boardId) : null)}
      />
    </>
  );
}
