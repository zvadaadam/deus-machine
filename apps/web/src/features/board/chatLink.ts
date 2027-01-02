import type { MouseEvent } from "react";
import type { Board } from "@shared/boards";
import { openChat } from "@/features/session/lib/openChat";
import { showWorkspace } from "@/features/workspace/lib/openWorkspace";

/** The chat the board's posts go to, which its workspace may not have on screen. Without one, the workspace. */
export function openCoordinator(board: Board) {
  const chat = board.delivery_session_id;
  if (chat && !board.read_only) openChat(board.workspace_id, chat);
  else showWorkspace(board.workspace_id);
}

/** For a link that opens inside Deus. A click with a modifier or another button stays the browser's. */
export const onPlainClick = (open: () => void) => (event: MouseEvent<HTMLAnchorElement>) => {
  if (event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  event.preventDefault();
  open();
};
