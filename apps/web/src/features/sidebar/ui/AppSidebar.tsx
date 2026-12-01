import * as React from "react";
import { DndContext, closestCenter, type DragEndEvent } from "@dnd-kit/core";
import { arrayMove, SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import {
  AlertCircle,
  Blocks,
  ClockFading,
  Cloud,
  FolderOpen,
  Loader2,
  SquarePen,
  X,
  type LucideIcon,
} from "lucide-react";
import { match } from "ts-pattern";
import { cn } from "@/shared/lib/utils";
import { useReorderSensors } from "@/shared/hooks/useReorderSensors";
import { useExperimentalFeature } from "@/shared/hooks/useExperimentalFeature";
import { Glide } from "@/components/ui/glide";
import { Sidebar, SidebarContent, SidebarMenu, useSidebar } from "@/components/ui/sidebar";
import { RenameDialog } from "@/shared/components/RenameDialog";
import { useUIStore } from "@/shared/stores/uiStore";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import type { Workspace } from "@/shared/types";
import { getWorkspaceDisplayName } from "@shared/lib/workspace-name";
import { useSidebarStore } from "../store/sidebarStore";
import type { AppSidebarProps, SidebarCloneStatus } from "../model/types";
import { DraggableRepository } from "./DraggableRepository";
import { SidebarHeader } from "./SidebarHeader";
import { BoardsSection } from "@/features/board/BoardsSection";
import { BotsSection } from "@/features/bots/BotsSection";
import { SidebarFooter } from "./SidebarFooter";
import { SidebarRow, SidebarRowMain } from "./SidebarRow";

const sidebarGlide = (
  <Glide
    rows="[data-sidebar-row]"
    selected="[data-active]"
    className="bg-foreground/[0.04] rounded-lg"
  />
);

export function AppSidebar({
  selectedWorkspaceId,
  onWorkspaceClick,
  onNewWorkspace,
  newWorkspaceActive,
  onNewWorkspaceFromGitHub,
  onAddRepository,
  onCloneRepository,
  onStartNewProject,
  onAddFromGitHub,
  addActions,
  backgroundClone,
  onArchive,
  onStatusChange,
  onOpenAutomations,
  automationsActive,
  onOpenCustomize,
  customizeActive,
  diffStatsMap,
  profile,
  places,
}: AppSidebarProps) {
  const { state, hoverOpen, toggleSidebar, isMobile, setOpenMobile } = useSidebar();
  const [dragging, setDragging] = React.useState(false);
  const [renaming, setRenaming] = React.useState<{
    workspaceId: string;
    initialValue: string;
    currentTitle: string | null;
    triggerEl: HTMLElement | null;
  } | null>(null);
  const [renameOpen, setRenameOpen] = React.useState(false);
  const openSettings = useUIStore((s) => s.openSettings);
  const collapsedRepos = useSidebarStore((s) => s.collapsedRepos);
  const toggleRepoCollapse = useSidebarStore((s) => s.toggleRepoCollapse);
  const repositoryOrder = useSidebarStore((s) => s.repositoryOrder);
  const setRepositoryOrder = useSidebarStore((s) => s.setRepositoryOrder);
  const reorderRepositories = useSidebarStore((s) => s.reorderRepositories);

  const isExpanded = state === "expanded" || hoverOpen;
  // Web-direct lists cloud sessions the browser can't create or automate (no
  // Mac backend): the Automations row hides and the empty state points at the
  // desktop app instead of a project picker that isn't there.
  const webDirect = isCloudDirectWebMode();
  const showAutomations = useExperimentalFeature("experimental_automations");
  const showCustomize = useExperimentalFeature("experimental_customize");
  const { repositories, place, organizations } = places;

  // On mobile, close the sidebar sheet after selecting a workspace
  const handleWorkspaceClick = React.useCallback(
    (workspace: Parameters<typeof onWorkspaceClick>[0]) => {
      onWorkspaceClick(workspace);
      if (isMobile) setOpenMobile(false);
    },
    [onWorkspaceClick, isMobile, setOpenMobile]
  );
  const archiveFromSidebar =
    isMobile && onArchive
      ? (id: string) => {
          setOpenMobile(false);
          onArchive(id);
        }
      : onArchive;

  const handleRenameWorkspace = React.useCallback(
    (workspace: Workspace, triggerEl?: HTMLElement | null) => {
      setRenaming({
        workspaceId: workspace.id,
        initialValue: getWorkspaceDisplayName(workspace),
        currentTitle: workspace.title,
        triggerEl: triggerEl ?? null,
      });
      setRenameOpen(true);
    },
    []
  );

  // User's drag-drop order is the final word.
  // Status is shown visually (badges, colors) — not by re-sorting after drag.
  const orderedRepositories = React.useMemo(
    () => reorderRepositories(repositories),
    [repositories, repositoryOrder, reorderRepositories]
  );

  const sensors = useReorderSensors({ startKeys: ["Space"] });

  /**
   * Handle drag end - reorder repositories
   */
  function handleDragEnd(event: DragEndEvent) {
    setDragging(false);
    const { active, over } = event;

    if (!over || active.id === over.id) {
      return;
    }

    const oldIndex = orderedRepositories.findIndex((r) => r.repo_id === active.id);
    const newIndex = orderedRepositories.findIndex((r) => r.repo_id === over.id);

    if (oldIndex === -1 || newIndex === -1) {
      return;
    }

    // Reorder array
    const reordered = arrayMove(orderedRepositories, oldIndex, newIndex);

    // Save new order to store
    const newOrder = reordered.map((r) => r.repo_id);
    setRepositoryOrder(newOrder);
  }

  return (
    <Sidebar className="p-0">
      <SidebarHeader
        profile={profile}
        places={places}
        onOpenSettings={openSettings}
        onToggleSidebar={toggleSidebar}
        isExpanded={isExpanded}
      />

      <div className="relative isolate flex flex-col gap-px px-1.5 pb-1">
        {sidebarGlide}
        <AppNavRow
          icon={webDirect ? Cloud : SquarePen}
          label={webDirect ? "Cloud sessions" : "New workspace"}
          active={newWorkspaceActive}
          onClick={() => {
            onNewWorkspace();
            // Same mobile behavior as workspace selection: the off-canvas
            // sheet must not stay open over the page it just navigated to.
            if (isMobile) setOpenMobile(false);
          }}
        />
        {!webDirect && showAutomations && (
          <AppNavRow
            icon={ClockFading}
            label="Automations"
            active={automationsActive}
            onClick={() => {
              onOpenAutomations?.();
              if (isMobile) setOpenMobile(false);
            }}
          />
        )}
        {!webDirect && showCustomize && (
          <AppNavRow
            icon={Blocks}
            label="Customize"
            active={customizeActive}
            onClick={() => {
              onOpenCustomize?.();
              if (isMobile) setOpenMobile(false);
            }}
          />
        )}
      </div>

      {/* Repositories List or Empty State */}
      <SidebarContent className="scrollbar-hidden">
        {!webDirect && place.location === "local" && <BotsSection />}
        {!webDirect && place.location === "local" && <BoardsSection />}
        {repositories.length === 0 ? (
          <div className="flex flex-1 items-center justify-center">
            <div className="flex flex-col items-center gap-3 px-6 text-center">
              {webDirect ? (
                <Cloud className="text-text-muted/30 h-10 w-10" />
              ) : (
                <FolderOpen className="text-text-muted/30 h-10 w-10" />
              )}
              <div className="space-y-1">
                <p className="text-text-secondary text-sm font-medium">
                  {webDirect ? "No cloud sessions yet" : "No projects yet"}
                </p>
                <p className="text-text-muted text-xs">
                  {webDirect
                    ? "Start one from the Deus desktop app"
                    : "Add your first project to get started"}
                </p>
              </div>
            </div>
          </div>
        ) : (
          <DndContext
            sensors={sensors}
            accessibility={{
              screenReaderInstructions: {
                draggable:
                  "Press Enter to expand or collapse this project. Press Space to pick up the project, use Up or Down to move it, then Space to drop or Escape to cancel.",
              },
            }}
            collisionDetection={closestCenter}
            onDragStart={() => setDragging(true)}
            onDragCancel={() => setDragging(false)}
            onDragEnd={handleDragEnd}
          >
            <SortableContext
              items={orderedRepositories.map((r) => r.repo_id)}
              strategy={verticalListSortingStrategy}
            >
              {/* Only drag start, drop and cancel change the fill's visibility. */}
              <div
                className={cn(
                  "relative isolate shrink-0",
                  dragging && "[&>[data-slot=glide]]:invisible"
                )}
              >
                {sidebarGlide}
                <SidebarMenu className="gap-1 px-1.5 py-2">
                  {orderedRepositories.map((repo) => (
                    <DraggableRepository
                      key={repo.repo_id}
                      repository={repo}
                      isCollapsed={collapsedRepos.has(repo.repo_id)}
                      selectedWorkspaceId={selectedWorkspaceId}
                      onToggleCollapse={() => toggleRepoCollapse(repo.repo_id)}
                      onWorkspaceClick={handleWorkspaceClick}
                      onNewWorkspace={onNewWorkspace}
                      onNewWorkspaceFromGitHub={onNewWorkspaceFromGitHub}
                      place={place}
                      organizations={organizations}
                      onArchive={archiveFromSidebar}
                      onRename={webDirect ? undefined : handleRenameWorkspace}
                      onStatusChange={onStatusChange}
                      hidePreview={renameOpen}
                      diffStatsMap={diffStatsMap}
                      sidebarExpanded={isExpanded}
                      dragDisabled={!isExpanded}
                    />
                  ))}
                </SidebarMenu>
              </div>
            </SortableContext>
          </DndContext>
        )}
      </SidebarContent>

      {backgroundClone && (
        <SidebarBackgroundClone
          status={backgroundClone}
          onAfterOpen={isMobile ? () => setOpenMobile(false) : undefined}
        />
      )}

      <SidebarFooter
        onAddRepository={onAddRepository}
        onCloneRepository={onCloneRepository}
        onStartNewProject={onStartNewProject}
        onAddFromGitHub={onAddFromGitHub}
        addActions={addActions}
      />

      <RenameDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        target={renaming ? { kind: "workspace", id: renaming.workspaceId } : null}
        initialValue={renaming?.initialValue ?? ""}
        currentTitle={renaming?.currentTitle}
        getReturnFocusElement={() => renaming?.triggerEl}
      />
    </Sidebar>
  );
}

/** Compact live clone progress or retryable error row shown above the sidebar footer. */
function SidebarBackgroundClone({
  status,
  onAfterOpen,
}: {
  status: SidebarCloneStatus;
  onAfterOpen?: () => void;
}) {
  return (
    <div className="px-2.5 pb-1">
      {match(status)
        .with({ kind: "cloning" }, (active) => {
          const detailLine =
            active.percent !== null
              ? active.detail
                ? `${active.phase} · ${active.detail}`
                : active.phase
              : active.detail;

          return (
            <div
              data-slot="sidebar-clone-progress"
              title={detailLine ?? active.phase}
              className="border-border-default bg-bg-surface flex w-full min-w-0 flex-col gap-1.5 overflow-hidden rounded-xl border px-3 py-2.5 text-left"
            >
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2">
                  <Loader2 className="text-text-tertiary size-3.5 shrink-0 animate-spin" />
                  <span className="text-text-primary min-w-0 truncate text-xs font-medium">
                    Cloning {active.repoName}
                  </span>
                </span>
                <span
                  className={cn(
                    "text-text-muted shrink-0 text-[11px]",
                    active.percent !== null ? "font-mono tabular-nums" : "max-w-[45%] truncate"
                  )}
                >
                  {active.percent !== null ? `${active.percent}%` : active.phase}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label={`Cloning ${active.repoName}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={active.percent ?? undefined}
                className="bg-bg-muted h-1 w-full overflow-hidden rounded-full"
              >
                {active.percent !== null ? (
                  <div
                    className="bg-primary tempo-moderate h-full rounded-full transition-[width]"
                    style={{ width: `${active.percent}%` }}
                  />
                ) : (
                  <div className="bg-primary/60 animate-shimmer h-full w-full rounded-full" />
                )}
              </div>
              {detailLine && (
                <p
                  data-slot="sidebar-clone-detail"
                  className="text-text-muted min-w-0 truncate font-mono text-[10px] tabular-nums"
                >
                  {detailLine}
                </p>
              )}
            </div>
          );
        })
        .with({ kind: "error" }, (failed) => (
          <div
            data-slot="sidebar-clone-error"
            className="border-destructive/20 bg-destructive/10 flex min-w-0 items-center gap-1 rounded-xl border p-1"
          >
            <button
              type="button"
              onClick={() => {
                failed.onRetry();
                onAfterOpen?.();
              }}
              title={failed.message}
              className="control-interaction hover:bg-destructive/10 flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left"
            >
              <AlertCircle className="text-destructive size-3.5 shrink-0" />
              <span className="text-destructive min-w-0 truncate text-xs font-medium">
                {failed.repoName ? `Clone failed · ${failed.repoName}` : "Clone failed"}
              </span>
            </button>
            <button
              type="button"
              onClick={failed.onDismiss}
              aria-label="Dismiss clone error"
              className="control-interaction text-destructive/75 hover:text-destructive hover:bg-destructive/15 flex size-6 shrink-0 items-center justify-center rounded-md"
            >
              <X className="size-3.5" />
            </button>
          </div>
        ))
        .exhaustive()}
    </div>
  );
}

/** One app-level page in the sidebar (Automations, Customize). */
function AppNavRow({
  icon: Icon,
  label,
  active,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <SidebarRow variant="action" isActive={active} asChild>
      <button type="button" onClick={onClick}>
        <SidebarRowMain>
          <span className="flex h-5 w-5 shrink-0 items-center justify-center">
            <Icon className={cn("h-3.5 w-3.5", active ? "text-text-primary" : "text-text-muted")} />
          </span>
          <span
            className={cn(
              "truncate text-sm",
              active ? "text-text-primary font-medium" : "text-text-secondary"
            )}
          >
            {label}
          </span>
        </SidebarRowMain>
      </button>
    </SidebarRow>
  );
}
