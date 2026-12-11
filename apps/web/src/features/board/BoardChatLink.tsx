import type { Board } from "@shared/boards";
import { boardChatTarget, openChatOnPlainClick, type BoardChatRecipient } from "./chatLink";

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
      onClick={(event) => openChatOnPlainClick(event, board.workspace_id, chat)}
    >
      {label}
    </a>
  );
}
