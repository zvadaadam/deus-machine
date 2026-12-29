/**
 * WorkspaceContentPane — owns the right-pane tab strip, keyboard shortcuts,
 * and active content view so tab/title churn never re-renders MainContent or ChatArea.
 */

import { useCallback, useMemo, useRef, type ReactNode } from "react";
import { ArrowUpRight, Globe } from "lucide-react";
import { useFileChanges, useWorkspaceTabsState } from "@/features/workspace";
import { cloudGateStage } from "@/features/workspace/lib/cloudPresence";
import { localFolder } from "@/features/workspace/lib/reach";
import {
  useWorkspaceLayoutStore,
  workspaceLayoutActions,
  type WorkspacePanelMode,
} from "@/features/workspace/store/workspaceLayoutStore";
import {
  DEFAULT_NEW_TAB,
  WorkspaceTabBar,
  workspaceTabDomId,
  workspaceTabPanelDomId,
  useWorkspaceTabShortcuts,
  isWorkspaceTabVisible,
  type ContentTab,
  type ContentTabVisibility,
} from "@/features/workspace-tabs";
import { isAgentTab } from "@/features/workspace-tabs/types";
import { useActiveAgentBrowserPage } from "@/features/session/api/session.queries";
import { openAddressFromChat } from "@/features/session/lib/openFromChat";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/shared/lib/utils";
import { track } from "@/platform/analytics";
import type { Workspace } from "@/shared/types";
import type { ProjectTask } from "@shared/types/project-environment";
import { ContentView } from "./ContentView";
import { WorkspacePanelButton } from "./WorkspacePanelButton";

/** Leaf chip subscribed only to the active session's browser page via `select`. */
function AgentBrowserChip({ sessionId, workspace }: { sessionId: string; workspace: Workspace }) {
  const agentPage = useActiveAgentBrowserPage(sessionId);
  if (!agentPage) return null;

  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-slot="agent-browser-chip"
          onClick={() =>
            void openAddressFromChat(
              workspace.id,
              agentPage.url,
              { cloud: workspace.kind === "cloud", folder: localFolder(workspace) },
              { agentOf: sessionId }
            )
          }
          className="control-interaction border-border-subtle bg-bg-elevated/80 text-text-secondary hover:text-text-primary hover:bg-control-hover flex h-7 max-w-[200px] items-center gap-1.5 rounded-lg border px-2 text-xs"
        >
          <Globe className="text-primary h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate font-mono">Agent · {agentPage.label}</span>
          <ArrowUpRight className="h-3 w-3 shrink-0 opacity-60" aria-hidden="true" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <p className="text-xs">Open agent&apos;s page ({agentPage.url})</p>
      </TooltipContent>
    </Tooltip>
  );
}

interface WorkspaceContentPaneProps {
  workspace: Workspace;
  view: WorkspacePanelMode;
  onModeChange: (mode: WorkspacePanelMode) => void;
  visibility: ContentTabVisibility;
  isWatched: boolean;
  onReview: () => void;
  onSendAgentMessage?: (text: string) => void;
  onOpenTool: (tool: ContentTab, replaceTabId: string) => void;
  environmentTasks?: ProjectTask[];
  onRunTask?: (taskName: string) => void;
  prActions: ReactNode;
}

export function WorkspaceContentPane({
  workspace,
  view,
  onModeChange,
  visibility,
  isWatched,
  onReview,
  onSendAgentMessage,
  onOpenTool,
  environmentTasks,
  onRunTask,
  prActions,
}: WorkspaceContentPaneProps) {
  const workspaceId = workspace.id;
  const isCloud = workspace.kind === "cloud";
  const panelVisible = view !== "chat";

  const { workspaceTabs, activeTabId, selectTab, addNewTab, closeTab, reorderTabs } =
    useWorkspaceTabsState(workspaceId);
  const closeWithFocusRef = useRef<((tabId: string) => void) | null>(null);

  // Filter open tabs by current visibility gates
  const visibleWorkspaceTabs = useMemo(() => {
    const filtered = workspaceTabs.filter((tab) => isWorkspaceTabVisible(tab, visibility));
    return filtered.length > 0 ? filtered : [DEFAULT_NEW_TAB];
  }, [workspaceTabs, visibility]);

  const effectiveActiveTab = useMemo(
    () => visibleWorkspaceTabs.find((t) => t.id === activeTabId) ?? visibleWorkspaceTabs[0],
    [visibleWorkspaceTabs, activeTabId]
  );

  // Cloud Browser and remote local preview are singleton tabs; unmount their guest whenever closed.
  const hasCloudBrowserTab = isCloud && visibleWorkspaceTabs.some((t) => t.kind === "browser");
  const localBrowserTabId = !isCloud
    ? (visibleWorkspaceTabs.find((t) => t.kind === "browser")?.id ?? null)
    : null;

  // Only poll file changes for the Changes tab badge when a Changes tab is actually visible.
  const hasChangesTab = visibleWorkspaceTabs.some((t) => t.kind === "changes");
  const isReady = workspace.state === "ready";
  const cloudGate = cloudGateStage(workspace);
  const { data: fileChangesData } = useFileChanges(
    panelVisible && isReady && !cloudGate && hasChangesTab ? workspace : null,
    isWatched
  );
  const fileChangesCount = fileChangesData?.files?.length ?? 0;

  const activeChatSessionId = useWorkspaceLayoutStore(
    (s) => s.layouts[workspaceId]?.activeChatTabSessionId ?? workspace.current_session_id ?? null
  );

  const handleNewTabOpenFile = useCallback(
    (path: string, replaceTabId: string) => {
      workspaceLayoutActions.openFileTab(workspaceId, path, {
        replaceTabId,
        reveal: true,
      });
      track("files_opened", { workspace_id: workspaceId });
    },
    [workspaceId]
  );

  const handleShortcutSelectTab = useCallback(
    (tabId: string) => {
      selectTab(tabId);
      if (view === "chat") onModeChange("split");
    },
    [selectTab, view, onModeChange]
  );

  // Pick the visible successor once so both active selection and keyboard focus restoration
  // land on the exact same tab even when hidden/gated tabs sit between visible tabs.
  const handleCloseTab = useCallback(
    (tabId: string) => {
      const visibleIdx = visibleWorkspaceTabs.findIndex((t) => t.id === tabId);
      const nextVisibleId =
        visibleIdx !== -1
          ? (visibleWorkspaceTabs[visibleIdx + 1]?.id ?? visibleWorkspaceTabs[visibleIdx - 1]?.id)
          : undefined;
      closeTab(tabId, nextVisibleId);
    },
    [visibleWorkspaceTabs, closeTab]
  );

  const handleShortcutCloseTab = useCallback(
    (tabId: string) => {
      (closeWithFocusRef.current ?? handleCloseTab)(tabId);
    },
    [handleCloseTab]
  );

  useWorkspaceTabShortcuts({
    tabs: visibleWorkspaceTabs,
    activeTabId: effectiveActiveTab.id,
    onSelectTab: handleShortcutSelectTab,
    onCloseTab: handleShortcutCloseTab,
  });

  // The agent's page is already in the strip.
  const chatHasTab = visibleWorkspaceTabs.some(
    (tab) => isAgentTab(tab) && tab.ownerSessionId === activeChatSessionId
  );

  return (
    <div className={cn("flex h-full min-w-0 flex-col pr-2 pb-2", view === "content" && "pl-2")}>
      <div
        data-slot="workspace-tool-header"
        className="drag-region flex h-11 shrink-0 items-center gap-2 px-1"
      >
        {view === "content" && (
          <WorkspacePanelButton action="hide" onClick={() => onModeChange("chat")} />
        )}
        <WorkspaceTabBar
          tabs={visibleWorkspaceTabs}
          activeTabId={effectiveActiveTab.id}
          workspaceId={workspaceId}
          fileChangesCount={fileChangesCount}
          onTabSelect={selectTab}
          onTabClose={handleCloseTab}
          onTabAdd={addNewTab}
          onTabReorder={reorderTabs}
          closeWithFocusRef={closeWithFocusRef}
        />
        <div className="no-drag flex shrink-0 items-center gap-1.5">
          {activeChatSessionId && !chatHasTab && (
            <AgentBrowserChip sessionId={activeChatSessionId} workspace={workspace} />
          )}
          {prActions}
          <WorkspacePanelButton
            action={view === "content" ? "restore" : "expand"}
            onClick={() => onModeChange(view === "content" ? "split" : "content")}
          />
        </div>
      </div>
      <div
        id={workspaceTabPanelDomId(effectiveActiveTab.id)}
        role="tabpanel"
        aria-labelledby={workspaceTabDomId(effectiveActiveTab.id)}
        className="border-border-subtle bg-bg-elevated flex min-h-0 flex-1 overflow-hidden rounded-lg border"
      >
        <ContentView
          workspace={workspace}
          activeTab={effectiveActiveTab}
          hasCloudBrowserTab={hasCloudBrowserTab}
          localBrowserTabId={localBrowserTabId}
          panelVisible={panelVisible}
          isWatched={isWatched}
          onReview={onReview}
          onSendAgentMessage={onSendAgentMessage}
          visibility={visibility}
          environmentTasks={environmentTasks}
          onRunTask={onRunTask}
          onOpenTool={onOpenTool}
          onOpenFile={handleNewTabOpenFile}
        />
      </div>
    </div>
  );
}
