import type { Board } from "@shared/boards";
import { boardChatTarget, openChatOnPlainClick, type BoardChatRecipient } from "./chatLink";

/** The coordinator chat a board or a post delivers to, named as its tab is, opening it while it is open. */
export function BoardChatLink({
  board,
  recipient,
}: {
  board: Board;
  recipient: BoardChatRecipient;
}) {
  const { label, chat, href } = boardChatTarget(board, recipient);
  if (!chat || !href) return label;
  return (
    <a
      href={href}
      className="hover:text-foreground block truncate hover:underline pointer-coarse:leading-11"
      onClick={(event) => openChatOnPlainClick(event, board.workspace_id, chat)}
    >
      {label}
    </a>
  );
}
