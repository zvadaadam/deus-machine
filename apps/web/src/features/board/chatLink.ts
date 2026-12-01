import type { Board, BoardPost } from "@shared/boards";
import { chatTabLabel } from "@/features/session/ui/tabs/types";
import { linkToWorkspace } from "@/features/workspace/lib/workspaceAddress";

export type BoardChatRecipient = Pick<
  BoardPost,
  "delivery_session_id" | "delivery_title" | "delivery_chat" | "delivery_harness"
> &
  Partial<Pick<BoardPost, "delivery_hidden">>;

export function boardChatTarget(board: Board, recipient: BoardChatRecipient, prefix = "") {
  const label =
    prefix +
    chatTabLabel({
      title: recipient.delivery_title,
      sequence: recipient.delivery_chat ?? undefined,
      agentHarness: recipient.delivery_harness ?? "",
    });
  const chat = recipient.delivery_session_id;
  if (!chat || recipient.delivery_hidden || board.read_only) {
    return { label, chat: null, href: null };
  }
  return {
    label,
    chat,
    href: linkToWorkspace({ workspaceId: board.workspace_id, sessionId: chat }),
  };
}
