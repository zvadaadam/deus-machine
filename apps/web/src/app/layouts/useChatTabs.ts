/**
 * useChatTabs — manages chat tab lifecycle with persistence across workspace switches.
 *
 * The layout saves tab order and selection. The workspace's live sessions supply the titles.
 */

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { isTextFieldFocused } from "@/shared/lib/keyboard";
import { toast } from "sonner";
import { shallow } from "zustand/shallow";
import { hashKey, useQueryClient } from "@tanstack/react-query";
import { api } from "@shared/api";
import { chatHasStarted } from "@shared/session";
import type { ThinkingLevel } from "@shared/protocol";
import {
  composerStore,
  composerTarget,
  sessionComposerActions,
} from "@/features/session/store/sessionComposerStore";
import { DEFAULT_AGENT_HARNESS } from "@shared/harnesses";
import { queryKeys } from "@/shared/api/queryKeys";
import { runtimeForQueryClient } from "@/platform/ws/runtime-client";
import { getErrorMessage } from "@shared/lib/errors";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { useCreateSession, useWorkspaceSessions } from "@/features/session/api/session.queries";
import { getAgentHarnessForModel, type AgentHarness } from "@/shared/agents";
import {
  useWorkspaceLayoutStore,
  workspaceLayoutActions,
} from "@/features/workspace/store/workspaceLayoutStore";
import { unreadActions } from "@/features/session/store/unreadStore";
import type { ChatTab, ClosedSessionTab, SessionChatTab } from "@/features/session/ui/tabs";
import { getChatTabSessionId, isSessionChatTab } from "@/features/session/ui/tabs";
import {
  arrivedTab,
  arrivedWhileAway,
  chatSequenceMapsEqual,
  createPendingTab,
  getOpenSessionIds,
  nextChatSequence,
  reconcileLive,
  resolveWorkspaceSequences,
  sessionToTab,
  type ChatTabSequenceMap,
} from "./chatTabsSync";
import {
  currentOpenChatRequest,
  openChatDone,
  useOpenChatStore,
} from "@/features/session/lib/openChat";

function createClosedTabId(sessionId: string): string {
  return `${sessionId}-${Date.now()}-${crypto.randomUUID()}`;
}

function createPlaceholderSessionTab(
  sessionId: string,
  agentHarness: AgentHarness = DEFAULT_AGENT_HARNESS,
  initialModel?: string
): SessionChatTab {
  return {
    kind: "session",
    id: `tab-${sessionId}`,
    sessionId,
    agentHarness,
    hasStarted: false,
    initialModel,
  };
}

interface UseChatTabsOptions {
  workspaceId: string;
  activeSessionId: string | null | undefined;
}

export function useChatTabs({ workspaceId, activeSessionId }: UseChatTabsOptions) {
  // Fetch all sessions for this workspace (for hydrating tab metadata)
  const { data: workspaceSessions, dataUpdatedAt: sessionsReadAt } =
    useWorkspaceSessions(workspaceId);

  const sessionMap = useMemo(
    () => new Map(workspaceSessions?.map((session) => [session.id, session])),
    [workspaceSessions]
  );

  // --- Hydrate initial state from localStorage + session data ---

  const [mainTabs, setMainTabs] = useState<ChatTab[]>(() => {
    const layout = workspaceLayoutActions.getLayout(workspaceId);
    const persistedIds = layout.chatTabSessionIds;

    if (persistedIds.length === 0) {
      return [activeSessionId ? createPlaceholderSessionTab(activeSessionId) : createPendingTab()];
    }

    return persistedIds.map((sessionId) => createPlaceholderSessionTab(sessionId));
  });

  const [activeMainTabId, setActiveMainTabId] = useState<string>(() => {
    const layout = workspaceLayoutActions.getLayout(workspaceId);
    if (layout.activeChatTabSessionId) {
      return `tab-${layout.activeChatTabSessionId}`;
    }
    return activeSessionId ? `tab-${activeSessionId}` : "tab-default";
  });

  const [closedTabs, setClosedTabs] = useState<ClosedSessionTab[]>([]);
  const [tabSequences, setTabSequences] = useState<ChatTabSequenceMap>(() => ({
    ...workspaceLayoutActions.getLayout(workspaceId).chatTabSequences,
  }));
  const [focusActiveTabKey, setFocusActiveTabKey] = useState(0);

  const createSessionMutation = useCreateSession();

  // --- Patch default tab when workspace init completes ---
  // When a workspace transitions from initializing → ready, activeSessionId
  // goes from null to a UUID. Update the placeholder "tab-default" in-place
  // so ChatArea can render SessionPanel without a full remount.
  const prevActiveSessionIdRef = useRef(activeSessionId);
  useEffect(() => {
    const prev = prevActiveSessionIdRef.current;
    prevActiveSessionIdRef.current = activeSessionId;

    // Only act when transitioning from null/undefined → real session ID
    if (prev || !activeSessionId) return;

    setMainTabs((tabs) => {
      const defaultIdx = tabs.findIndex((t) => t.id === "tab-default");
      if (defaultIdx === -1) return tabs;

      const updated = [...tabs];
      updated[defaultIdx] = {
        ...updated[defaultIdx],
        kind: "session",
        id: `tab-${activeSessionId}`,
        sessionId: activeSessionId,
      };
      return updated;
    });

    setActiveMainTabId((prev) => (prev === "tab-default" ? `tab-${activeSessionId}` : prev));
  }, [activeSessionId]);

  // --- Hydrate tabs with real session data when sessions load ---

  // A chat request must wait for the hydrated tabs and their active tab to commit together.
  const [hydrated, setHydrated] = useState(false);
  /** The closed tabs, open tabs, and unified sequence map as of this render. */
  const closedNow = useRef(closedTabs);
  const mainTabsRef = useRef(mainTabs);
  const sequencesRef = useRef(tabSequences);
  useEffect(() => {
    closedNow.current = closedTabs;
  }, [closedTabs]);
  useEffect(() => {
    mainTabsRef.current = mainTabs;
  }, [mainTabs]);
  const commitSequences = useCallback((next: ChatTabSequenceMap) => {
    if (chatSequenceMapsEqual(sequencesRef.current, next)) return;
    sequencesRef.current = next;
    setTabSequences(next);
  }, []);
  /** Chats the live list has shown: one gone from it since was put away (or deleted). */
  const seen = useRef(new Set<string>());
  useEffect(() => {
    if (!workspaceSessions) return;
    if (hydrated) {
      // Functional updates over the state as it is, so they compose with any other
      // update in the same render (the first chat replacing the placeholder).
      const before = seen.current;
      seen.current = new Set(workspaceSessions.map((s) => s.id));
      const openNow = mainTabsRef.current;
      const nextSequences = resolveWorkspaceSequences(
        workspaceSessions,
        openNow.filter(isSessionChatTab).map((tab) => tab.sessionId),
        sequencesRef.current,
        [...openNow, ...closedNow.current]
      );
      commitSequences(nextSequences);
      setClosedTabs(
        (closed) =>
          reconcileLive({ tabs: [], closed }, workspaceSessions, before, nextSequences).closed
      );
      setMainTabs((tabs) => {
        // The closed list matters: a chat opened with "+" and closed before a push lists it is an arrival.
        const next = reconcileLive(
          { tabs, closed: closedNow.current },
          workspaceSessions,
          before,
          nextSequences
        ).tabs;
        if (next !== tabs)
          setActiveMainTabId((active) =>
            next.some((t) => t.id === active) ? active : (next.at(-1)?.id ?? "tab-default")
          );
        return next;
      });
      return;
    }
    setHydrated(true);
    seen.current = new Set(workspaceSessions.map((s) => s.id));
    const layout = workspaceLayoutActions.getLayout(workspaceId);
    const known = layout.knownChatSessionIds;
    const initialOpenIds = mainTabsRef.current
      .filter(isSessionChatTab)
      .map((tab) => tab.sessionId)
      .filter((id) => sessionMap.has(id));
    const preferredOrderIds =
      initialOpenIds.length > 0
        ? initialOpenIds
        : activeSessionId && sessionMap.has(activeSessionId)
          ? [activeSessionId]
          : [];
    const nextSequences = resolveWorkspaceSequences(
      workspaceSessions,
      preferredOrderIds,
      sequencesRef.current
    );
    commitSequences(nextSequences);

    setMainTabs((prev) => {
      // Filter out orphaned session IDs (deleted from DB)
      const validTabs = prev.filter(
        (tab) => !isSessionChatTab(tab) || sessionMap.has(tab.sessionId)
      );

      let hydratedTabs: ChatTab[];
      if (validTabs.length === 0) {
        // All persisted sessions are gone — fall back to active session
        const fallbackId = activeSessionId;
        const fallbackSession = fallbackId ? sessionMap.get(fallbackId) : undefined;
        const tab =
          fallbackSession && fallbackId
            ? sessionToTab(fallbackSession, nextSequences[fallbackId]?.sequence ?? 1)
            : fallbackId
              ? createPlaceholderSessionTab(fallbackId)
              : createPendingTab();
        setActiveMainTabId(tab.id);
        hydratedTabs = [tab];
      } else {
        // Hydrate each placeholder with real session data using the unified sequence table
        hydratedTabs = validTabs.map((t) => {
          if (!isSessionChatTab(t)) return t;
          const session = sessionMap.get(t.sessionId)!;
          return sessionToTab(session, nextSequences[session.id]?.sequence ?? 1);
        });
      }

      // Chats that arrived while the workspace was not on screen become tabs too.
      for (const session of arrivedWhileAway(
        workspaceSessions,
        getOpenSessionIds(hydratedTabs),
        known
      ))
        hydratedTabs.push(arrivedTab(hydratedTabs, session, nextSequences));

      // Fix active tab if it was orphaned
      setActiveMainTabId((prevActive) => {
        if (hydratedTabs.some((t) => t.id === prevActive)) return prevActive;
        return hydratedTabs[0]?.id ?? "tab-default";
      });

      return hydratedTabs;
    });
  }, [workspaceSessions, sessionMap, activeSessionId, workspaceId, hydrated, commitSequences]);

  // --- A request to show one chat (openChat), taken when mounted or already mounted ---

  const requested = useOpenChatStore((state) => state.requested[workspaceId]);
  const tabs = useMemo(() => {
    const named = mainTabs.map((tab) => {
      const session = isSessionChatTab(tab) ? sessionMap.get(tab.sessionId) : undefined;
      const title = session?.title;
      const botId = session?.bot_id;
      return title || botId ? { ...tab, ...(title && { title }), ...(botId && { botId }) } : tab;
    });
    return shallow(named, mainTabs) ? mainTabs : named;
  }, [mainTabs, sessionMap]);
  const resolvedActiveTabId =
    hydrated && !tabs.some((tab) => tab.id === activeMainTabId)
      ? (tabs[0]?.id ?? activeMainTabId)
      : activeMainTabId;
  const activeTab = tabs.find((tab) => tab.id === resolvedActiveTabId);
  const activeTabSessionId = getChatTabSessionId(activeTab);
  useEffect(() => {
    if (!requested || !hydrated || !workspaceSessions) return;
    if (currentOpenChatRequest(workspaceId) !== requested) {
      openChatDone(workspaceId, requested.id);
      return;
    }
    const session = sessionMap.get(requested.sessionId);
    // A target not in the list waits for a list read from the host since the
    // request (a cached one can predate the chat), and is dropped only if absent then.
    if (!session) {
      if (sessionsReadAt > requested.at) openChatDone(workspaceId, requested.id);
      return;
    }
    const target = requested.sessionId;
    // The address follows published tabs. Acknowledge only after React committed the target.
    if (activeTabSessionId === target) {
      openChatDone(workspaceId, requested.id);
      return;
    }

    const nextSequences = resolveWorkspaceSequences(
      workspaceSessions,
      mainTabsRef.current.filter(isSessionChatTab).map((tab) => tab.sessionId),
      sequencesRef.current,
      [...mainTabsRef.current, ...closedNow.current]
    );
    commitSequences(nextSequences);
    setMainTabs((tabs) =>
      tabs.some((t) => isSessionChatTab(t) && t.sessionId === target)
        ? tabs
        : [...tabs, arrivedTab(tabs, session, nextSequences)]
    );
    setClosedTabs((closed) => closed.filter((c) => c.sessionId !== target));
    setActiveMainTabId(`tab-${target}`);
  }, [
    requested,
    sessionMap,
    workspaceSessions,
    sessionsReadAt,
    workspaceId,
    hydrated,
    activeTabSessionId,
    commitSequences,
  ]);

  const shownSessionId = activeTabSessionId ?? activeSessionId ?? null;
  const openIds = useMemo(
    () => mainTabs.filter(isSessionChatTab).map((tab) => tab.sessionId),
    [mainTabs]
  );
  const cache = useQueryClient();
  const runtime = runtimeForQueryClient(cache);
  const detailKey = hashKey(openIds);
  useEffect(() => {
    if (!runtime) return;
    const releases = openIds.map((sessionId) =>
      runtime.retainQuery(api.session.name, { sessionId }, queryKeys.sessions.detail(sessionId))
    );
    return () => releases.forEach((release) => release());
    // A tab's label can change while its session stays open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtime, detailKey]);

  useEffect(() => {
    // A route's layout effect can request a chat after this render, before this effect runs.
    if (!hydrated || currentOpenChatRequest(workspaceId)) return;
    if (shownSessionId) unreadActions.markRead(shownSessionId);
    const knownIds = [...seen.current];
    const currentSequences = sequencesRef.current;
    const saved = useWorkspaceLayoutStore.getState().layouts[workspaceId];
    // React can replay a restore with a new tab array while the address change is pending.
    if (
      saved?.activeChatTabSessionId === shownSessionId &&
      shallow(saved.chatTabSessionIds, openIds) &&
      shallow(saved.knownChatSessionIds, knownIds) &&
      chatSequenceMapsEqual(saved.chatTabSequences ?? {}, currentSequences)
    )
      return;
    workspaceLayoutActions.setChatTabState(
      workspaceId,
      openIds,
      shownSessionId,
      knownIds,
      currentSequences
    );
  }, [openIds, shownSessionId, workspaceId, requested, hydrated, tabSequences]);

  // --- Tab handlers ---

  const handleTabChange = useCallback(
    (tabId: string) => {
      const pending = useOpenChatStore.getState().requested[workspaceId];
      if (pending) openChatDone(workspaceId, pending.id);
      setActiveMainTabId(tabId);
    },
    [workspaceId]
  );

  const handleTabClose = useCallback(
    (tabId: string) => {
      if (mainTabs.length <= 1) return;

      const currentIndex = mainTabs.findIndex((tab) => tab.id === tabId);
      const closingTab = currentIndex === -1 ? undefined : mainTabs[currentIndex];
      if (!closingTab) return;

      const remainingTabs = mainTabs.filter((tab) => tab.id !== tabId);
      const openSessionIds = getOpenSessionIds(remainingTabs);

      setMainTabs((prev) => {
        if (prev.length <= 1) return prev;
        const next = prev.filter((tab) => tab.id !== tabId);
        return next.length === prev.length ? prev : next;
      });

      if (isSessionChatTab(closingTab)) {
        const entry: ClosedSessionTab = {
          ...closingTab,
          id: createClosedTabId(closingTab.sessionId),
          closedAt: Date.now(),
        };
        setClosedTabs((prev) => [
          entry,
          ...prev.filter(
            (closedTab) =>
              closedTab.sessionId !== closingTab.sessionId &&
              !openSessionIds.has(closedTab.sessionId)
          ),
        ]);
      }

      if (remainingTabs.length > 0) {
        const targetIndex = currentIndex > 0 ? currentIndex - 1 : 0;
        const nextActiveId = remainingTabs[targetIndex].id;
        setActiveMainTabId((prevActive) => (prevActive === tabId ? nextActiveId : prevActive));
      }
      setFocusActiveTabKey((prevKey) => prevKey + 1);
    },
    [mainTabs]
  );

  const handleTabAdd = useCallback(
    async (initialModel?: string, thinkingLevel?: ThinkingLevel) => {
      // A bot's home is one conversation (the backend refuses a second chat): Cmd+T does nothing.
      if (workspaceSessions?.[0]?.workspace_kind === "home") return;
      // Web-direct has no session-create path yet (the mutate lane needs the
      // Mac backend; agnt-side creation is a follow-up) — every entry point
      // funnels through here (+ button, Cmd+T, open-in-new-tab), so one guard
      // keeps them all honest instead of rejecting after the fact.
      if (isCloudDirectWebMode()) {
        toast.error("New chats are started from the desktop app for now");
        return;
      }
      try {
        const drafts = composerStore(cache);
        const newSession = await createSessionMutation.mutateAsync(workspaceId);
        if (initialModel && thinkingLevel !== undefined) {
          sessionComposerActions.pickModel(
            composerTarget(newSession.id, drafts),
            initialModel,
            thinkingLevel
          );
        }
        const agentHarness = initialModel
          ? getAgentHarnessForModel(initialModel)
          : DEFAULT_AGENT_HARNESS;
        const newTab = createPlaceholderSessionTab(newSession.id, agentHarness, initialModel);
        // The live list may have added it already: one tab, with the person's choice.
        setMainTabs((prevTabs) =>
          prevTabs.some((t) => t.id === newTab.id)
            ? prevTabs.map((t) =>
                t.id === newTab.id && !t.hasStarted ? { ...t, agentHarness, initialModel } : t
              )
            : [...prevTabs, newTab]
        );
        setActiveMainTabId(newTab.id);
      } catch (error) {
        console.error("[useChatTabs] Failed to create new session:", error);
        toast.error(getErrorMessage(error));
      }
    },
    [workspaceId, workspaceSessions, createSessionMutation, cache]
  );

  const handleTabRestore = useCallback(
    (closedTab: ClosedSessionTab) => {
      const newId = `tab-${closedTab.sessionId}`;
      const { sequence, agentHarness } = closedTab;

      const restoredTab: SessionChatTab = {
        kind: "session",
        id: newId,
        sessionId: closedTab.sessionId,
        sequence,
        agentHarness,
        hasStarted: closedTab.hasStarted,
        initialModel: closedTab.initialModel,
      };

      const preferred =
        sequencesRef.current[closedTab.sessionId]?.harness === agentHarness
          ? sequencesRef.current[closedTab.sessionId].sequence
          : (sequence ?? 1);
      const resolvedSequence = restoredTab.hasStarted
        ? nextChatSequence(
            mainTabsRef.current,
            agentHarness,
            preferred,
            sequencesRef.current,
            closedTab.sessionId
          )
        : undefined;
      if (restoredTab.hasStarted && resolvedSequence !== undefined) {
        commitSequences({
          ...sequencesRef.current,
          [closedTab.sessionId]: { harness: agentHarness, sequence: resolvedSequence },
        });
      }

      setMainTabs((prev) => {
        // Don't add duplicate if session is already open in a tab
        if (prev.some((tab) => isSessionChatTab(tab) && tab.sessionId === closedTab.sessionId)) {
          return prev;
        }
        return [
          ...prev,
          restoredTab.hasStarted
            ? {
                ...restoredTab,
                sequence: nextChatSequence(
                  prev,
                  agentHarness,
                  resolvedSequence ?? preferred,
                  sequencesRef.current,
                  closedTab.sessionId
                ),
              }
            : restoredTab,
        ];
      });
      setActiveMainTabId(newId);
      setClosedTabs((prev) => prev.filter((ct) => ct.sessionId !== closedTab.sessionId));
    },
    [commitSequences]
  );

  const updateChatTabAgentHarness = useCallback((tabId: string, nextAgentHarness: AgentHarness) => {
    setMainTabs((prevTabs) => {
      const tabIndex = prevTabs.findIndex((tab) => tab.id === tabId);
      if (tabIndex === -1) return prevTabs;

      const tab = prevTabs[tabIndex];
      if (tab.agentHarness === nextAgentHarness) return prevTabs;

      // Harness lock: once a session has messages, its harness is bound to a
      // specific SDK process (enforced server-side in handleSendMessage).
      // Ignore local harness changes on started tabs — otherwise the UI drifts
      // from the persisted session and the next send will be rejected anyway.
      if (tab.hasStarted) return prevTabs;

      const updatedTabs = [...prevTabs];
      updatedTabs[tabIndex] = {
        ...tab,
        agentHarness: nextAgentHarness,
        hasStarted: false,
      };
      return updatedTabs;
    });
  }, []);

  const markChatTabStarted = useCallback(
    (tabId: string) => {
      const currentTab = mainTabsRef.current.find((tab) => tab.id === tabId);
      let assignedSequence: number | undefined;
      if (currentTab && !currentTab.hasStarted && isSessionChatTab(currentTab)) {
        assignedSequence = nextChatSequence(
          mainTabsRef.current,
          currentTab.agentHarness,
          1,
          sequencesRef.current,
          currentTab.sessionId
        );
        commitSequences({
          ...sequencesRef.current,
          [currentTab.sessionId]: {
            harness: currentTab.agentHarness,
            sequence: assignedSequence,
          },
        });
      }
      setMainTabs((prevTabs) => {
        const tabIndex = prevTabs.findIndex((tab) => tab.id === tabId);
        if (tabIndex === -1) return prevTabs;

        const tab = prevTabs[tabIndex];
        if (tab.hasStarted) return prevTabs;

        const sessionId = isSessionChatTab(tab) ? tab.sessionId : undefined;
        const sequence =
          assignedSequence ??
          nextChatSequence(prevTabs, tab.agentHarness, 1, sequencesRef.current, sessionId);
        const updatedTabs = [...prevTabs];
        updatedTabs[tabIndex] = {
          ...tab,
          sequence,
          hasStarted: true,
          initialModel: undefined,
        };
        return updatedTabs;
      });
    },
    [commitSequences]
  );

  const handleTabReorder = useCallback((activeId: string, overId: string) => {
    if (activeId === overId) return;
    setMainTabs((prev) => {
      const oldIndex = prev.findIndex((tab) => tab.id === activeId);
      const newIndex = prev.findIndex((tab) => tab.id === overId);
      if (oldIndex === -1 || newIndex === -1) return prev;
      const next = [...prev];
      const [moved] = next.splice(oldIndex, 1);
      next.splice(newIndex, 0, moved);
      return next;
    });
  }, []);

  // --- Derived state ---

  const openSessionIds = useMemo(() => getOpenSessionIds(mainTabs), [mainTabs]);
  const restorableClosedTabs = useMemo(() => {
    const sessions = workspaceSessions ?? [];
    const sequences = resolveWorkspaceSequences(sessions, openIds, tabSequences, [
      ...mainTabs,
      ...closedTabs,
    ]);
    const order = new Map(closedTabs.map((tab, index) => [tab.sessionId, index]));
    return sessions
      .filter((session) => !openSessionIds.has(session.id))
      .sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size))
      .map((session) => {
        const closed = closedTabs[order.get(session.id) ?? closedTabs.length];
        const assigned = sequences[session.id]?.sequence;
        const tab =
          closed &&
          (!chatHasStarted(session) ||
            (closed.hasStarted && closed.agentHarness === session.agent_harness))
            ? { ...closed, ...(assigned !== undefined ? { sequence: assigned } : {}) }
            : { ...sessionToTab(session, assigned ?? 1), closedAt: 0 };
        return { ...tab, title: session.title };
      });
  }, [workspaceSessions, openIds, tabSequences, mainTabs, openSessionIds, closedTabs]);

  // --- Keyboard shortcuts ---

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      const isModKey = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();

      // Cmd+Shift+T — restore last closed tab (check before Cmd+T)
      if (isModKey && e.shiftKey && key === "t") {
        const latestClosedTab = restorableClosedTabs[0];
        if (!latestClosedTab) return;
        e.preventDefault();
        handleTabRestore(latestClosedTab);
        return;
      }

      // Cmd+T — new chat tab
      if (isModKey && key === "t") {
        if (isTextFieldFocused()) return;

        e.preventDefault();
        handleTabAdd();
        return;
      }

      // Cmd+W — close active chat tab when multiple tabs are open
      if (isModKey && !e.shiftKey && key === "w") {
        if (mainTabs.length <= 1 || !resolvedActiveTabId) return;
        if (isTextFieldFocused()) return;
        // Do not close a chat tab while focus is inside the workspace tabs/content pane.
        if (document.activeElement?.closest('[data-slot="workspace-content-pane"]')) return;
        e.preventDefault();
        handleTabClose(resolvedActiveTabId);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    resolvedActiveTabId,
    handleTabAdd,
    handleTabClose,
    handleTabRestore,
    mainTabs.length,
    restorableClosedTabs,
  ]);

  return {
    tabs,
    activeTabId: resolvedActiveTabId,
    activeTab,
    shownSessionId,
    closedTabs: restorableClosedTabs,
    focusActiveTabKey,
    handleTabChange,
    handleTabClose,
    handleTabAdd,
    handleTabReorder,
    handleTabRestore,
    updateChatTabAgentHarness,
    markChatTabStarted,
  };
}
