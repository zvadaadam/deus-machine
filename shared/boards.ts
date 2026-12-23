import { z } from "zod";
import { utf8ByteLength, type PastedTextKind } from "./pasted-text";

export const BOARD_BODY_LIMIT = 8000;
export const BOARD_PAGE_SIZE = 40;
export const boardPostFields = z.object({
  thread: z.number().int().positive().optional(),
  body: z.string().trim().min(1).max(BOARD_BODY_LIMIT),
});
export type BoardPostInput = z.infer<typeof boardPostFields> & { answerTo?: number };

export const boardReadOnlyReason = {
  archived: "The coordinator workspace is archived.",
  initializing: "Starting the coordinator workspace…",
  error: "The coordinator workspace could not start.",
} as const;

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

/** A row of the board list, with the workspaces its coordinator started, in the order of `BoardDetail.workspaces`. */
export interface BoardListItem extends Board {
  workspace_ids: string[];
}

export interface BoardDetail extends Board {
  project_name: string;
  /** Local modelValue strings. Older boards follow their chat until configured. */
  coordinator_model?: string;
  worker_models?: string[];
  workspaces: Record<string, { name: string; archived: boolean; model?: string }>;
  questions?: BoardQuestion[];
}

export interface BoardQuestion {
  seq: number;
  thread: number;
  title: string;
  about_workspace_id: string | null;
  created_at: string;
  answer?: Pick<BoardPost, "seq" | "delivery_refusal"> & { delivery: "waiting" | "not_delivered" };
}

export interface BoardAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
  lineCount?: number;
  textKind?: PastedTextKind;
}

export interface BoardAttachmentText {
  id: string;
  name: string;
  title: string;
  content: string;
  sizeBytes: number;
}

export const BOARD_HTML_MAX_BYTES = 2 * 1024 * 1024;
export const BOARD_TEXT_MAX_BYTES = 2 * 1024 * 1024;

export const SANDBOXED_HTML_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none';";

export const SANDBOXED_HTML_HTTP_CSP = `sandbox allow-scripts; ${SANDBOXED_HTML_CSP}`;

export function isHtmlAttachment(file: Pick<BoardAttachment, "mimeType">): boolean {
  return file.mimeType === "text/html" || file.mimeType.startsWith("text/html;");
}

export function isTextAttachment(file: Pick<BoardAttachment, "mimeType">): boolean {
  return file.mimeType === "text/plain" || file.mimeType.startsWith("text/plain;");
}

const HTML_TITLE_MAX_CHARS = 120;

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (Object.hasOwn(NAMED_HTML_ENTITIES, lower)) return NAMED_HTML_ENTITIES[lower]!;
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    return match;
  });
}

/** Extract a safe, single-line plain-text `<title>` from HTML, falling back to `fallbackName`. */
export function extractHtmlTitle(html: string, fallbackName: string): string {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return fallbackName;
  const plain = decodeHtmlEntities(match[1]!.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return fallbackName;
  if (plain.length <= HTML_TITLE_MAX_CHARS) return plain;
  return plain.slice(0, HTML_TITLE_MAX_CHARS - 1).trimEnd() + "…";
}

export const BOARD_ATTACHMENT_LIMIT = 8;
const BOARD_IMAGE_BYTES = 6 * 1024 * 1024;
// The complete base64 message and its relay envelope must fit in one socket frame.
const BOARD_POST_IMAGE_BYTES = 12 * 1024 * 1024;
const BOARD_POST_TEXT_BYTES = 6 * 1024 * 1024;

export function boardImageIssue(sizes: number[]) {
  if (sizes.length > BOARD_ATTACHMENT_LIMIT) return "Attach up to 8 images per post.";
  if (sizes.some((size) => size > BOARD_IMAGE_BYTES))
    return "Each board image must be 6 MiB or smaller.";
  if (sizes.reduce((total, size) => total + size, 0) > BOARD_POST_IMAGE_BYTES)
    return "Attach up to 12 MiB of images per post.";
  return undefined;
}

export function boardAttachmentIssue(imageSizes: number[], textSizes: number[]) {
  if (imageSizes.length + textSizes.length > BOARD_ATTACHMENT_LIMIT)
    return `Attach up to ${BOARD_ATTACHMENT_LIMIT} items per post.`;
  const imageIssue = boardImageIssue(imageSizes);
  if (imageIssue) return imageIssue;
  if (textSizes.some((size) => size > BOARD_TEXT_MAX_BYTES))
    return "Each pasted text must be 2 MiB or smaller.";
  const totalText = textSizes.reduce((total, size) => total + size, 0);
  if (totalText > BOARD_POST_TEXT_BYTES) return "Attach up to 6 MiB of pasted text per post.";
  const totalImages = imageSizes.reduce((total, size) => total + size, 0);
  if (totalImages + totalText > BOARD_POST_IMAGE_BYTES)
    return "Attachments cannot exceed 12 MiB per post.";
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

export const boardTextUpload = z.object({
  name: z.string().trim().min(1).max(255).optional(),
  content: z
    .string()
    .min(1, "Pasted text cannot be empty.")
    .refine((value) => !value.includes("\0"), "Pasted text must be valid UTF-8 text.")
    .refine(
      (value) => utf8ByteLength(value) <= BOARD_TEXT_MAX_BYTES,
      "Each pasted text must be 2 MiB or smaller."
    ),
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
  answer_to?: number | null;
  question_title?: string;
  /** Ready-to-send labels for native clients on the thread page. */
  answer_choices?: string[];
  answer_preview?: string | null;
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

/** What a board post delivered into a chat says. The second line is there because an agent answers where it is asked. */
export function boardDeliveryText(channel: string, thread: string, body: string) {
  return `From #${channel} · ${thread}\nThe person reads the board, not this chat. Answer there with post_to_board.\n\n${body}`;
}

/** Whether a chat message is a board post delivered by `boardDeliveryText`. Older ones have no second line. */
export const isBoardDeliveryText = (text: string) =>
  /^From #[^\n]+ · thread \d+[^\n]*\n(?:The person reads the board[^\n]*\n)?\n/u.test(text);
