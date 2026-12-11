import { useRef, useState } from "react";
import { useUnreadStore } from "@/features/session/store/unreadStore";
import { AnimatePresence } from "framer-motion";
import { AnimatedTitle } from "@/components/ui/animated-title";
import { Collapse } from "@/components/ui/collapse";
import { ContextMenu, ContextMenuItem } from "@/components/ui/context-menu";
import { Hash, Pencil } from "lucide-react";
import { useSidebar } from "@/components/ui/sidebar";
import { Glide } from "@/components/ui/glide";
import { SidebarRow, SidebarRowMain } from "@/features/sidebar/ui/SidebarRow";
import { RenameDialog } from "@/shared/components/RenameDialog";
import { useBoardAddress, openBoard } from "./address";
import { channelName } from "@shared/boards";
import { useBoards, useBoardSeenScope } from "./queries";

export function BoardsSection() {
  const { data } = useBoards();
  const scope = useBoardSeenScope();
  const seen = useUnreadStore((s) => s.seenBoards);
  const selected = useBoardAddress()?.boardId;
  const { isMobile, setOpenMobile } = useSidebar();
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const openingDialogRef = useRef(false);
  const [renaming, setRenaming] = useState<{ boardId: string; name: string } | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);

  return (
    <>
      <AnimatePresence initial={false}>
        {!!data?.length && (
          <Collapse key="boards" className="shrink-0">
            <section aria-label="Boards" className="shrink-0 px-1.5 py-2">
              <h2 className="text-text-muted px-3 pb-1 text-xs font-medium">Boards</h2>
              <div className="relative isolate">
                <Glide
                  rows="[data-sidebar-row]"
                  selected="[data-active]"
                  className="bg-foreground/[0.04] rounded-lg"
                />
                {data.map((board) => {
                  const isActive = board.id === selected;
                  const canRename = !board.read_only;
                  const row = (
                    <SidebarRow isActive={isActive} variant="action" asChild>
                      <button
                        ref={(node) => {
                          if (node) rowRefs.current.set(board.id, node);
                          else rowRefs.current.delete(board.id);
                        }}
                        type="button"
                        data-board-id={board.id}
                        aria-current={isActive ? "page" : undefined}
                        onClick={() => {
                          openBoard(board.id);
                          if (isMobile) setOpenMobile(false);
                        }}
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
                  if (!canRename && isActive) return <div key={board.id}>{row}</div>;
                  return (
                    <ContextMenu
                      key={board.id}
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
                        <ContextMenuItem
                          onSelect={() => {
                            openBoard(board.id);
                            if (isMobile) setOpenMobile(false);
                          }}
                        >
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
