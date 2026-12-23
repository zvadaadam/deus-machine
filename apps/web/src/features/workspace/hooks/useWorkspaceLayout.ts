import { useCallback, useLayoutEffect, useMemo } from "react";
import {
  useWorkspaceLayoutStore,
  workspaceLayoutActions,
  defaultLayout,
  resolveWorkspaceTabs,
  type WorkspacePanelMode,
} from "../store/workspaceLayoutStore";
import { useCloseTerminal, useTerminals } from "@/features/terminal";
import type { WorkspaceTab } from "@/features/workspace-tabs/types";

const EMPTY_TABS: WorkspaceTab[] = [];
const EMPTY_PATHS: string[] = [];

/** Narrow subscription for just the panel mode (avoids re-rendering MainContent on tab/title churn). */
export function useWorkspacePanelMode(workspaceId: string | null) {
  const panelMode = useWorkspaceLayoutStore((state) =>
    workspaceId
      ? (state.layouts[workspaceId]?.panelMode ?? defaultLayout.panelMode)
      : defaultLayout.panelMode
  );
  const setPanelMode = useCallback(
    (mode: WorkspacePanelMode) => {
      if (workspaceId) workspaceLayoutActions.setPanelMode(workspaceId, mode);
    },
    [workspaceId]
  );
  return { panelMode, setPanelMode };
}

/** Narrow subscription for the workspace tab strip & active tab only. */
export function useWorkspaceTabsState(workspaceId: string | null) {
  const rawTabs = useWorkspaceLayoutStore((state) =>
    workspaceId ? (state.layouts[workspaceId]?.workspaceTabs ?? EMPTY_TABS) : EMPTY_TABS
  );
  const rawActiveTabId = useWorkspaceLayoutStore((state) =>
    workspaceId ? (state.layouts[workspaceId]?.activeWorkspaceTabId ?? null) : null
  );

  const { tabs, activeTabId, activeTab } = useMemo(
    () => resolveWorkspaceTabs({ workspaceTabs: rawTabs, activeWorkspaceTabId: rawActiveTabId }),
    [rawTabs, rawActiveTabId]
  );

  const terminals = useTerminals(workspaceId);
  const closeTerminal = useCloseTerminal();
  // Also when the tabs change: a terminal that runs always has a tab to close it by.
  useLayoutEffect(() => {
    if (workspaceId && terminals) workspaceLayoutActions.syncTerminalTabs(workspaceId, terminals);
  }, [workspaceId, terminals, rawTabs]);

  const selectTab = useCallback(
    (tabId: string) => {
      if (workspaceId) workspaceLayoutActions.selectWorkspaceTab(workspaceId, tabId);
    },
    [workspaceId]
  );
  const addNewTab = useCallback(() => {
    if (workspaceId) workspaceLayoutActions.addNewTab(workspaceId);
  }, [workspaceId]);
  const closeTab = useCallback(
    (tabId: string, nextActiveTabId?: string) => {
      if (!workspaceId) return;
      if (terminals?.some(({ id }) => id === tabId)) closeTerminal(tabId);
      workspaceLayoutActions.closeWorkspaceTab(workspaceId, tabId, { nextActiveTabId });
    },
    [workspaceId, terminals, closeTerminal]
  );
  const reorderTabs = useCallback(
    (draggedId: string, targetId: string) => {
      if (workspaceId)
        workspaceLayoutActions.reorderWorkspaceTabs(workspaceId, draggedId, targetId);
    },
    [workspaceId]
  );

  return {
    workspaceTabs: tabs,
    activeTabId,
    activeTab,
    selectTab,
    addNewTab,
    closeTab,
    reorderTabs,
  };
}

/** Narrow subscription for file selection and diff tree pinning (ChangesView / FilesView). */
export function useWorkspaceLayout(workspaceId: string | null) {
  const selectedFilePath = useWorkspaceLayoutStore((state) =>
    workspaceId
      ? (state.layouts[workspaceId]?.selectedFilePath ?? defaultLayout.selectedFilePath)
      : defaultLayout.selectedFilePath
  );
  const fileTreePinned = useWorkspaceLayoutStore((state) =>
    workspaceId
      ? (state.layouts[workspaceId]?.fileTreePinned ?? defaultLayout.fileTreePinned)
      : defaultLayout.fileTreePinned
  );

  const setSelectedFilePath = useCallback(
    (path: string | null) => {
      if (workspaceId) workspaceLayoutActions.setSelectedFilePath(workspaceId, path);
    },
    [workspaceId]
  );
  const setFileTreePinned = useCallback(
    (pinned: boolean) => {
      if (workspaceId) workspaceLayoutActions.setLayout(workspaceId, { fileTreePinned: pinned });
    },
    [workspaceId]
  );

  return {
    selectedFilePath,
    fileTreePinned,
    setSelectedFilePath,
    setFileTreePinned,
  };
}

/** Narrow subscription for expanded file paths in ChangesView (ephemeral per workspace). */
export function useExpandedDiffFiles(workspaceId: string | null) {
  const paths = useWorkspaceLayoutStore((state) =>
    workspaceId ? (state.layouts[workspaceId]?.expandedDiffFiles ?? EMPTY_PATHS) : EMPTY_PATHS
  );
  const expandedFiles = useMemo(() => new Set(paths), [paths]);

  const toggleFile = useCallback(
    (path: string) => {
      if (workspaceId) workspaceLayoutActions.toggleDiffFile(workspaceId, path);
    },
    [workspaceId]
  );
  const expandFile = useCallback(
    (path: string) => {
      if (workspaceId) workspaceLayoutActions.expandDiffFile(workspaceId, path);
    },
    [workspaceId]
  );
  const setExpandedFiles = useCallback(
    (nextPaths: string[]) => {
      if (workspaceId) workspaceLayoutActions.setExpandedDiffFiles(workspaceId, nextPaths);
    },
    [workspaceId]
  );

  return { expandedFiles, toggleFile, expandFile, setExpandedFiles };
}
