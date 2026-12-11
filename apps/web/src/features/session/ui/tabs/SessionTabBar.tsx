import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { Plus } from "lucide-react";
import { DndContext, closestCenter, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, horizontalListSortingStrategy } from "@dnd-kit/sortable";
import { Tooltip, TooltipContent, TooltipKbd, TooltipTrigger } from "@/components/ui/tooltip";
import { RenameDialog } from "@/shared/components/RenameDialog";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { useReorderSensors } from "@/shared/hooks/useReorderSensors";
import { BotsMenu } from "./BotsMenu";
import { ClosedSessionsPopover } from "./ClosedSessionsPopover";
import { SessionTab } from "./SessionTab";
import { SortableSessionTab } from "./SortableSessionTab";
import type { ChatTab, ClosedSessionTab } from "./types";
import { chatTabLabel, getChatTabSessionId, tabBarButton } from "./types";

const EMPTY_CLOSED_TABS: ClosedSessionTab[] = [];
const EMPTY_WORKING_SET = new Set<string>();

interface SessionTabBarProps {
  workspaceId: string;
  tabs: ChatTab[];
  activeTabId: string;
  workingSessionIds?: Set<string>;
  unreadSessionIds?: Set<string>;
  focusActiveTabKey?: number;
  onTabChange: (tabId: string) => void;
  onTabClose?: (tabId: string) => void;
  onTabAdd?: () => void;
  /** A local workspace: beside "+", its bots, whose chats the person can open. */
  local?: boolean;
  onTabReorder?: (activeId: string, overId: string) => void;
  closedTabs?: ClosedSessionTab[];
  onTabRestore?: (closedTab: ClosedSessionTab) => void;
}

function getWrappedIndex(currentIndex: number, nextIndex: number, count: number): number {
  if (count === 0) return currentIndex;
  if (nextIndex < 0) return count - 1;
  if (nextIndex >= count) return 0;
  return nextIndex;
}

export function SessionTabBar({
  workspaceId,
  tabs,
  activeTabId,
  workingSessionIds = EMPTY_WORKING_SET,
  unreadSessionIds = EMPTY_WORKING_SET,
  focusActiveTabKey = 0,
  onTabChange,
  onTabClose,
  onTabAdd,
  local = false,
  onTabReorder,
  closedTabs = EMPTY_CLOSED_TABS,
  onTabRestore,
}: SessionTabBarProps) {
  const canCloseTabs = tabs.length > 1;
  const canRenameTabs = !isCloudDirectWebMode();
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const prevFocusKeyRef = useRef(focusActiveTabKey);
  const [renaming, setRenaming] = useState<{
    tabId: string;
    sessionId: string;
    initialValue: string;
    currentTitle: string | null;
  } | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);

  const sensors = useReorderSensors({ keyboard: false });

  const tabIds = useMemo(() => tabs.map((tab) => tab.id), [tabs]);

  const setTabRef = useCallback((tabId: string, node: HTMLButtonElement | null) => {
    if (node) {
      tabRefs.current.set(tabId, node);
      return;
    }
    tabRefs.current.delete(tabId);
  }, []);

  useEffect(() => {
    if (focusActiveTabKey === prevFocusKeyRef.current) return;
    prevFocusKeyRef.current = focusActiveTabKey;
    tabRefs.current.get(activeTabId)?.focus();
  }, [activeTabId, focusActiveTabKey]);

  const focusAndSelectTabAtIndex = useCallback(
    (index: number) => {
      const nextTab = tabs[index];
      if (!nextTab) return;
      onTabChange(nextTab.id);
      tabRefs.current.get(nextTab.id)?.focus();
    },
    [tabs, onTabChange]
  );

  const handleTabKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, tabId: string) => {
      const currentIndex = tabIds.indexOf(tabId);
      if (currentIndex === -1) return;

      if (event.key === "ArrowLeft") {
        event.preventDefault();
        focusAndSelectTabAtIndex(getWrappedIndex(currentIndex, currentIndex - 1, tabs.length));
        return;
      }

      if (event.key === "ArrowRight") {
        event.preventDefault();
        focusAndSelectTabAtIndex(getWrappedIndex(currentIndex, currentIndex + 1, tabs.length));
        return;
      }

      if (event.key === "Home") {
        event.preventDefault();
        focusAndSelectTabAtIndex(0);
        return;
      }

      if (event.key === "End") {
        event.preventDefault();
        focusAndSelectTabAtIndex(tabs.length - 1);
        return;
      }

      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        onTabChange(tabId);
      }
    },
    [focusAndSelectTabAtIndex, onTabChange, tabIds, tabs.length]
  );

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id || !onTabReorder) return;

    onTabReorder(String(active.id), String(over.id));
  }

  return (
    <div className="drag-region chat-tabs-header relative z-20 flex h-10 shrink-0 items-center px-2.5">
      <div
        role="tablist"
        aria-label="Session tabs"
        className="scrollbar-hidden relative z-[1] flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto"
      >
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={tabIds} strategy={horizontalListSortingStrategy}>
            {tabs.map((tab) => {
              const isActive = tab.id === activeTabId;
              const sessionId = getChatTabSessionId(tab);
              const isWorking = !!sessionId && workingSessionIds.has(sessionId);
              const isUnread =
                !isActive && !isWorking && !!sessionId && unreadSessionIds.has(sessionId);

              return (
                <SortableSessionTab key={tab.id} id={tab.id}>
                  <SessionTab
                    workspaceId={workspaceId}
                    tab={tab}
                    isActive={isActive}
                    isWorking={isWorking}
                    isUnread={isUnread}
                    canClose={canCloseTabs}
                    onSelect={() => onTabChange(tab.id)}
                    onRename={
                      canRenameTabs && sessionId
                        ? () => {
                            setRenaming({
                              tabId: tab.id,
                              sessionId,
                              initialValue: chatTabLabel(tab),
                              currentTitle: tab.title ?? null,
                            });
                            setRenameOpen(true);
                          }
                        : undefined
                    }
                    onClose={onTabClose ? () => onTabClose(tab.id) : undefined}
                    onKeyDown={(event) => handleTabKeyDown(event, tab.id)}
                    tabRef={(node) => setTabRef(tab.id, node)}
                  />
                </SortableSessionTab>
              );
            })}
          </SortableContext>
        </DndContext>

        {onTabAdd && (
          <Tooltip delayDuration={300}>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label="New chat tab"
                onClick={() => onTabAdd()}
                className={tabBarButton}
              >
                <Plus className="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={8}>
              <div className="flex items-center gap-3">
                <span className="text-xs">New chat</span>
                <TooltipKbd>⌘T</TooltipKbd>
              </div>
            </TooltipContent>
          </Tooltip>
        )}
        {onTabAdd && local && <BotsMenu workspaceId={workspaceId} />}
      </div>

      {onTabRestore && (
        <ClosedSessionsPopover closedTabs={closedTabs} onTabRestore={onTabRestore} />
      )}

      <RenameDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        target={renaming ? { kind: "chat", id: renaming.sessionId } : null}
        initialValue={renaming?.initialValue ?? ""}
        currentTitle={renaming?.currentTitle}
        getReturnFocusElement={() => (renaming ? tabRefs.current.get(renaming.tabId) : null)}
      />
    </div>
  );
}
