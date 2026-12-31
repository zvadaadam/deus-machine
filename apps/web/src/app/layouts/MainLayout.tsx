import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useDeusCloudSession } from "@/shared/hooks/useDeusCloudSession";
import { api } from "@shared/api";
import { call } from "@/platform/ws";
import type { ThinkingLevel } from "@/shared/agents";
import {
  AddRepositoryDialog,
  CloneRepositoryModal,
  StartNewProjectModal,
} from "@/features/repository";
import { addProjectActions, hiddenAddProjectCommands } from "@/features/repository/lib/addProject";
import type { AddProjectHandlers } from "@/features/repository/ui/AddProjectCards";
import {
  SettingsSidebar,
  SettingsPage,
  useAssistantArrivals,
  useDeviceArrivals,
} from "@/features/settings";
import {
  useKeyboardShortcuts,
  useZoom,
  useIsFullscreen,
  useWindowDragZone,
  useWindowResizing,
} from "@/shared/hooks";
import {
  useWorkspacesByRepo,
  useBulkDiffStats,
  rereadDiffStats,
  usePRStatus,
  useGhStatus,
  useArchiveWorkspace,
} from "@/features/workspace/api";
import { useResizeHandle } from "@/features/workspace";
import { useRepos } from "@/features/repository/api";
import { SidebarProvider, useSidebar } from "@/components/ui";
import { AppSidebar, SidebarSkeleton } from "@/features/sidebar";
import { useWorkspaceStore } from "@/features/workspace/store";
import { openWorkspace, showWorkspace } from "@/features/workspace/lib/openWorkspace";
import { openNewWorkspace } from "@/features/workspace/lib/newWorkspace";
import { derivePRActionState } from "@/features/workspace/lib/prState";
import { hasCheckout } from "@/features/workspace/lib/startState";
import { pendingFirstMessages } from "@/features/workspace/store/workspaceStartStore";
import { chatView, type ChatView } from "@/features/settings/lib/chatView";
import {
  useEditableSettings,
  useSettings,
  useUpdateSettings,
} from "@/features/settings/api/settings.queries";
import { useExperimentalFeature } from "@/shared/hooks/useExperimentalFeature";
import { useFirstMessageDelivery } from "@/features/session/hooks/useFirstMessageDelivery";
import { useSidebarStore } from "@/features/sidebar/store";
import { useWindowPlace } from "@/features/sidebar/hooks/useWindowPlace";
import { offersNewFromBranch } from "@/features/sidebar/lib/location";
import { openableFolder } from "@/features/workspace/lib/reach";
import { cloudPresence } from "@/features/workspace/lib/cloudPresence";
import { wokeUp, type OpenCloudWorkspace } from "@/features/workspace/lib/diffStats";
import { useUIStore } from "@/shared/stores/uiStore";
import { ResizeHandle } from "@/shared/components/ResizeHandle";
import { native } from "@/platform";
import { capabilities } from "@/platform/capabilities";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { getLastOpenInAppId } from "@/shared/hooks/useLastOpenInApp";
import { track } from "@/platform/analytics";
import { CommandPalette } from "@/features/command-palette";
import {
  copyWorkspaceLink,
  currentChatLink,
  useHasWorkspaceChat,
} from "@/features/workspace/lib/workspaceAddress";
import { AutomationsPage, useAutomations } from "@/features/automations";
import { AgentTabs } from "@/features/browser/agent";
import { BoardPage } from "@/features/board/BoardPage";
import { NEW_BOARD, useBoardAddress } from "@/features/board/address";
import { NewBoard } from "@/features/board/NewBoard";
import { useBoards } from "@/features/board/queries";
import { CustomizePage } from "@/features/customize";
import { setupEnvironmentPrompt } from "@/features/session/lib/sessionPrompts";
import { GitHubPickerModal } from "@/features/sidebar/ui/GitHubPickerModal";
import { useConnectionStateInit } from "@/features/connection";
import { MainContent } from "./MainContent";
import { useRepoActions } from "./hooks/useRepoActions";
import { toast } from "sonner";
import { getErrorMessage } from "@shared/lib/errors";
import { useCreateWorkspace } from "@/features/workspace/api";

/**
 * SidebarResizeHandle — drag handle on the sidebar's right edge.
 * Must be rendered inside SidebarProvider to access sidebar open state.
 * Drives --sidebar-width and data-resizing imperatively during drag so
 * MainLayout does not re-render on mousemove, committing once on drag end.
 */
function SidebarResizeHandle({
  onSizeChange,
  onDragStart,
  onDragMove,
  onDragEnd,
}: {
  onSizeChange: (size: number | null) => void;
  onDragStart: () => void;
  onDragMove: (size: number) => void;
  onDragEnd: () => void;
}) {
  const { open } = useSidebar();

  const { handleProps, isDragging } = useResizeHandle({
    onSizeChange,
    onDragStart,
    onDragMove,
    onDragEnd,
    enabled: open,
    direction: "horizontal",
    mode: "primary",
    minPrimarySize: 200,
    minSecondarySize: 400,
  });

  if (!open) return null;

  return <ResizeHandle handleProps={handleProps} isDragging={isDragging} label="Resize sidebar" />;
}

export function MainLayout() {
  // Keep the Deus Cloud auth listener alive for the whole app lifetime.
  // Owned only by transient consumers (a settings section, an onboarding
  // step), the device-key-minted broadcast was lost whenever the user
  // navigated before the background mint finished.
  useDeusCloudSession();
  // Zustand stores - Global state (ID-only; full object derived from React Query below)
  const selectedWorkspaceId = useWorkspaceStore((state) => state.selectedWorkspaceId);
  const selectWorkspace = useWorkspaceStore((state) => state.selectWorkspace);
  const expandRepo = useSidebarStore((s) => s.expandRepo);

  const board = useBoardAddress();
  const settingsOpen = useUIStore((s) => s.settingsOpen);
  const automationsOpen = useUIStore((s) => s.automationsOpen);
  const openAutomations = useUIStore((s) => s.openAutomations);
  const closeAutomations = useUIStore((s) => s.closeAutomations);
  const customizeOpen = useUIStore((s) => s.customizeOpen);
  const openCustomize = useUIStore((s) => s.openCustomize);
  const closeCustomize = useUIStore((s) => s.closeCustomize);

  const settingsLoaded = useSettings().data !== undefined;
  const automationsEnabled = useExperimentalFeature("experimental_automations");
  const customizeEnabled = useExperimentalFeature("experimental_customize");
  const showAutomations = automationsOpen && automationsEnabled;
  const showCustomize = customizeOpen && customizeEnabled;
  // The form stays open under Settings, Automations and Customize, and keeps what was typed.
  const boardForm = board?.boardId === NEW_BOARD;
  const creatingBoard = boardForm && !settingsOpen && !showAutomations && !showCustomize;

  // Close a gated view cleanly if its experimental toggle is turned off while open.
  useEffect(() => {
    if (!settingsLoaded) return;
    if (automationsOpen && !automationsEnabled) closeAutomations();
    if (customizeOpen && !customizeEnabled) closeCustomize();
  }, [
    settingsLoaded,
    automationsOpen,
    automationsEnabled,
    closeAutomations,
    customizeOpen,
    customizeEnabled,
    closeCustomize,
  ]);

  // TanStack Query
  const workspacesQuery = useWorkspacesByRepo();
  // Keep the automations cache warm app-wide: the sidebar zap and the header
  // chip derive provenance from it, not just the Automations view.
  useAutomations();
  // An assistant asking to connect is announced wherever the person is.
  useAssistantArrivals();
  // A same-account browser connecting for the first time shows a quiet desktop notice.
  useDeviceArrivals();

  const repoGroups = useMemo(() => workspacesQuery.data ?? [], [workspacesQuery.data]);

  // Derive the full workspace object from React Query data.
  // The store only holds an ID; this useMemo resolves it to a Workspace
  // on every React Query refresh, eliminating the old sync effect entirely.
  const selectedWorkspace = useMemo(() => {
    if (!selectedWorkspaceId || !repoGroups.length) return null;
    for (const group of repoGroups) {
      const found = group.workspaces.find((w) => w.id === selectedWorkspaceId);
      if (found) return found;
    }
    return null;
  }, [selectedWorkspaceId, repoGroups]);

  const webDirect = isCloudDirectWebMode();
  const boardsQuery = useBoards(!webDirect);
  // Without the boards, their workspaces would show in the projects first and then leave.
  const loading = workspacesQuery.isLoading || boardsQuery.isLoading;

  // Opening a cloud workspace attaches its session channel (Durable Object
  // side — does NOT wake the VM). The snapshot that comes back is how deus
  // learns an old sandbox is paused: the row updates and the chat shows
  // "Sandbox paused — wakes on your next message". Idempotent server-side.
  const selectedCloudWorkspaceId =
    selectedWorkspace?.kind === "cloud" ? selectedWorkspace.id : null;
  // Its channel open (the connect answers once it is), its diff numbers are read
  // again: the sidebar's were read with none open, as zeros.
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!selectedCloudWorkspaceId) return;
    call(api.connectCloudWorkspace, { workspaceId: selectedCloudWorkspaceId })
      .then(() => rereadDiffStats(queryClient, selectedCloudWorkspaceId))
      .catch(() => {
        // Best-effort — an unreachable platform just means no truth refresh.
      });
  }, [selectedCloudWorkspaceId, queryClient]);
  // Its computer waking, they are read again too: read while it slept, as zeros.
  const selectedCloudPresence =
    selectedWorkspace?.kind === "cloud" ? cloudPresence(selectedWorkspace) : null;
  const openCloudRef = useRef<OpenCloudWorkspace | null>(null);
  useEffect(() => {
    const current =
      selectedCloudWorkspaceId && selectedCloudPresence
        ? { workspaceId: selectedCloudWorkspaceId, presence: selectedCloudPresence }
        : null;
    if (wokeUp(openCloudRef.current, current) && current) {
      rereadDiffStats(queryClient, current.workspaceId);
    }
    openCloudRef.current = current;
  }, [selectedCloudWorkspaceId, selectedCloudPresence, queryClient]);

  // Bulk-fetch diff stats for all workspaces: one query for the whole sidebar
  const bulkDiffStatsQuery = useBulkDiffStats(repoGroups);

  // Sidebar resize: null = default 344px, number = user-set width.
  // Active drags update --sidebar-width and data-resizing directly on the wrapper
  // DOM element to avoid per-frame MainLayout re-renders, committing once on drag end.
  const [sidebarWidth, setSidebarWidth] = useState<number | null>(null);
  const sidebarWrapperRef = useRef<HTMLDivElement | null>(null);
  const handleSidebarDragStart = useCallback(() => {
    sidebarWrapperRef.current?.setAttribute("data-resizing", "true");
  }, []);
  const handleSidebarDragMove = useCallback((size: number) => {
    sidebarWrapperRef.current?.style.setProperty("--sidebar-width", `${size}px`);
  }, []);
  const handleSidebarDragEnd = useCallback(() => {
    sidebarWrapperRef.current?.removeAttribute("data-resizing");
  }, []);
  const handleSidebarWidthChange = useCallback((size: number | null) => {
    sidebarWrapperRef.current?.style.setProperty(
      "--sidebar-width",
      size !== null ? `${size}px` : "344px"
    );
    setSidebarWidth(size);
  }, []);

  // GitHub picker modal state
  const [githubPickerRepoId, setGithubPickerRepoId] = useState<string | null>(null);

  // Queries for repos
  const reposQuery = useRepos();

  const repos = reposQuery.data || [];

  // GitHub integration status — gates PR polling and feeds the sidebar profile
  const ghStatusQuery = useGhStatus();
  const ghIdentity = ghStatusQuery.data;
  const sidebarProfile = {
    login: ghIdentity?.login ?? null,
    displayName: ghIdentity?.displayName ?? null,
    avatarUrl: ghIdentity?.avatarUrl ?? null,
  };

  const prWorkspaceId =
    selectedWorkspace && hasCheckout(selectedWorkspace) ? selectedWorkspace.id : null;
  const prStatusQuery = usePRStatus(prWorkspaceId, {
    ghInstalled: ghStatusQuery.data?.isInstalled,
    ghAuthenticated: ghStatusQuery.data?.isAuthenticated,
    workspace: selectedWorkspace,
  });

  // --- Extracted hooks ---

  const repoActions = useRepoActions({ selectWorkspace, boardForm });

  // A workspace starts on Home: from the sidebar's row, or a project's "+"
  // (which hands Home that project).
  const handleNewWorkspace = useCallback((repoId?: string) => openNewWorkspace({ repoId }), []);

  // --- Home screen send flow ---
  // When the user sends a message from the home screen, we:
  // 1. Create a workspace for the selected repo
  // 2. Select it (transitions to two-panel layout)
  // 3. Queue the message to be sent once the workspace has its first chat
  const welcomeCreateMutation = useCreateWorkspace();
  // The message waits in workspaceStartStore, keyed by workspace, and is sent
  // by useFirstMessageDelivery when that workspace is ready — whichever one is
  // on screen. A start that fails keeps it: the workspace's start view shows
  // it, and a retry sends it.
  useFirstMessageDelivery(repoGroups, workspacesQuery.isSuccess);

  const handleStartWorkspace = useCallback(
    async (
      repoId: string,
      message: string,
      model: string,
      branch?: string,
      location?: "local" | "cloud",
      thinkingLevel?: ThinkingLevel,
      organizationId?: string | null
    ) => {
      try {
        const workspace = await welcomeCreateMutation.mutateAsync(
          branch || location
            ? {
                repositoryId: repoId,
                source_branch: branch,
                location,
                // A cloud workspace starts in the organization the composer names.
                ...(location === "cloud" && organizationId
                  ? { organization_id: organizationId }
                  : {}),
              }
            : repoId
        );
        // Store pending message — will be sent when workspace gets a session
        pendingFirstMessages.set(workspace.id, { message, model, thinkingLevel });
        showWorkspace(workspace.id);
        expandRepo(workspace.repository_id);
        return true;
      } catch (error) {
        console.error("Failed to create workspace from home:", error);
        toast.error(getErrorMessage(error));
        return false;
      }
    },
    [welcomeCreateMutation, expandRepo]
  );

  // Settings uses the same creation/send path as the home composer.
  const pendingEnvSetup = useUIStore((s) => s.pendingEnvSetup);
  useEffect(() => {
    if (!pendingEnvSetup) return;
    useUIStore.getState().clearEnvSetupRequest();
    void handleStartWorkspace(
      pendingEnvSetup.repoId,
      setupEnvironmentPrompt(pendingEnvSetup.location),
      pendingEnvSetup.model,
      undefined,
      pendingEnvSetup.location,
      undefined,
      pendingEnvSetup.organizationId
    );
  }, [pendingEnvSetup, handleStartWorkspace]);

  // Onboarding hands a requested repository clone to the shared sidebar clone flow.
  const pendingClone = useUIStore((s) => s.pendingClone);
  const { handleCloneRepository } = repoActions;
  useEffect(() => {
    // Clearing the request first makes a later run of this effect a no-op.
    if (!pendingClone) return;
    useUIStore.getState().clearCloneRequest();
    void handleCloneRepository(pendingClone.url, pendingClone.targetPath ?? "");
  }, [pendingClone, handleCloneRepository]);

  // Derive repo name for GitHub picker modal from repoGroups
  const githubPickerRepoName = useMemo(() => {
    if (!githubPickerRepoId) return "";
    const group = repoGroups.find((g) => g.repo_id === githubPickerRepoId);
    return group?.repo_name ?? "";
  }, [githubPickerRepoId, repoGroups]);

  const archiveWorkspace = useArchiveWorkspace();

  // --- Global hooks ---

  // Connection state machine — subscribes to WS changes + send-attempt-failed events
  useConnectionStateInit();

  // Zoom (Cmd+=/Cmd+-/Cmd+0)
  useZoom();

  // Track fullscreen state — toggles `.fullscreen` class on <html> for CSS
  useIsFullscreen();

  // Adds .electron class to <html> and injects CSS-only drag region rules.
  // Headers with .drag-region class become draggable; buttons auto-excluded.
  useWindowDragZone();

  // Disable CSS transitions during native window resize to prevent content "sticking"
  useWindowResizing();

  // Rule 1: an editor opens the workspace's folder on this computer; with
  // none (a cloud workspace, or no checkout yet) ⌘O and the palette offer nothing.
  const selectedFolder = selectedWorkspace ? openableFolder(selectedWorkspace) : null;
  const canOpenInApp = selectedFolder !== null;
  function openInLastApp() {
    const lastAppId = getLastOpenInAppId();
    const path = selectedFolder;
    if (lastAppId && path) {
      track("open_in_app", { app_id: lastAppId });
      native.apps.openIn(lastAppId, path).catch((err) => {
        console.warn("[MainLayout] Failed to open workspace in external app:", err);
      });
    }
  }

  // Where this window's workspaces run: this computer, or the cloud (by organization).
  // The sidebar lists that place; the rest of the app reads the full list.
  const places = useWindowPlace({
    repoGroups,
    selectedWorkspaceId,
    selectedWorkspace,
    openWorkspace,
    selectWorkspace,
  });
  const { place: windowPlace } = places;
  // Adding a project follows the window's place: a folder on this computer, a
  // GitHub repository (no clone) in the cloud, in the window's organization.
  const folderPicker = { nativeFolderPicker: capabilities.nativeFolderPicker };
  const addActions = addProjectActions(windowPlace.location, folderPicker);
  const { openAddFromGitHub } = repoActions;
  const handleAddFromGitHub = useCallback(
    (organizationId?: string | null) =>
      openAddFromGitHub(organizationId !== undefined ? organizationId : windowPlace.organizationId),
    [openAddFromGitHub, windowPlace.organizationId]
  );
  const addHandlers: AddProjectHandlers = {
    "open-local": repoActions.handleOpenProject,
    clone: repoActions.openCloneModal,
    "start-new": () => repoActions.setShowStartNewModal(true),
    "add-from-github": () => handleAddFromGitHub(),
  };

  // Keyboard shortcuts
  useKeyboardShortcuts({
    onRefresh: async () => {
      workspacesQuery.refetch();
      if (prWorkspaceId) {
        prStatusQuery.refetch();
      }
    },
    onOpenInApp: canOpenInApp ? openInLastApp : undefined,
    onSwitchPlace: places.chooseIndex,
  });

  const { settings } = useEditableSettings();
  const { mutate: updateSettings } = useUpdateSettings();
  function showChatView(view: ChatView) {
    updateSettings(
      { key: "chat_view", value: view },
      { onError: (error) => toast.error(getErrorMessage(error)) }
    );
  }

  const hasChat = useHasWorkspaceChat(selectedWorkspace?.id);
  function copyLink(target: "workspace" | "chat") {
    if (!selectedWorkspace) return;
    const workspaceId = selectedWorkspace.id;
    return copyWorkspaceLink(target === "chat" ? currentChatLink(workspaceId) : { workspaceId });
  }

  const backgroundClone = repoActions.cloning
    ? {
        kind: "cloning" as const,
        repoName: repoActions.cloneRepoName || "repository",
        phase: repoActions.cloneProgress.phase,
        percent: repoActions.cloneProgress.percent,
        detail: repoActions.cloneProgress.detail,
      }
    : !repoActions.showCloneModal && repoActions.cloneError
      ? {
          kind: "error" as const,
          repoName: repoActions.cloneRepoName,
          message: repoActions.cloneError,
          onRetry: repoActions.openCloneModal,
          onDismiss: repoActions.dismissCloneError,
        }
      : null;

  return (
    <SidebarProvider
      ref={sidebarWrapperRef}
      className="h-full"
      style={
        {
          "--sidebar-width": sidebarWidth !== null ? `${sidebarWidth}px` : "344px",
          "--sidebar-width-mobile": "344px",
        } as React.CSSProperties
      }
    >
      {capabilities.nativeBrowser && <AgentTabs />}
      {/* Sidebar — swap between app sidebar and settings sidebar; a new board has the window */}
      {settingsOpen ? (
        <SettingsSidebar />
      ) : creatingBoard ? null : loading ? (
        <SidebarSkeleton />
      ) : (
        <AppSidebar
          places={places}
          boards={windowPlace.location === "local" ? boardsQuery.data : undefined}
          selectedWorkspaceId={board ? null : selectedWorkspace?.id || null}
          diffStatsMap={bulkDiffStatsQuery.data}
          onWorkspaceClick={openWorkspace}
          onNewWorkspace={handleNewWorkspace}
          newWorkspaceActive={!board && !selectedWorkspace && !showAutomations && !showCustomize}
          onNewWorkspaceFromGitHub={setGithubPickerRepoId}
          addActions={addActions}
          addHandlers={addHandlers}
          backgroundClone={backgroundClone}
          // The connected computer handles archive and workflow changes.
          onOpenAutomations={openAutomations}
          automationsActive={showAutomations}
          onOpenCustomize={openCustomize}
          customizeActive={showCustomize}
          profile={sidebarProfile}
        />
      )}

      {/* Sidebar resize handle */}
      {!creatingBoard && (
        <SidebarResizeHandle
          onSizeChange={handleSidebarWidthChange}
          onDragStart={handleSidebarDragStart}
          onDragMove={handleSidebarDragMove}
          onDragEnd={handleSidebarDragEnd}
        />
      )}

      {boardForm && (
        <NewBoard
          hidden={!creatingBoard}
          added={repoActions.boardProject}
          addHandlers={addHandlers}
          clone={backgroundClone}
        />
      )}

      {/* Main Content — swap between app content, settings, automations and Customize */}
      {settingsOpen ? (
        <SettingsPage />
      ) : showAutomations ? (
        <AutomationsPage />
      ) : showCustomize ? (
        <CustomizePage
          initialApp={typeof customizeOpen === "object" ? customizeOpen.app : undefined}
        />
      ) : creatingBoard ? null : board && !boardForm ? (
        <BoardPage key={board.boardId} address={board} profile={sidebarProfile} />
      ) : (
        <MainContent
          selectedWorkspace={selectedWorkspace}
          onArchive={
            selectedWorkspace && !webDirect
              ? () => archiveWorkspace(selectedWorkspace.id)
              : undefined
          }
          prState={derivePRActionState(prStatusQuery, ghIdentity, selectedWorkspace)}
          onOpenProject={repoActions.handleOpenProject}
          onCloneRepository={repoActions.openCloneModal}
          onStartNewProject={() => repoActions.setShowStartNewModal(true)}
          onAddFromGitHub={handleAddFromGitHub}
          addActions={addActions}
          repos={repos}
          reposLoading={reposQuery.isLoading}
          hasWorkspaces={repoGroups.some((group) =>
            group.workspaces.some((workspace) => workspace.state !== "archived")
          )}
          repoGroupsLoading={workspacesQuery.isLoading}
          repoGroupsError={workspacesQuery.isError ? getErrorMessage(workspacesQuery.error) : null}
          onStartWorkspace={handleStartWorkspace}
        />
      )}

      {/* Modals */}

      <CloneRepositoryModal
        show={repoActions.showCloneModal}
        error={repoActions.cloneError}
        githubUrl={repoActions.cloneGithubUrl}
        targetPath={repoActions.cloneTargetPath}
        onGithubUrlChange={repoActions.setCloneGithubUrl}
        onTargetPathChange={repoActions.setCloneTargetPath}
        onClose={repoActions.closeCloneModal}
        onClone={repoActions.handleCloneRepository}
        onClearError={repoActions.clearCloneError}
      />

      <AddRepositoryDialog
        open={!!repoActions.addFromGitHub}
        organizationId={repoActions.addFromGitHub?.organizationId ?? null}
        onClose={repoActions.closeAddFromGitHub}
        onAdded={repoActions.handleCloudRepoAdded}
        projects={repoGroups}
      />

      <StartNewProjectModal
        show={repoActions.showStartNewModal}
        creating={repoActions.startingNew}
        error={repoActions.startNewError}
        statusMessage={repoActions.startNewStatus}
        onClose={repoActions.closeStartNewModal}
        onCreateProject={repoActions.handleStartNewProject}
        onClearError={repoActions.clearStartNewError}
      />

      <GitHubPickerModal
        open={!!githubPickerRepoId}
        onOpenChange={(open) => !open && setGithubPickerRepoId(null)}
        repoId={githubPickerRepoId || ""}
        repoName={githubPickerRepoName}
        onCreateWorkspace={repoActions.handleNewWorkspaceFromGitHub}
      />

      {/* Command Palette (Cmd+K) */}
      <CommandPalette
        hiddenCommands={[
          `chat-view-${chatView(settings)}`,
          ...hiddenAddProjectCommands(windowPlace.location, folderPicker),
          ...(canOpenInApp ? [] : ["open-in-app"]),
          ...(selectedWorkspace ? [] : ["copy-workspace-link"]),
          ...(hasChat ? [] : ["copy-chat-link"]),
          // A board, and a workspace from a pull request or branch, are local: not from the cloud.
          ...(windowPlace.location === "local" ? [] : ["new-board", "new-workspace-from"]),
        ]}
        actionOverrides={{
          "chat-view-bubbles": () => showChatView("bubbles"),
          "chat-view-full": () => showChatView("full"),
          "add-from-github": () => handleAddFromGitHub(),
          "open-project": repoActions.handleOpenProject,
          "clone-repository": repoActions.openCloneModal,
          "start-new-project": () => repoActions.setShowStartNewModal(true),
          // A pull request or branch belongs to a project: the one on screen, else the first.
          "new-workspace-from": () => {
            const repoId = selectedWorkspace?.repository_id ?? repos[0]?.id;
            const project = repoGroups.find((g) => g.repo_id === repoId);
            if (!repoId || !project) toast("Add a project first");
            else if (!offersNewFromBranch(windowPlace.location, project))
              toast(
                project.has_folder === false
                  ? `${project.repo_name} is not on this Mac`
                  : `${project.repo_name} is not a GitHub repository`
              );
            else setGithubPickerRepoId(repoId);
          },
          "open-in-app": openInLastApp,
          "copy-workspace-link": () => void copyLink("workspace"),
          "copy-chat-link": () => void copyLink("chat"),
        }}
      />
    </SidebarProvider>
  );
}
