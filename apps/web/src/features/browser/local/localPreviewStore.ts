/**
 * Ephemeral UI handoff store for remote localhost previews (relayed web & mobile).
 *
 * Server state (detected local servers, active preview grants) lives exclusively
 * in TanStack Query (`useLocalServers`, `useLocalPreviews`). This store only
 * coordinates in-memory navigation requests from chat links / New Tab / live
 * `BrowserShow` events into `RemoteLocalPreviewPanel` and `MobileLayout`.
 */

import { create } from "zustand";

export interface LocalPreviewRequest {
  requestId: string;
  workspaceId: string;
  port: number;
  rest: string;
  title?: string;
  /** True for explicit user clicks (chat links, Open buttons); false for background BrowserShow handoffs. */
  focusTab: boolean;
}

export interface LocalPreviewChatAddress {
  port: number;
  rest: string;
  title?: string;
}

interface LocalPreviewStore {
  /** Per-workspace pending navigation request until that workspace's preview panel consumes it. */
  pendingByWorkspace: Record<string, LocalPreviewRequest>;
  /** Per-workspace path/query/fragment requested from chat until the user picks another port manually. */
  fromChat: Record<string, LocalPreviewChatAddress>;
  /** Per-workspace indicator that the agent sent a live BrowserShow the user hasn't viewed yet. */
  unseenByWorkspace: Record<string, boolean>;
}

export const useLocalPreviewStore = create<LocalPreviewStore>()(() => ({
  pendingByWorkspace: {},
  fromChat: {},
  unseenByWorkspace: {},
}));

export const localPreviewActions = {
  /** Direct this workspace's remote local preview to `port` + `rest`. */
  show(
    workspaceId: string,
    port: number,
    rest: string,
    options?: { title?: string; focusTab?: boolean }
  ): void {
    const focusTab = options?.focusTab ?? true;
    useLocalPreviewStore.setState((state) => ({
      pendingByWorkspace: {
        ...state.pendingByWorkspace,
        [workspaceId]: {
          requestId: crypto.randomUUID(),
          workspaceId,
          port,
          rest,
          title: options?.title,
          focusTab,
        },
      },
      fromChat: {
        ...state.fromChat,
        [workspaceId]: { port, rest, ...(options?.title ? { title: options.title } : {}) },
      },
      unseenByWorkspace: focusTab
        ? clearKey(state.unseenByWorkspace, workspaceId)
        : { ...state.unseenByWorkspace, [workspaceId]: true },
    }));
  },

  /** Acknowledge that `workspaceId`'s preview panel consumed `requestId`. */
  taken(workspaceId: string, requestId: string): void {
    useLocalPreviewStore.setState((state) =>
      state.pendingByWorkspace[workspaceId]?.requestId === requestId
        ? { pendingByWorkspace: clearKey(state.pendingByWorkspace, workspaceId) }
        : state
    );
  },

  /** Clear any saved chat path once the user manually chooses a port in the panel. */
  portChosen(workspaceId: string): void {
    useLocalPreviewStore.setState((state) => {
      if (!(workspaceId in state.fromChat)) return state;
      return { fromChat: clearKey(state.fromChat, workspaceId) };
    });
  },

  /** Mark this workspace's remote preview as viewed (clears mobile/tab unseen badge). */
  markSeen(workspaceId: string): void {
    useLocalPreviewStore.setState((state) => {
      if (!state.unseenByWorkspace[workspaceId]) return state;
      return { unseenByWorkspace: clearKey(state.unseenByWorkspace, workspaceId) };
    });
  },

  /** Reset store state (for tests). */
  reset(): void {
    useLocalPreviewStore.setState({
      pendingByWorkspace: {},
      fromChat: {},
      unseenByWorkspace: {},
    });
  },
};

function clearKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}
