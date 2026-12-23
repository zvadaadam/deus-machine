import { useCallback, useMemo } from "react";
import {
  useWorkspaceLayoutStore,
  workspaceLayoutActions,
  defaultLayout,
  resolveWorkspaceTabs,
  type WorkspacePanelMode,
} from "../store/workspaceLayoutStore";
import { useCloseTerminal, useTerminals } from "@/features/terminal";
import { placeTerminals } from "@/features/workspace-tabs/lib/tabOperations";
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

  const terminals = useTerminals(workspaceId);
  const closeTerminal = useCloseTerminal();
  // Until the backend has said which terminals there are, their tabs are shown as they were left.
  const placedTabs = useMemo(
    () => (terminals ? placeTerminals(rawTabs, terminals) : rawTabs),
    [rawTabs, terminals]
  );
  const { tabs, activeTabId, activeTab } = useMemo(() => {
    const title = (id: string) => terminals?.find((terminal) => terminal.id === id)?.title;
    return resolveWorkspaceTabs({
      workspaceTabs: placedTabs.map((tab) =>
        tab.kind === "terminal" ? { ...tab, title: title(tab.id) } : tab
      ),
      activeWorkspaceTabId: rawActiveTabId,
    });
  }, [placedTabs, terminals, rawActiveTabId]);

  /** What the person does to the tabs, they do to the ones on screen. */
  const change = useCallback(
    (act: (workspaceId: string) => void) => {
      if (!workspaceId) return;
      const { workspaceTabs } = workspaceLayoutActions.getLayout(workspaceId);
      if (terminals)
        workspaceLayoutActions.setLayout(workspaceId, {
          workspaceTabs: placeTerminals(workspaceTabs, terminals),
        });
      act(workspaceId);
    },
    [workspaceId, terminals]
  );
  const selectTab = useCallback(
    (tabId: string) => change((id) => workspaceLayoutActions.selectWorkspaceTab(id, tabId)),
    [change]
  );
  const addNewTab = useCallback(() => change(workspaceLayoutActions.addNewTab), [change]);
  const closeTab = useCallback(
    (tabId: string, nextActiveTabId?: string) =>
      change((id) => {
        if (placedTabs.some((tab) => tab.id === tabId && tab.kind === "terminal"))
          closeTerminal({ id: tabId });
        workspaceLayoutActions.closeWorkspaceTab(id, tabId, { nextActiveTabId });
      }),
    [change, placedTabs, closeTerminal]
  );
  const reorderTabs = useCallback(
    (draggedId: string, targetId: string) =>
      change((id) => workspaceLayoutActions.reorderWorkspaceTabs(id, draggedId, targetId)),
    [change]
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
