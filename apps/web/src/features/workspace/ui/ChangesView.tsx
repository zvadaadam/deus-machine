/**
 * Changes View — Self-contained diff viewer for the Changes content tab.
 *
 * Files start collapsed by default for a clean, scannable overview; click any
 * file to expand its diff inline with spring motion.
 *
 * Two layout modes (persisted per workspace):
 * - Minimap (default): full-width diff list + thin colored strip; hover reveals file tree.
 * - Pinned: resizable two-panel layout with permanent file tree sidebar.
 *
 * Also supports compact mode (mobile) — diff viewer only.
 */

import { useRef, useMemo, useCallback, useState, useEffect, type ReactNode } from "react";
import {
  GitBranch,
  SlidersHorizontal,
  ChevronDown,
  Check,
  ScanText,
  PanelRight,
  ChevronsUpDown,
  ChevronsDownUp,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import { IconSwap } from "@/components/ui/icon-swap";
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from "@/components/ui/resizable";
import { cn } from "@/shared/lib/utils";
import { useExpandedDiffFiles, useWorkspaceLayout } from "../hooks/useWorkspaceLayout";
import { useWorkspaceLayoutStore, workspaceLayoutActions } from "../store/workspaceLayoutStore";
import { useFileChanges } from "../api/workspace.queries";
import { ChangesDiffViewer, type ChangesDiffViewerRef } from "./ChangesDiffViewer";
import { ChangesFilesPanel } from "./ChangesFilesPanel";
import { ChangesMinimap } from "./ChangesMinimap";
import {
  CHANGES_FILTER_OPTIONS,
  changesFilterLabel,
  type ChangesFilter,
} from "../lib/changesFilter";
import { cloudGateStage } from "../lib/cloudPresence";
import { CloudSandboxGate } from "./CloudSandboxGate";
import type { Workspace } from "@/shared/types";

interface ChangesViewProps {
  workspace: Workspace;
  /** Whether file watcher is active — disables polling in useFileChanges */
  isWatched?: boolean;
  /** Callback to insert a code review prompt into the chat input */
  onReview?: () => void;
  /** Single-column layout without file tree side panel (used on mobile) */
  compact?: boolean;
  toolbarAction?: ReactNode;
}

export function ChangesView({
  workspace,
  isWatched = false,
  onReview,
  compact,
  toolbarAction,
}: ChangesViewProps) {
  const { selectedFilePath, fileTreePinned, setFileTreePinned } = useWorkspaceLayout(workspace.id);
  const { expandedFiles, setExpandedFiles } = useExpandedDiffFiles(workspace.id);
  const pendingFileNavigation = useWorkspaceLayoutStore(
    (state) => state.layouts[workspace.id]?.pendingFileNavigation ?? null
  );
  const navigationRequest =
    pendingFileNavigation?.target === "changes" ? pendingFileNavigation : null;
  const diffViewerRef = useRef<ChangesDiffViewerRef>(null);
  const [changesFilter, setChangesFilter] = useState<ChangesFilter>("all-changes");

  // A provisioning/paused/stopped cloud computer has no sidecar to serve the
  // diff. Compute the gate stage up front so the change poller stays off a down
  // computer, and gate the whole view to the setting-up/wake screen instead of
  // a misleading "No changes yet".
  const gateStage = cloudGateStage(workspace);

  // Fetch file change data
  const { data: fileChangesData, error } = useFileChanges(gateStage ? null : workspace, isWatched);
  const fileChanges = useMemo(() => fileChangesData?.files ?? [], [fileChangesData]);

  const filteredFileChanges = fileChanges; // TODO: apply filter when backend supports it

  const hasAnyExpanded = useMemo(
    () => filteredFileChanges.some(({ file }) => expandedFiles.has(file)),
    [filteredFileChanges, expandedFiles]
  );

  const handleToggleExpandAll = useCallback(() => {
    setExpandedFiles(hasAnyExpanded ? [] : filteredFileChanges.map(({ file }) => file));
  }, [filteredFileChanges, hasAnyExpanded, setExpandedFiles]);

  useEffect(() => {
    if (!navigationRequest) return;
    const targetExists = filteredFileChanges.some(({ file }) => file === navigationRequest.path);
    if (!targetExists) return;
    diffViewerRef.current?.scrollToFile(navigationRequest.path);
    workspaceLayoutActions.setPendingFileNavigation(workspace.id, null);
  }, [filteredFileChanges, navigationRequest, workspace.id]);

  // Expand and scroll the diff viewer to the clicked file
  const handleFileClick = useCallback((path: string) => {
    diffViewerRef.current?.scrollToFile(path);
  }, []);

  const handleToggleSidebar = useCallback(
    () => setFileTreePinned(!fileTreePinned),
    [fileTreePinned, setFileTreePinned]
  );

  const activeFilterLabel = changesFilterLabel(changesFilter);
  const hasFiles = !error && filteredFileChanges.length > 0;
  const totalStats = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of filteredFileChanges) {
      additions += file.additions;
      deletions += file.deletions;
    }
    return { additions, deletions };
  }, [filteredFileChanges]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header — filter dropdown + totals (left) + expand/sidebar/review controls (right) */}
      <div className="border-border-subtle @container flex h-10 flex-shrink-0 items-center justify-between gap-2 border-b px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="control-interaction text-text-muted hover:text-text-secondary hover:bg-control-hover active:bg-control-pressed flex shrink-0 items-center gap-1 rounded-lg px-1.5 py-1 text-sm whitespace-nowrap"
              >
                <SlidersHorizontal className="h-[11px] w-[11px] shrink-0" />
                <span>{activeFilterLabel}</span>
                <ChevronDown className="h-[10px] w-[10px] shrink-0" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-[140px]">
              {CHANGES_FILTER_OPTIONS.map(([value, label]) => (
                <DropdownMenuItem
                  key={value}
                  onClick={() => setChangesFilter(value)}
                  className="gap-2 text-xs"
                >
                  <Check
                    className={cn("h-3 w-3", changesFilter === value ? "opacity-100" : "opacity-0")}
                  />
                  {label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {hasFiles && (totalStats.additions > 0 || totalStats.deletions > 0) && (
            <span className="hidden items-center gap-1.5 font-mono text-xs tabular-nums @[440px]:flex">
              {totalStats.additions > 0 && (
                <span className="text-success/80">+{totalStats.additions}</span>
              )}
              {totalStats.deletions > 0 && (
                <span className="text-destructive/80">-{totalStats.deletions}</span>
              )}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {hasFiles && (
            <button
              type="button"
              onClick={handleToggleExpandAll}
              title={hasAnyExpanded ? "Collapse all files" : "Expand all files"}
              aria-label={hasAnyExpanded ? "Collapse all files" : "Expand all files"}
              className="control-interaction text-text-muted hover:text-text-secondary hover:bg-control-hover active:bg-control-pressed flex h-7 w-7 items-center justify-center rounded-lg"
            >
              <IconSwap
                a={<ChevronsUpDown className="size-3.5" />}
                b={<ChevronsDownUp className="size-3.5" />}
                showB={hasAnyExpanded}
                className="size-3.5"
              />
            </button>
          )}
          {hasFiles && !compact && (
            <button
              type="button"
              onClick={handleToggleSidebar}
              aria-pressed={fileTreePinned}
              title={fileTreePinned ? "Hide file tree sidebar" : "Show file tree sidebar"}
              aria-label={fileTreePinned ? "Hide file tree sidebar" : "Show file tree sidebar"}
              className={cn(
                "control-interaction flex h-7 w-7 items-center justify-center rounded-lg",
                fileTreePinned
                  ? "bg-control-pressed text-text-secondary"
                  : "text-text-muted hover:text-text-secondary hover:bg-control-hover active:bg-control-pressed"
              )}
            >
              <PanelRight className="h-3.5 w-3.5" />
            </button>
          )}
          {onReview && hasFiles && (
            <button
              type="button"
              onClick={onReview}
              className="control-interaction bg-primary/8 hover:bg-primary/14 text-primary flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-sm font-normal"
            >
              <ScanText className="h-3 w-3" />
              <span>Review Changes</span>
              <span className="text-primary/60 ml-0.5 text-[10px] font-normal tabular-nums">
                {filteredFileChanges.length}
              </span>
            </button>
          )}
          {toolbarAction}
        </div>
      </div>

      {/* Content area */}
      {gateStage ? (
        <CloudSandboxGate workspaceId={workspace.id} stage={gateStage} />
      ) : error ? (
        <div
          role="alert"
          className="text-text-muted flex flex-1 items-center justify-center p-4 text-center text-sm"
        >
          {error.message}
        </div>
      ) : !fileChangesData ? null : filteredFileChanges.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3">
          <div className="bg-bg-muted/30 flex h-10 w-10 items-center justify-center rounded-xl">
            <GitBranch className="text-text-muted/50 h-5 w-5" aria-hidden="true" />
          </div>
          <p className="text-text-muted/60 text-xs">No file changes yet</p>
          <p className="text-text-muted/40 max-w-[200px] text-center text-[11px]">
            Changes will appear here as the agent modifies files
          </p>
        </div>
      ) : compact ? (
        <ChangesDiffViewer
          ref={diffViewerRef}
          workspaceId={workspace.id}
          fileChanges={filteredFileChanges}
        />
      ) : fileTreePinned ? (
        /* Pinned mode — resizable two-panel layout with permanent file tree */
        <ResizablePanelGroup direction="horizontal" className="min-h-0 flex-1">
          <ResizablePanel defaultSize={75} minSize={30}>
            <ChangesDiffViewer
              ref={diffViewerRef}
              workspaceId={workspace.id}
              fileChanges={filteredFileChanges}
            />
          </ResizablePanel>

          <ResizableHandle />

          <ResizablePanel
            defaultSize={25}
            minSize={15}
            collapsible
            collapsedSize={0}
            onCollapse={() => setFileTreePinned(false)}
          >
            <div className="flex h-full flex-col overflow-hidden">
              <div className="border-border/30 flex h-8 flex-shrink-0 items-center gap-1.5 border-b px-3">
                <span className="text-text-muted text-xs">Files</span>
                <span className="text-text-muted/60 text-[10px] tabular-nums">
                  {filteredFileChanges.length}
                </span>
              </div>
              <ChangesFilesPanel
                workspaceId={workspace.id}
                fileChanges={filteredFileChanges}
                selectedFile={selectedFilePath ?? null}
                onFileClick={handleFileClick}
              />
            </div>
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        /* Minimap mode (default) — full-width diff list + thin strip on right */
        <div className="flex min-h-0 flex-1">
          <ChangesDiffViewer
            ref={diffViewerRef}
            workspaceId={workspace.id}
            fileChanges={filteredFileChanges}
            className="min-w-0 flex-1"
          />
          <ChangesMinimap
            workspaceId={workspace.id}
            fileChanges={filteredFileChanges}
            selectedFile={selectedFilePath ?? null}
            onFileClick={handleFileClick}
            onPin={() => setFileTreePinned(true)}
          />
        </div>
      )}
    </div>
  );
}
