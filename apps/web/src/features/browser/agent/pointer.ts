// Where the agent's pointer is in the page the person watches, from what Electron main says of
// its moves and presses. One pointer: a window shows one page, and any other page is not told of.

import { create } from "zustand";
import type { AppEventMap } from "@shared/events";
import { webviewManager } from "../webview-manager";

/** The pointer rests once the agent has not moved it for this long. */
export const POINTER_REST_MS = 2_000;

export interface AgentPointerState {
  tabId: string;
  /** In the page's own CSS pixels. */
  x: number;
  y: number;
  /** The last press. It keeps its own place: the pointer may have moved on. */
  press: { id: number; x: number; y: number } | null;
  resting: boolean;
}

export const useAgentPointer = create<{ pointer: AgentPointerState | null }>(() => ({
  pointer: null,
}));

let rest: ReturnType<typeof setTimeout> | undefined;

export function movePointer({ tabId, x, y, pressed }: AppEventMap["agent-browser:pointer"]): void {
  const page = webviewManager.get(tabId);
  // A move sent just before a hold began would draw over the person's inspector.
  if (!page?.isOnScreen() || page.held) return;
  const before = useAgentPointer.getState().pointer;
  const last = before?.tabId === tabId ? before.press : null;
  const press = pressed ? { id: (last?.id ?? 0) + 1, x, y } : last;
  useAgentPointer.setState({ pointer: { tabId, x, y, press, resting: false } });
  clearTimeout(rest);
  rest = setTimeout(
    () =>
      useAgentPointer.setState(({ pointer }) => ({
        pointer: pointer && { ...pointer, resting: true },
      })),
    POINTER_REST_MS
  );
}

/** The page left the screen or is held for the person: the next move starts a new showing, in place. */
export function hidePointer(tabId: string): void {
  if (useAgentPointer.getState().pointer?.tabId !== tabId) return;
  clearTimeout(rest);
  useAgentPointer.setState({ pointer: null });
}
