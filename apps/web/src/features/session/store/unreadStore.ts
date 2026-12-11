/**
 * Tracks sessions with unseen activity (agent finished while user wasn't looking).
 * Persisted to localStorage so indicators survive app restarts.
 */

import { create } from "zustand";
import { devtools, persist } from "zustand/middleware";

export const MAX_SEEN_BOARD_THREADS = 500;

interface UnreadStore {
  /** Set of session IDs with unseen activity */
  unreadSessionIds: Record<string, true>;

  seenBoards: Record<string, number>;
  seeBoard: (id: string, seq: number) => void;

  seenBoardThreads: Record<string, number>;
  /** Per-board seq floor captured on v1→v2 upgrade so already-read boards don't flood with unread dots. */
  seenBoardThreadsFloor: Record<string, number>;
  seeBoardThread: (key: string, seq: number) => void;

  /** Mark a session as having unseen activity */
  markUnread: (sessionId: string) => void;

  /** Mark a session as read (user viewed it) */
  markRead: (sessionId: string) => void;
}

function numericRecord(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object") return {};
  const result: Record<string, number> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "number" && Number.isFinite(v)) result[k] = v;
  }
  return result;
}

export function migrateUnreadStore(persistedState: unknown, version: number): Partial<UnreadStore> {
  if (!persistedState || typeof persistedState !== "object") return {};
  const state = persistedState as Record<string, unknown>;
  const seenBoards = numericRecord(state.seenBoards);
  const seenBoardThreads = numericRecord(state.seenBoardThreads);
  const existingFloor = numericRecord(state.seenBoardThreadsFloor);
  if (version < 2) {
    return {
      ...state,
      seenBoards,
      seenBoardThreads,
      seenBoardThreadsFloor: { ...seenBoards, ...existingFloor },
    };
  }
  return {
    ...state,
    seenBoards,
    seenBoardThreads,
    seenBoardThreadsFloor: existingFloor,
  };
}

export const useUnreadStore = create<UnreadStore>()(
  devtools(
    persist(
      (set) => ({
        unreadSessionIds: {},
        seenBoards: {},
        seeBoard: (id, seq) =>
          set((state) =>
            (state.seenBoards[id] ?? 0) >= seq
              ? state
              : {
                  seenBoards: { ...state.seenBoards, [id]: seq },
                }
          ),

        seenBoardThreads: {},
        seenBoardThreadsFloor: {},
        seeBoardThread: (key, seq) =>
          set((state) => {
            const current = state.seenBoardThreads ?? {};
            const stored = current[key];
            const nextSeq = stored !== undefined ? Math.max(stored, seq) : seq;
            const keys = Object.keys(current);
            if (stored !== undefined && stored >= nextSeq && keys[keys.length - 1] === key) {
              return state;
            }
            const entries = Object.entries(current).filter(([k]) => k !== key);
            const excess = entries.length + 1 - MAX_SEEN_BOARD_THREADS;
            const kept = excess > 0 ? entries.slice(excess) : entries;
            const next: Record<string, number> = {};
            for (const [k, v] of kept) next[k] = v;
            next[key] = nextSeq;
            return { seenBoardThreads: next };
          }),

        markUnread: (sessionId) =>
          set(
            (state) => ({
              unreadSessionIds: { ...state.unreadSessionIds, [sessionId]: true as const },
            }),
            false,
            "unread/markUnread"
          ),

        markRead: (sessionId) =>
          set(
            (state) => {
              if (!state.unreadSessionIds[sessionId]) return state;
              const { [sessionId]: _, ...rest } = state.unreadSessionIds;
              return { unreadSessionIds: rest };
            },
            false,
            "unread/markRead"
          ),
      }),
      {
        name: "unread-sessions-store",
        version: 2,
        migrate: migrateUnreadStore,
      }
    ),
    {
      name: "unread-sessions-store",
      enabled: import.meta.env.DEV,
    }
  )
);

export const unreadActions = {
  markUnread: (sessionId: string) => useUnreadStore.getState().markUnread(sessionId),
  markRead: (sessionId: string) => useUnreadStore.getState().markRead(sessionId),
};
