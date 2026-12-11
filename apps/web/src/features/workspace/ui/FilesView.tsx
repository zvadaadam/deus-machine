/**
 * Files View — file browser + file preview for the Files content tab.
 *
 * Left panel: file viewer (selected file preview).
 * Right panel: file browser tree (full workspace file tree).
 * Fetches its own file change data for marking modified files.
 */

import { useCallback, useMemo, type ReactNode } from "react";
import { FileText } from "lucide-react";
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from "@/components/ui/resizable";
import { useWorkspaceLayout } from "../hooks/useWorkspaceLayout";
import { useFileChanges } from "../api/workspace.queries";
import { FileBrowserPanel, FileViewer } from "@/features/file-browser";
import type { Workspace } from "@/shared/types";
import { useWorkspaceLayoutStore, workspaceLayoutActions } from "../store/workspaceLayoutStore";
import { cloudGateStage } from "../lib/cloudPresence";
import { CloudSandboxGate } from "./CloudSandboxGate";

interface FilesViewProps {
  workspace: Workspace;
  /** Whether file watcher is active — disables polling in useFileChanges */
  isWatched?: boolean;
  toolbarAction?: ReactNode;
}

export function FilesView({ workspace, isWatched = false, toolbarAction }: FilesViewProps) {
  const { selectedFilePath, setSelectedFilePath } = useWorkspaceLayout(workspace.id);
  const pendingFileNavigation = useWorkspaceLayoutStore(
    (state) => state.layouts[workspace.id]?.pendingFileNavigation ?? null
  );
  const revealRequest = pendingFileNavigation?.target === "files" ? pendingFileNavigation : null;

  // A provisioning/paused/stopped cloud computer has no sidecar to serve the
  // tree or diffs. Compute the gate stage up front so the change poller stays
  // off a down computer, and gate the whole view to the setting-up/wake screen
  // instead of an empty tree or a raw "WebSocket not connected".
  const gateStage = cloudGateStage(workspace);

  const { data: fileChangesData } = useFileChanges(gateStage ? null : workspace, isWatched);
  const fileChanges = useMemo(() => fileChangesData?.files ?? [], [fileChangesData]);

  const handleRevealConsumed = useCallback(
    (requestId: string) => {
      const currentRequest =
        useWorkspaceLayoutStore.getState().layouts[workspace.id]?.pendingFileNavigation;
      if (currentRequest?.requestId !== requestId) return;
      workspaceLayoutActions.setPendingFileNavigation(workspace.id, null);
    },
    [workspace.id]
  );

  if (gateStage) {
    return (
      <CloudSandboxGate
        workspaceId={workspace.id}
        stage={gateStage}
        toolbarAction={toolbarAction}
      />
    );
  }

  return (
    <ResizablePanelGroup direction="horizontal" className="min-h-0 flex-1">
      <ResizablePanel defaultSize={62} minSize={35}>
        {selectedFilePath ? (
          <FileViewer
            workspaceId={workspace.id}
            filePath={selectedFilePath.replace(/^\/+/, "")}
            onOpenInNewTab={() =>
              workspaceLayoutActions.openFileTab(workspace.id, selectedFilePath)
            }
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-3">
            <div className="bg-bg-muted/30 flex h-10 w-10 items-center justify-center rounded-xl">
              <FileText className="text-text-muted/50 h-5 w-5" aria-hidden="true" />
            </div>
            <p className="text-text-muted/60 text-xs">Select a file to preview</p>
          </div>
        )}
      </ResizablePanel>

      <ResizableHandle />

      <ResizablePanel defaultSize={38} minSize={28} className="min-w-[200px]">
        <FileBrowserPanel
          selectedWorkspace={workspace}
          fileChanges={fileChanges}
          selectedFilePath={selectedFilePath}
          onFileClick={setSelectedFilePath}
          revealRequest={revealRequest}
          onRevealConsumed={handleRevealConsumed}
          toolbarAction={toolbarAction}
        />
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}
