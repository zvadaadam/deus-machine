/**
 * ChangesFilesPanel — Compact file panel showing only changed files.
 *
 * Renders inside the Code panel's "Changes" view (pinned mode + minimap hover).
 * Files are grouped by directory with animated folder collapse and gliding
 * hover highlight (<Glide>).
 */

import { useState, useMemo, useCallback } from "react";
import { AnimatePresence } from "framer-motion";
import { ChevronRight, Folder } from "lucide-react";
import { Collapse } from "@/components/ui/collapse";
import { Glide } from "@/components/ui/glide";
import { cn } from "@/shared/lib/utils";
import { useExpandedDiffFiles } from "../hooks/useWorkspaceLayout";
import { fileChangeLabel, STATUS_BG } from "../lib/workspace.utils";
import { PierreFileIcon } from "@/features/file-browser/lib/pierreIcons";
import type { FileChange } from "@/shared/types";

interface ChangesFilesPanelProps {
  workspaceId: string;
  fileChanges: FileChange[];
  selectedFile: string | null;
  onFileClick: (path: string) => void;
}

interface FolderGroup {
  folder: string;
  files: FileChange[];
}

/** Group flat file changes into folder groups */
function groupByFolder(fileChanges: FileChange[]): FolderGroup[] {
  const folderMap = new Map<string, FileChange[]>();

  for (const change of fileChanges) {
    const folder = change.file.substring(0, change.file.lastIndexOf("/"));
    const files = folderMap.get(folder) ?? [];
    files.push(change);
    folderMap.set(folder, files);
  }

  // Root files follow the folders.
  const groups = Array.from(folderMap, ([folder, files]) => ({
    folder,
    files: files.sort((a, b) => a.file.localeCompare(b.file)),
  }));
  return groups.sort(({ folder: a }, { folder: b }) => {
    if (a === "") return 1;
    if (b === "") return -1;
    return a.localeCompare(b);
  });
}

export function ChangesFilesPanel({
  workspaceId,
  fileChanges,
  selectedFile,
  onFileClick,
}: ChangesFilesPanelProps) {
  const { expandedFiles } = useExpandedDiffFiles(workspaceId);
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set());

  const groups = useMemo(() => groupByFolder(fileChanges), [fileChanges]);

  const toggleFolder = useCallback((folder: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folder)) {
        next.delete(folder);
      } else {
        next.add(folder);
      }
      return next;
    });
  }, []);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Natural-height inner list lets <Glide> fade out over trailing empty space */}
      <div className="flex-1 overflow-y-auto py-1">
        <div className="relative isolate flex flex-col px-1">
          <Glide
            rows="[data-changes-tree-row]"
            selected="[data-active]"
            className="bg-foreground/[0.045] rounded-md"
          />
          {groups.map((group) => (
            <FolderGroupView
              key={group.folder}
              group={group}
              collapsed={collapsedFolders.has(group.folder)}
              onToggle={toggleFolder}
              selectedFile={selectedFile}
              expandedFiles={expandedFiles}
              onFileClick={onFileClick}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function FolderGroupView({
  group,
  collapsed,
  onToggle,
  selectedFile,
  expandedFiles,
  onFileClick,
}: {
  group: FolderGroup;
  collapsed: boolean;
  onToggle: (folder: string) => void;
  selectedFile: string | null;
  expandedFiles: ReadonlySet<string>;
  onFileClick: (path: string) => void;
}) {
  const isRoot = group.folder === "";

  return (
    <div>
      {/* Folder header — skip for root-level files */}
      {!isRoot && (
        <button
          type="button"
          data-changes-tree-row=""
          onClick={() => onToggle(group.folder)}
          aria-expanded={!collapsed}
          className="control-interaction text-text-muted hover:text-text-secondary flex h-6 w-full items-center gap-1.5 rounded-md px-2 text-left"
        >
          <ChevronRight
            className={cn(
              "text-text-muted/60 h-3 w-3 flex-shrink-0 transition-[transform,rotate]",
              !collapsed && "rotate-90"
            )}
          />
          <Folder className="text-text-muted/60 h-3 w-3 flex-shrink-0" />
          <span className="min-w-0 truncate text-xs">{group.folder}</span>
        </button>
      )}

      {/* Files — smoothly animated height collapse */}
      <AnimatePresence initial={false}>
        {!collapsed && (
          <Collapse tier="moderate" className="flex flex-col">
            {group.files.map((change) => {
              const name = change.file.slice(change.file.lastIndexOf("/") + 1);
              const label = fileChangeLabel(change);
              const isSelected = selectedFile === change.file;
              const isExpanded = expandedFiles.has(change.file);
              return (
                <button
                  key={change.file}
                  type="button"
                  data-changes-tree-row=""
                  data-active={isSelected ? "" : undefined}
                  onClick={() => onFileClick(change.file)}
                  title={label}
                  aria-label={label}
                  className={cn(
                    "control-interaction flex h-6 w-full items-center gap-1.5 rounded-md text-left",
                    isRoot ? "px-2" : "pr-2 pl-7",
                    isSelected
                      ? "bg-bg-elevated text-foreground font-medium"
                      : isExpanded
                        ? "text-text-secondary"
                        : "text-text-muted hover:text-text-secondary"
                  )}
                >
                  <span
                    className={cn(
                      "h-1.5 w-1.5 flex-shrink-0 rounded-full",
                      STATUS_BG[change.status]
                    )}
                  />
                  <PierreFileIcon
                    fileName={name}
                    size={13}
                    className="text-text-muted/70 flex-shrink-0"
                  />
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate text-xs",
                      change.status === "deleted" && "line-through opacity-50"
                    )}
                  >
                    {name}
                  </span>
                  {(change.additions > 0 || change.deletions > 0) && (
                    <span className="flex flex-shrink-0 items-center gap-1 font-mono text-[10px] tabular-nums opacity-60">
                      {change.additions > 0 && (
                        <span className="text-success">+{change.additions}</span>
                      )}
                      {change.deletions > 0 && (
                        <span className="text-destructive">-{change.deletions}</span>
                      )}
                    </span>
                  )}
                </button>
              );
            })}
          </Collapse>
        )}
      </AnimatePresence>
    </div>
  );
}
