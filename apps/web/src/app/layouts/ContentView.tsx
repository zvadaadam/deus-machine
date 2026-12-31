/**
 * Content View — clean polymorphic router for the active workspace tab.
 *
 * Tabs split cleanly into two lifecycle tiers:
 *   - Lazy: mounted only when active (`new-tab`, `changes`, `files`, `file`, `device`, `config`, `terminal`)
 *   - Persistent: always mounted, CSS-hidden when inactive (browsers and the cloud device)
 *     so Electron webviews and the cloud viewer survive tab/workspace switches.
 *
 * Notice: Expand/Restore controls now live in the top WorkspaceTabBar rather
 * than being prop-drilled through every panel component.
 */

import { lazy, Suspense, useLayoutEffect, useState } from "react";
import { match } from "ts-pattern";
import { Terminal } from "@/features/terminal";
import { BrowserHost } from "@/features/browser";
import { RemoteLocalPreviewPanel } from "@/features/browser/ui/RemoteLocalPreviewPanel";
import { capabilities } from "@/platform/capabilities";
import { useExperimentalFeature } from "@/shared/hooks/useExperimentalFeature";
import { cloudGateStage } from "@/features/workspace/lib/cloudPresence";
import { CloudSandboxGate } from "@/features/workspace/ui/CloudSandboxGate";
import { CloudPreviewPanel } from "@/features/browser/ui/CloudPreviewPanel";
import { useCloudPreviewTemplate } from "@/features/browser/cloud/cloudPreviewStore";
import { CloudBrowserUnavailable } from "@/features/workspace/ui/CloudBrowserUnavailable";
import { ChangesView } from "@/features/workspace/ui/ChangesView";
import { FilesView } from "@/features/workspace/ui/FilesView";
import { ArtifactsTabView } from "@/features/artifacts";
import { AgentConfigPanel } from "@/features/agent-config/ui/AgentConfigPanel";
import { CloudDevicePanel } from "@/features/device/cloud";
import {
  hasRemoteLocalPreview,
  NewTabView,
  FileTabView,
  type ContentTab,
  type ContentTabVisibility,
  type WorkspaceTab,
} from "@/features/workspace-tabs";
import { cn } from "@/shared/lib/utils";
import type { Workspace } from "@/shared/types";
import type { ProjectTask } from "@shared/types/project-environment";

/**
 * The value while `active`; otherwise the last value seen while it was, frozen
 * (null before it ever was). Committed in a layout effect, not during render.
 */
function useLastWhile(active: boolean, value: string): string | null {
  const [last, setLast] = useState<string | null>(null);
  useLayoutEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the value to go back to
    if (active) setLast(value);
  }, [active, value]);
  return active ? value : last;
}

const DevicePanel = lazy(() => import("@/features/device/DevicePanel"));

interface ContentViewProps {
  workspace: Workspace;
  activeTab: WorkspaceTab;
  /** Whether the workspace currently has an open cloud browser tab (unmounts guest when closed). */
  hasCloudBrowserTab?: boolean;
  /** Open local browser tab ID for remote local preview (unmounts iframe when closed). */
  localBrowserTabId?: string | null;
  panelVisible?: boolean;
  /** Whether file watcher is active */
  isWatched?: boolean;
  /** Insert a code review prompt into the chat input */
  onReview?: () => void;
  /** Send the chat a message at once. Absent while there is no chat. */
  onSendAgentMessage?: (text: string) => void;
  /** The workspace's tab gates (`tabsFor`). */
  visibility: ContentTabVisibility;
  /** Workspace environment tasks for New Tab quick actions */
  environmentTasks?: ProjectTask[];
  onRunTask?: (taskName: string) => void;
  /** New Tab launch callbacks */
  onOpenTool: (tool: ContentTab, replaceTabId: string) => void;
  onOpenFile: (path: string, replaceTabId: string) => void;
}

export function ContentView({
  workspace,
  activeTab,
  hasCloudBrowserTab = false,
  localBrowserTabId = null,
  panelVisible = true,
  isWatched = false,
  onReview,
  onSendAgentMessage,
  visibility,
  environmentTasks,
  onRunTask,
  onOpenTool,
  onOpenFile,
}: ContentViewProps) {
  const cloud = workspace.kind === "cloud";
  const remotePreviewSetting = useExperimentalFeature("remote_preview");
  const remotePreviewEnabled = visibility?.remotePreviewEnabled ?? remotePreviewSetting;

  // Freeze the local browser on the last local workspace while viewing a cloud workspace
  // so its webviews survive local ↔ cloud switches.
  const lastLocalId = useLastWhile(!cloud, workspace.id);

  const cloudStage = cloudGateStage(workspace);
  const cloudPreviewTemplate = useCloudPreviewTemplate(cloud ? workspace.id : null);

  const isBrowserActive = activeTab.kind === "browser";
  const isDeviceActive = activeTab.kind === "device";

  const lazyContent = match(activeTab)
    .with({ kind: "new-tab" }, (tab) => (
      <NewTabView
        key={`${workspace.id}:${tab.id}`}
        workspace={workspace}
        tabId={tab.id}
        visibility={visibility}
        panelVisible={panelVisible}
        isWatched={isWatched}
        environmentTasks={environmentTasks}
        onRunTask={onRunTask}
        onOpenTool={onOpenTool}
        onOpenFile={onOpenFile}
      />
    ))
    .with({ kind: "changes" }, () => (
      <ChangesView workspace={workspace} isWatched={isWatched} onReview={onReview} />
    ))
    .with({ kind: "files" }, () => <FilesView workspace={workspace} isWatched={isWatched} />)
    .with({ kind: "artifacts" }, () => <ArtifactsTabView workspaceId={workspace.id} />)
    .with({ kind: "file" }, (tab) => (
      <FileTabView key={`${workspace.id}:${tab.id}`} workspace={workspace} filePath={tab.path} />
    ))
    .with(
      { kind: "device" },
      () =>
        panelVisible &&
        !cloud && (
          <Suspense fallback={null}>
            <DevicePanel
              key={workspace.id}
              workspaceId={workspace.id}
              defaultSession={workspace.current_session_id ?? null}
              onSendAgentMessage={onSendAgentMessage}
            />
          </Suspense>
        )
    )
    .with({ kind: "config" }, () => <AgentConfigPanel workspace={workspace} />)
    .with({ kind: "terminal" }, ({ id }) =>
      cloudStage ? (
        <CloudSandboxGate workspaceId={workspace.id} stage={cloudStage} />
      ) : (
        panelVisible && <Terminal key={id} id={id} />
      )
    )
    .with({ kind: "browser" }, () => null)
    .exhaustive();

  return (
    <div className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden">
      {/* Lazy tabs — mounted only when active */}
      {lazyContent}

      {/* Persistent host: Browser (local Electron webviews, remote local preview, or cloud preview) */}
      <div
        className={cn(
          "relative h-full w-full min-w-0 overflow-hidden",
          !isBrowserActive && "pointer-events-none invisible absolute"
        )}
      >
        {capabilities.nativeBrowser && lastLocalId && (
          <div className={cn("h-full w-full", cloud && "hidden")}>
            <BrowserHost
              workspaceId={lastLocalId}
              activeTabId={isBrowserActive && !cloud ? activeTab.id : null}
              panelVisible={panelVisible && isBrowserActive && !cloud}
            />
          </div>
        )}
        {!capabilities.nativeBrowser &&
          !cloud &&
          hasRemoteLocalPreview(remotePreviewEnabled) &&
          (localBrowserTabId !== null || isBrowserActive) && (
            <div className="h-full w-full">
              <RemoteLocalPreviewPanel
                key={workspace.id}
                workspace={workspace}
                visible={panelVisible && isBrowserActive}
                tabId={localBrowserTabId ?? (isBrowserActive ? activeTab.id : null)}
              />
            </div>
          )}
        {cloud && (hasCloudBrowserTab || isBrowserActive) && (
          <div className="absolute inset-0 z-10">
            {cloudStage ? (
              <CloudSandboxGate workspaceId={workspace.id} stage={cloudStage} />
            ) : cloudPreviewTemplate ? (
              <CloudPreviewPanel
                key={workspace.id}
                workspace={workspace}
                template={cloudPreviewTemplate}
                visible={panelVisible && isBrowserActive}
              />
            ) : (
              <CloudBrowserUnavailable />
            )}
          </div>
        )}
      </div>

      {cloud && (
        <div
          className={cn(
            "relative h-full w-full",
            !isDeviceActive && "pointer-events-none invisible absolute"
          )}
        >
          {cloudStage ? (
            <CloudSandboxGate workspaceId={workspace.id} stage={cloudStage} />
          ) : (
            <CloudDevicePanel
              key={workspace.id}
              workspace={workspace}
              visible={panelVisible && isDeviceActive}
            />
          )}
        </div>
      )}
    </div>
  );
}
