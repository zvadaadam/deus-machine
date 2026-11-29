import { z } from "zod";

export const BOARD_PAGE_SIZE = 40;
export const boardPostFields = z.object({
  thread: z.number().int().positive().optional(),
  body: z.string().trim().min(1).max(8000),
});
export type BoardPostInput = z.infer<typeof boardPostFields>;

export const boardReadOnlyReason = { archived: "The coordinator workspace is archived." } as const;

export interface Board {
  id: string;
  name: string;
  workspace_id: string;
  coordinator_name: string;
  delivery_session_id: string | null;
  delivery_title: string | null;
  delivery_chat: number | null;
  delivery_harness: string | null;
  read_only: keyof typeof boardReadOnlyReason | null;
  last_seq: number;
  waiting: number;
}

export interface BoardDetail extends Board {
  workspaces: Record<string, { name: string; archived: boolean }>;
}

export interface BoardAttachment {
  id: string;
  name: string;
  mimeType: string;
}

export const BOARD_ATTACHMENT_LIMIT = 8;
const BOARD_IMAGE_BYTES = 6 * 1024 * 1024;
// The complete base64 message and its relay envelope must fit in one socket frame.
const BOARD_POST_IMAGE_BYTES = 12 * 1024 * 1024;
export function boardImageIssue(sizes: number[]) {
  if (sizes.length > BOARD_ATTACHMENT_LIMIT) return "Attach up to 8 images per post.";
  if (sizes.some((size) => size > BOARD_IMAGE_BYTES))
    return "Each board image must be 6 MiB or smaller.";
  if (sizes.reduce((total, size) => total + size, 0) > BOARD_POST_IMAGE_BYTES)
    return "Attach up to 12 MiB of images per post.";
  return undefined;
}

export const boardImageUpload = z.object({
  name: z.string().min(1).max(255),
  mimeType: z.enum(["image/jpeg", "image/png", "image/gif", "image/webp"]),
  data: z
    .string()
    .min(4)
    .max(4 * Math.ceil(BOARD_IMAGE_BYTES / 3), "Each board image must be 6 MiB or smaller.")
    .pipe(z.base64()),
});

export const boardEmoji = z.enum(["❤️", "👍", "👀", "✅", "🔥", "🎉"]);
export type BoardEmoji = z.infer<typeof boardEmoji>;
export interface BoardReaction {
  emoji: BoardEmoji;
  author_kind: "person" | "bot";
}

export interface BoardPost {
  attachments?: BoardAttachment[];
  reactions: BoardReaction[];
  id: string;
  seq: number;
  thread_seq: number | null;
  author_kind: "person" | "bot";
  about_workspace_id: string | null;
  body: string;
  created_at: string;
  reply_count: number;
  awaiting?: true;
  delivery_session_id: string | null;
  delivery_refusal: string | null;
  delivery_title: string | null;
  delivery_chat: number | null;
  delivery_harness: string | null;
  delivery_hidden: number | null;
}
export interface BoardThread extends BoardPost {
  last_seq: number;
  last_line: string;
  last_reply_at: string | null;
}

type BoardDelivery = "waiting" | "delivered" | "not_delivered";
export type BoardRow<T extends BoardPost = BoardPost> = T & { delivery?: BoardDelivery };
export interface BoardChannelPage {
  board: BoardDetail;
  posts: BoardRow<BoardThread>[];
}
export interface BoardThreadPage {
  root: BoardRow;
  replies: BoardRow[];
  hasEarlier: boolean;
}

export function postFileWorkspace(
  post: Pick<BoardPost, "about_workspace_id">,
  board: Pick<Board, "workspace_id">
) {
  return post.about_workspace_id ?? board.workspace_id;
}

/** A board's name as a channel: its words (letters with their marks, digits, underscores, any script) joined by hyphens. */
export function channelName(name: string) {
  // A mark counts only after a letter or digit, so an emoji's variation selector is not a word.
  const words = name.match(/(?:[\p{L}\p{N}_]\p{M}*)+/gu);
  return words ? words.join("-").toLowerCase() : name.trim();
}

/** What a board post delivered into a chat says: its channel and thread, a blank line, then the post. */
export function boardDeliveryText(channel: string, thread: string, body: string) {
  return `From #${channel} · ${thread}\n\n${body}`;
}

/** Whether a chat message is a board post delivered by `boardDeliveryText`. */
export const isBoardDeliveryText = (text: string) =>
  /^From #[^\n]+ · thread \d+[^\n]*\n\n/u.test(text);
