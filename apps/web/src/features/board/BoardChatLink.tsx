import type { Board } from "@shared/boards";
import { openChat } from "@/features/session/lib/openChat";
import { boardChatTarget, type BoardChatRecipient } from "./chatLink";

/** The coordinator chat a board or a post delivers to, named as its tab is, opening it while it is open. */
export function BoardChatLink({
  board,
  recipient,
  prefix = "",
}: {
  board: Board;
  recipient: BoardChatRecipient;
  prefix?: string;
}) {
  const { label, chat, href } = boardChatTarget(board, recipient, prefix);
  if (!chat || !href) return label;
  return (
    <a
      href={href}
      className="hover:text-foreground hover:underline"
      onClick={(event) => {
        if (event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
          return;
        event.preventDefault();
        openChat(board.workspace_id, chat);
      }}
    >
      {label}
    </a>
  );
}
