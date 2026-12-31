/** Workspace actions and desktop/mobile composition. Pane geometry lives in WorkspacePanels. */

import type { AddProjectAction } from "@/features/repository/lib/addProject";
import { locationOf } from "@/features/sidebar/lib/location";
import { localFolder, openableFolder } from "@/features/workspace/lib/reach";
import { useCallback, useMemo } from "react";
import { wakeCloudWorkspace } from "@/features/workspace/api/wakeCloudWorkspace";
import { cloudPresence } from "@/features/workspace/lib/cloudPresence";
import { failedToStart, hasCheckout } from "@/features/workspace/lib/startState";
import type { ThinkingLevel } from "@/shared/agents";
import { HomeView, type Repository } from "@/features/repository";
import { useWorkspacePanelMode } from "@/features/workspace";
import { useFileWatcher } from "@/features/file-browser/hooks/useFileWatcher";
import { useAgentDevice } from "@/features/device/useAgentDevice";
import { useDeviceSupport } from "@/features/device/useDeviceSupport";
import { useWorkspaceLayoutStore, workspaceLayoutActions } from "@/features/workspace/store";
import { sessionComposerActions } from "@/features/session/store/sessionComposerStore";
import { WorkspaceHeader } from "@/features/workspace/ui/WorkspaceHeader";
import {
  getVisibleTools,
  anyContentTabVisible,
  tabsFor,
  type ContentTab,
} from "@/features/workspace-tabs";
import { useTerminalButton } from "@/features/terminal";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { PRActions } from "@/features/workspace/ui/PRActions";
import { SidebarInset, useSidebar } from "@/components/ui";
import { cn } from "@/shared/lib/utils";
import { PanelLeft } from "lucide-react";
import type { Workspace } from "@/shared/types";
import type { PRActionState } from "@/features/workspace/lib/prState";
import { useUpdateWorkspaceStatus } from "@/features/workspace/api";
import { REVIEW_CODE } from "@/features/session/lib/sessionPrompts";
import { track } from "@/platform/analytics";
import { capabilities } from "@/platform/capabilities";
import { ConnectionBanner, useConnectionState } from "@/features/connection";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { ChatArea } from "./ChatArea";
import { MobileLayout } from "./MobileLayout";
import { WorkspaceFileSheet } from "./WorkspaceFileSheet";
import { useAutomationForWorkspace } from "@/features/automations";
import { useExperimentalFeature } from "@/shared/hooks/useExperimentalFeature";
import { uiActions } from "@/shared/stores/uiStore";
import { useWorkspaceActions } from "./hooks/useWorkspaceActions";
import { WorkspaceContentPane } from "./WorkspaceContentPane";
import { WorkspacePanels } from "./WorkspacePanels";
import { WorkspacePanelButton } from "./WorkspacePanelButton";
import { WorkspaceToolShortcuts } from "./WorkspaceToolShortcuts";
import { usePanelShortcuts } from "./hooks/usePanelShortcuts";

interface MainContentProps {
  selectedWorkspace: Workspace | null;
  onArchive?: () => void;
  prState: PRActionState;
  onOpenProject: () => void;
  onCloneRepository: () => void;
  onStartNewProject: () => void;
  /** The cloud's add dialog, for an organization; the window's when none is given. */
  onAddFromGitHub: (organizationId?: string | null) => void;
  /** The ways to add a project by the window's place. */
  addActions: AddProjectAction[];
  /** Repos for the home screen's repo picker */
  repos: Repository[];
  reposLoading: boolean;
  hasWorkspaces: boolean;
  /** Discovery state for the web-direct home: loading and a failed load are
   *  not an empty account. */
  repoGroupsLoading?: boolean;
  repoGroupsError?: string | null;
  /** Handler for sending the first message from the home screen.
   *  Creates workspace + selects it + queues the first message.
   *  Resolves false when the workspace could not be created. */
  onStartWorkspace: (
    repoId: string,
    message: string,
    model: string,
    branch?: string,
    location?: "local" | "cloud",
    thinkingLevel?: ThinkingLevel,
    /** In the cloud, the organization it starts in; the backend's default when absent. */
    organizationId?: string | null,
    subscriptionId?: string
  ) => Promise<boolean>;
}

const toolOpenedEvent = {
  terminal: "terminal_opened",
  browser: "browser_opened",
  device: "device_opened",
  changes: "diff_viewed",
  files: "files_opened",
  config: null,
} as const;

export function MainContent({
  selectedWorkspace,
  onArchive,
  prState,
  onOpenProject,
  onCloneRepository,
  onStartNewProject,
  onAddFromGitHub,
  addActions,
  repos,
  reposLoading,
  hasWorkspaces,
  repoGroupsLoading,
  repoGroupsError,
  onStartWorkspace,
}: MainContentProps) {
  const { open: sidebarOpen, toggleSidebar } = useSidebar();
  const isMobile = useIsMobile();

  const selectedWorkspaceId = selectedWorkspace?.id ?? null;
  // The header chip opens run history for the automation that holds this workspace.
  const workspaceAutomation = useAutomationForWorkspace(selectedWorkspaceId);
  const automationsEnabled = useExperimentalFeature("experimental_automations");
  const remotePreviewEnabled = useExperimentalFeature("remote_preview");
  const { panelMode, setPanelMode } = useWorkspacePanelMode(selectedWorkspaceId);
  const hasUnseenBrowserTab = useWorkspaceLayoutStore((s) => {
    if (!selectedWorkspaceId) return false;
    const tabs = s.layouts[selectedWorkspaceId]?.workspaceTabs;
    return !!tabs?.some((tab) => tab.kind === "browser" && tab.unseen === true);
  });

  const deviceAvailable =
    useDeviceSupport({ enabled: selectedWorkspace?.kind !== "cloud" }).data?.liveView ===
    "available";
  const workspaceKind = selectedWorkspace?.kind;
  const tabVisibility = useMemo(
    () =>
      tabsFor(workspaceKind ? { kind: workspaceKind } : null, {
        deviceAvailable,
        remotePreviewEnabled,
      }),
    [workspaceKind, deviceAvailable, remotePreviewEnabled]
  );

  const visibleTools = useMemo(() => getVisibleTools(tabVisibility), [tabVisibility]);

  // Web-direct has no tools. A failed start has no checkout for them.
  // Keep the pane during startup so the chat stays in place when the checkout is ready.
  const contentPaneAvailable =
    anyContentTabVisible(tabVisibility) && !(selectedWorkspace && failedToStart(selectedWorkspace));
  const view = contentPaneAvailable ? panelMode : "chat";

  const isLocal = !!workspaceKind && workspaceKind !== "cloud";
  // On a phone the tab would cover the chat.
  useAgentDevice(
    isLocal && deviceAvailable && contentPaneAvailable && !isMobile ? selectedWorkspaceId : null
  );

  const connectionState = useConnectionState().state;
  const isDisconnected = connectionState === "disconnected";

  // --- Workspace actions (PR bridge, archive, manifest) ---
  const {
    createPRHandler,
    setCreatePRHandler,
    sendAgentMessageHandler,
    setSendAgentMessageHandler,
    selectedTargetBranch,
    setSelectedTargetBranch,
    handleCreatePR,
    handleSendAgentMessage,
    environmentTasks,
    handleRunTask,
  } = useWorkspaceActions({
    selectedWorkspace,
  });

  const statusMutation = useUpdateWorkspaceStatus();
  // Workflow status lives on the Mac. The hosted header omits the menu without a handler.
  const webDirect = isCloudDirectWebMode();

  const cloudState =
    selectedWorkspace?.kind === "cloud" ? cloudPresence(selectedWorkspace) : undefined;
  const handleCloudWake = useCallback(() => {
    if (selectedWorkspaceId) void wakeCloudWorkspace(selectedWorkspaceId);
  }, [selectedWorkspaceId]);

  // Watch only after checkout. Rule 1 gives a cloud workspace no folder on this computer.
  const isReady = selectedWorkspace?.state === "ready";
  const watchedFolder = isReady && selectedWorkspace ? localFolder(selectedWorkspace) : null;
  const isWatched = useFileWatcher(watchedFolder ? selectedWorkspaceId : null);

  const pressTerminalButton = useTerminalButton(contentPaneAvailable ? selectedWorkspaceId : null);
  const openTool = useCallback(
    (tool: ContentTab, replaceTabId?: string) => {
      if (!selectedWorkspaceId) return;
      if (tool === "terminal") pressTerminalButton(replaceTabId);
      else {
        const singletonBrowser =
          tool === "browser" && workspaceKind !== "cloud" && !capabilities.nativeBrowser;
        workspaceLayoutActions.openToolTab(selectedWorkspaceId, tool, {
          replaceTabId,
          forceNew: !singletonBrowser && !!replaceTabId,
          cloud: workspaceKind === "cloud",
          singleton: singletonBrowser,
        });
      }
      const event = toolOpenedEvent[tool];
      if (event) track(event, { workspace_id: selectedWorkspaceId });
    },
    [selectedWorkspaceId, workspaceKind, pressTerminalButton]
  );

  usePanelShortcuts({
    enabled: selectedWorkspace !== null && !isMobile && contentPaneAvailable,
    mode: panelMode,
    onModeChange: setPanelMode,
  });

  // Write to the composer store so Review also works with the chat pane collapsed.
  const handleInsertReviewPrompt = useCallback(() => {
    if (!selectedWorkspaceId) return;
    const sid = workspaceLayoutActions.getLayout(selectedWorkspaceId).activeChatTabSessionId;
    if (sid) sessionComposerActions.appendDraft(sid, REVIEW_CODE);
  }, [selectedWorkspaceId]);

  const onSendAgentMessage = sendAgentMessageHandler ? handleSendAgentMessage : undefined;

  // A pull request needs a branch, and a branch needs the checkout.
  const prActions = selectedWorkspace && hasCheckout(selectedWorkspace) && (
    <PRActions
      state={prState}
      onCreatePR={createPRHandler ? handleCreatePR : undefined}
      onSendAgentMessage={onSendAgentMessage}
      onArchive={onArchive}
      targetBranch={selectedTargetBranch}
      onTargetBranchChange={setSelectedTargetBranch}
      repoId={selectedWorkspace.repository_id}
      workspaceId={selectedWorkspaceId ?? undefined}
    />
  );

  return (
    <SidebarInset className="min-w-0">
      <ConnectionBanner />
      {selectedWorkspace && <WorkspaceFileSheet workspace={selectedWorkspace} />}

      <div
        data-slot="main-content"
        className={cn(
          "bg-bg-surface flex h-full min-w-0 flex-1 overflow-hidden transition-[border-radius,border-color,opacity]",
          sidebarOpen ? "tempo-slow" : "tempo-slow-exit",
          // The phone's sidebar is a sheet, so its content goes edge to edge.
          isMobile
            ? "border-0"
            : cn(
                "border",
                sidebarOpen
                  ? "border-border-subtle rounded-tl-xl border-r-0"
                  : "rounded-none border-transparent"
              ),
          isDisconnected && "opacity-60"
        )}
      >
        {(!sidebarOpen || isMobile) && !selectedWorkspace && (
          <button
            type="button"
            data-slot="welcome-sidebar-toggle"
            aria-label="Expand sidebar"
            onClick={toggleSidebar}
            className="control-interaction text-muted-foreground/60 hover:text-foreground hover:bg-foreground/5 absolute top-3 left-3 z-10 flex h-7 w-7 items-center justify-center rounded-lg"
          >
            <PanelLeft className="h-4 w-4" />
          </button>
        )}

        {selectedWorkspace ? (
          isMobile ? (
            <MobileLayout
              visibility={tabVisibility}
              key={selectedWorkspace.id}
              workspace={selectedWorkspace}
              sendAgentMessageHandler={sendAgentMessageHandler}
              handleSendAgentMessage={handleSendAgentMessage}
              setCreatePRHandler={setCreatePRHandler}
              setSendAgentMessageHandler={setSendAgentMessageHandler}
              isWatched={isWatched}
              environmentTasks={environmentTasks}
              onRunTask={handleRunTask}
              onStatusChange={
                webDirect
                  ? undefined
                  : (status) => statusMutation.mutate({ workspaceId: selectedWorkspace.id, status })
              }
              cloudPresence={cloudState}
              onCloudWake={isCloudDirectWebMode() ? undefined : handleCloudWake}
              prState={prState}
              onCreatePR={createPRHandler ? handleCreatePR : undefined}
              onArchive={onArchive}
              targetBranch={selectedTargetBranch}
              onTargetBranchChange={setSelectedTargetBranch}
            />
          ) : (
            <div className="min-h-0 min-w-0 flex-1">
              <WorkspacePanels
                workspaceId={selectedWorkspace.id}
                mode={panelMode}
                onModeChange={setPanelMode}
                chat={
                  <>
                    <WorkspaceHeader
                      workspace={selectedWorkspace}
                      workspaceId={selectedWorkspace.id}
                      repositoryId={selectedWorkspace.repository_id}
                      title={selectedWorkspace.title ?? undefined}
                      coordinator={selectedWorkspace.role === "coordinator"}
                      repositoryName={selectedWorkspace.repo_name}
                      branch={selectedWorkspace.git_branch ?? undefined}
                      workspacePath={openableFolder(selectedWorkspace) ?? undefined}
                      kind={selectedWorkspace.kind}
                      automationName={workspaceAutomation?.name}
                      onOpenAutomation={
                        workspaceAutomation && automationsEnabled
                          ? () => uiActions.openAutomations(workspaceAutomation.id)
                          : undefined
                      }
                      cloudPresence={cloudState}
                      onCloudWake={isCloudDirectWebMode() ? undefined : handleCloudWake}
                      setupStatus={selectedWorkspace.setup_status}
                      setupError={selectedWorkspace.error_message}
                      setupErrorDetail={selectedWorkspace.error_detail}
                      onSendAgentMessage={onSendAgentMessage}
                      workspaceStatus={selectedWorkspace.status}
                      onStatusChange={
                        webDirect
                          ? undefined
                          : (status) =>
                              statusMutation.mutate({ workspaceId: selectedWorkspace.id, status })
                      }
                      trailingActions={
                        contentPaneAvailable && (
                          <>
                            {view === "chat" && prActions}
                            <div
                              className={cn(
                                "flex items-center",
                                view === "chat" && "border-border-subtle ml-1 border-l pl-2"
                              )}
                            >
                              <WorkspacePanelButton
                                action={view === "chat" ? "show" : "hide"}
                                hasNotification={view === "chat" && hasUnseenBrowserTab}
                                onClick={() => setPanelMode(view === "chat" ? "split" : "chat")}
                              />
                            </div>
                          </>
                        )
                      }
                      tasks={environmentTasks}
                      onRunTask={handleRunTask}
                    />
                    <div className="@container flex min-h-0 flex-1">
                      <div
                        className={cn(
                          "flex min-h-0 min-w-0 flex-1 justify-center",
                          view === "chat" && "px-4"
                        )}
                      >
                        <div
                          className={cn(
                            "flex min-h-0 min-w-0 flex-1",
                            view === "chat" && "max-w-[720px]"
                          )}
                        >
                          <ChatArea
                            key={selectedWorkspace.id}
                            workspace={selectedWorkspace}
                            onCreatePRHandlerChange={setCreatePRHandler}
                            onSendAgentMessageHandlerChange={setSendAgentMessageHandler}
                          />
                        </div>
                      </div>
                      {contentPaneAvailable && view === "chat" && (
                        <WorkspaceToolShortcuts
                          items={visibleTools}
                          onSelect={openTool}
                          onEnvironment={() =>
                            uiActions.openEnvironmentSettings(
                              selectedWorkspace.repository_id,
                              locationOf(selectedWorkspace)
                            )
                          }
                        />
                      )}
                    </div>
                  </>
                }
                content={
                  contentPaneAvailable ? (
                    <WorkspaceContentPane
                      workspace={selectedWorkspace}
                      view={view}
                      onModeChange={setPanelMode}
                      visibility={tabVisibility}
                      onOpenTool={openTool}
                      isWatched={isWatched}
                      onReview={handleInsertReviewPrompt}
                      onSendAgentMessage={onSendAgentMessage}
                      environmentTasks={environmentTasks}
                      onRunTask={handleRunTask}
                      prActions={prActions}
                    />
                  ) : undefined
                }
              />
            </div>
          )
        ) : (
          <div className="flex min-w-0 flex-1">
            {/* Until the list is read, Home cannot tell a first visit from a slow one. */}
            {!reposLoading && (
              <HomeView
                repos={repos}
                hasWorkspaces={hasWorkspaces}
                repoGroupsLoading={repoGroupsLoading}
                repoGroupsError={repoGroupsError}
                onSendMessage={onStartWorkspace}
                onOpenProject={onOpenProject}
                onCloneRepository={onCloneRepository}
                onStartNewProject={onStartNewProject}
                onAddFromGitHub={onAddFromGitHub}
                addActions={addActions}
              />
            )}
          </div>
        )}
      </div>
    </SidebarInset>
  );
}
