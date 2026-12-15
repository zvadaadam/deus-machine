import { Collapse } from "@/components/ui/collapse";
import { useState, type ComponentPropsWithRef } from "react";
import { offersNewFromBranch } from "../lib/location";
import { Plus, ChevronRight, ChevronDown, GitPullRequest, Trash2 } from "lucide-react";
import { AnimatePresence } from "framer-motion";
import { SidebarMenuItem } from "@/components/ui/sidebar";
import { Collapsible, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ContextMenu, ContextMenuItem, ContextMenuSeparator } from "@/components/ui/context-menu";
import { Dialog } from "@/components/ui/dialog";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { cn } from "@/shared/lib/utils";
import { CLOUD_PROJECT_REMOVAL_REASON } from "@shared/types/repository";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { useUnreadStore } from "@/features/session/store/unreadStore";
import { getCleanRepoName, getRepoDisplayTitle, splitByRecency } from "../lib/utils";
import { sortByStatusPriority } from "../lib/status";
import { useSidebarStore } from "../store/sidebarStore";
import type { RepositoryItemProps } from "../model/types";
import type { Workspace, DiffStats, RepoGroup } from "@/shared/types";
import type { WorkspaceStatus } from "@shared/enums";
import { WorkspaceItem } from "./WorkspaceItem";
import { ArchivedWorkspaces } from "./ArchivedWorkspaces";
import { RemoveProjectButton, RemoveProjectDialog } from "./RemoveProjectDialog";

import { SidebarRow, SidebarRowMain, SidebarRowIconSlot, SidebarRowRight } from "./SidebarRow";
import { DeusRepositoryBanner } from "./DeusRepositoryBanner";

/**
 * RepositoryItem — collapsible repo section header.
 *
 * Layout:
 *   [REPO NAME] [count → chevron on hover]  ...  [Remove] [PR] [+]  (hover/focus actions)
 *     └── WorkspaceItem[]
 */
export function RepositoryItem({
  dragHandle,
  repository,
  isCollapsed,
  selectedWorkspaceId,
  onToggleCollapse,
  onWorkspaceClick,
  onNewWorkspace,
  onNewWorkspaceFromGitHub,
  place,
  organizations,
  onArchive,
  onRename,
  onStatusChange,
  hidePreview,
  diffStatsMap,
  sidebarExpanded,
}: RepositoryItemProps & { dragHandle: ComponentPropsWithRef<"div"> }) {
  const cleanRepoName = getCleanRepoName(repository.repo_name);
  const repoName = repository.repo_name_disambiguated
    ? getCleanRepoName(repository.repo_name, { preserveOwner: true })
    : cleanRepoName;
  const repoTitle = getRepoDisplayTitle(repository, repoName);
  const canManageProject = !isCloudDirectWebMode();
  const [removalOpen, setRemovalOpen] = useState(false);
  const createFromBranch = offersNewFromBranch(place.location, repository)
    ? onNewWorkspaceFromGitHub
    : undefined;
  const projectName = repoName || "this project";
  const removalReason = repository.removal === "cloud" ? CLOUD_PROJECT_REMOVAL_REASON : undefined;

  // Detect the deus repo by clean name
  const isDeus = cleanRepoName === "deus";
  const workspaceCount = repository.workspaces.filter((w) => w.state !== "archived").length;

  const header = (
    <SidebarMenuItem
      data-state={isCollapsed ? "closed" : "open"}
      className="group/repository-item relative"
    >
      <CollapsibleTrigger
        asChild
        onKeyDown={({ key, target, currentTarget, repeat }) => {
          if (key !== "Enter" || target !== currentTarget || repeat) return;
          if (!dragHandle["aria-pressed"]) currentTarget.click();
        }}
      >
        <SidebarRow
          {...dragHandle}
          variant="repo"
          aria-label={`Toggle ${repoName} workspaces`}
          className="cursor-grab"
        >
          <SidebarRowMain className="gap-1.5">
            <span
              title={repoTitle}
              className="text-text-muted truncate text-xs font-medium tracking-tighter uppercase"
            >
              {repoName}
            </span>
            <div className="relative flex h-4 w-4 shrink-0 items-center justify-center">
              {workspaceCount > 0 && (
                <span className="text-text-disabled text-xs tabular-nums transition-opacity group-focus-within/repository-item:opacity-0 group-hover/repository-item:opacity-0">
                  {workspaceCount}
                </span>
              )}
              <ChevronRight
                className={cn(
                  "absolute inset-0 m-auto h-3.5 w-3.5",
                  "text-text-muted opacity-0 transition-[transform,opacity] group-focus-within/repository-item:opacity-100 group-hover/repository-item:opacity-100",
                  !isCollapsed && "rotate-90"
                )}
              />
            </div>
          </SidebarRowMain>
          {sidebarExpanded && canManageProject && (
            <SidebarRowRight className="gap-2 opacity-0 transition-opacity group-focus-within/repository-item:opacity-100 group-hover/repository-item:opacity-100 pointer-coarse:opacity-100">
              {repository.removal && (
                <RemoveProjectButton name={projectName} disabledReason={removalReason} />
              )}
              {createFromBranch && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={`New workspace from PR or branch in ${repoName}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        createFromBranch(repository.repo_id);
                      }}
                      className="text-text-muted hover:text-text-tertiary cursor-pointer [&_*]:cursor-pointer"
                    >
                      <GitPullRequest className="h-4 w-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">New from PR or branch</TooltipContent>
                </Tooltip>
              )}
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label={`New workspace in ${repoName}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onNewWorkspace(repository.repo_id);
                    }}
                    className="text-text-muted hover:text-text-tertiary cursor-pointer [&_*]:cursor-pointer"
                  >
                    <Plus className="h-4 w-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom">New workspace</TooltipContent>
              </Tooltip>
            </SidebarRowRight>
          )}
        </SidebarRow>
      </CollapsibleTrigger>
    </SidebarMenuItem>
  );
  return (
    <Collapsible open={!isCollapsed} onOpenChange={() => onToggleCollapse()}>
      {canManageProject && repository.removal ? (
        <Dialog open={removalOpen} onOpenChange={setRemovalOpen}>
          <ContextMenu
            trigger={header}
            touchDrag
            onCloseAutoFocus={(event) => {
              if (removalOpen) event.preventDefault();
            }}
          >
            <ContextMenuItem onSelect={() => onNewWorkspace(repository.repo_id)}>
              <Plus />
              New workspace
            </ContextMenuItem>
            {createFromBranch && (
              <ContextMenuItem onSelect={() => createFromBranch(repository.repo_id)}>
                <GitPullRequest />
                New from PR or branch
              </ContextMenuItem>
            )}
            <ContextMenuSeparator />
            <ContextMenuItem
              variant={removalReason ? "default" : "destructive"}
              className={removalReason ? "text-text-disabled" : undefined}
              aria-disabled={removalReason ? true : undefined}
              aria-description={removalReason}
              title={removalReason}
              onSelect={() => setRemovalOpen(true)}
            >
              <Trash2 />
              Remove project
            </ContextMenuItem>
          </ContextMenu>
          <RemoveProjectDialog name={projectName} repoId={repository.repo_id} />
        </Dialog>
      ) : (
        header
      )}
      <AnimatePresence initial={false}>
        {!isCollapsed && (
          <Collapse key="workspace-list" className="min-w-0 pt-1 pb-2">
            {sidebarExpanded && (
              <ul className="flex min-w-0 flex-col">
                <RepositoryWorkspaceList
                  repository={repository}
                  isDeus={isDeus}
                  selectedWorkspaceId={selectedWorkspaceId}
                  diffStatsMap={diffStatsMap}
                  onNewWorkspace={onNewWorkspace}
                  onWorkspaceClick={onWorkspaceClick}
                  onArchive={onArchive}
                  onRename={onRename}
                  onStatusChange={onStatusChange}
                  hidePreview={hidePreview}
                />
                <ArchivedWorkspaces
                  repository={repository}
                  place={place}
                  organizations={organizations}
                />
              </ul>
            )}
          </Collapse>
        )}
      </AnimatePresence>
    </Collapsible>
  );
}

// ── Inner list with stale-workspace collapsing ───────────────────────────

interface RepositoryWorkspaceListProps {
  repository: RepoGroup;
  isDeus: boolean;
  selectedWorkspaceId: string | null;
  diffStatsMap?: Record<string, DiffStats>;
  onNewWorkspace: (repoId?: string) => void;
  onWorkspaceClick: (workspace: Workspace) => void;
  onArchive?: (workspaceId: string) => void;
  onRename?: (workspace: Workspace, trigger?: HTMLElement | null) => void;
  onStatusChange?: (workspaceId: string, status: WorkspaceStatus) => void;
  hidePreview?: boolean;
}

function RepositoryWorkspaceList({
  repository,
  isDeus,
  selectedWorkspaceId,
  diffStatsMap,
  onNewWorkspace,
  onWorkspaceClick,
  onArchive,
  onRename,
  onStatusChange,
  hidePreview,
}: RepositoryWorkspaceListProps) {
  const isExpanded = useSidebarStore((s) => s.expandedOldWorkspaces.has(repository.repo_id));
  const toggleOldWorkspaces = useSidebarStore((s) => s.toggleOldWorkspaces);
  // Same gate as the header "+": no creation prompts on a build that can't create.
  const canCreate = !isCloudDirectWebMode();

  const unread = useUnreadStore((s) => s.unreadSessionIds);
  const sortedWorkspaces = sortByStatusPriority(
    repository.workspaces.filter((w) => w.state !== "archived"),
    unread
  );

  const [visible, stale] = splitByRecency(sortedWorkspaces, selectedWorkspaceId, unread);
  const hasStale = stale.length > 0;
  const displayedWorkspaces = hasStale && !isExpanded ? visible : sortedWorkspaces;

  return (
    <>
      {isDeus && canCreate && (
        <li>
          <DeusRepositoryBanner onNewWorkspace={() => onNewWorkspace(repository.repo_id)} />
        </li>
      )}

      {sortedWorkspaces.length === 0 && canCreate && (
        <li>
          <SidebarRow
            variant="action"
            asChild
            onClick={() => onNewWorkspace(repository.repo_id)}
            className="text-text-tertiary hover:text-text-secondary w-full text-left text-base"
          >
            <button type="button">
              <SidebarRowMain>
                <SidebarRowIconSlot>
                  <Plus className="h-3.5 w-3.5" />
                </SidebarRowIconSlot>
                <span className="font-normal">New workspace</span>
              </SidebarRowMain>
            </button>
          </SidebarRow>
        </li>
      )}

      {displayedWorkspaces.map((workspace) => (
        <li key={workspace.id}>
          <WorkspaceItem
            workspace={workspace}
            isActive={workspace.id === selectedWorkspaceId}
            diffStats={diffStatsMap?.[workspace.id]}
            onClick={onWorkspaceClick}
            onArchive={onArchive}
            onRename={onRename}
            onStatusChange={onStatusChange}
            hidePreview={hidePreview}
          />
        </li>
      ))}

      {hasStale && (
        <li>
          <SidebarRow
            variant="action"
            asChild
            className="text-text-muted hover:text-text-secondary w-full text-left"
          >
            <button type="button" onClick={() => toggleOldWorkspaces(repository.repo_id)}>
              <SidebarRowMain>
                <SidebarRowIconSlot>
                  <ChevronDown
                    className={cn("h-3.5 w-3.5 transition-transform", isExpanded && "rotate-180")}
                  />
                </SidebarRowIconSlot>
                <span className="text-xs font-medium">
                  {isExpanded ? "Show less" : `Show ${stale.length} more`}
                </span>
              </SidebarRowMain>
            </button>
          </SidebarRow>
        </li>
      )}
    </>
  );
}
