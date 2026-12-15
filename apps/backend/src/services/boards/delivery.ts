import {
  boardDeliveryText,
  boardReadOnlyReason,
  channelName,
  type BoardPost,
  type BoardPostInput,
  type BoardRow,
} from "@shared/boards";
import {
  PASTE_INLINE_MAX_BYTES,
  buildPastedTextPreview,
  formatMarkdownCodeBlock,
  formatPastedTextStats,
  markdownLangForKind,
} from "@shared/pasted-text";
import { getWorkspaceForMiddleware, receivedUserTurns } from "../../db";
import { getDatabase } from "../../lib/database";
import { ConflictError } from "../../lib/errors";
import { computeWorkspacePath } from "../../middleware/workspace-loader";
import { isSendPending, sendOrQueue } from "../agent/queue";
import { continuedPermissionMode, continuedSettings } from "../agent/turn-settings";
import { requireUnusedTurn } from "../agent/turns";
import { materializePasteFile } from "../pasted-text";
import { invalidate, onInvalidate } from "../query-engine";
import type { PartInput } from "@shared/protocol-types";
import {
  attachmentImageParts,
  attachmentTextContents,
  withAttachments,
  type BoardImageUpload,
  type BoardTextUpload,
  type LoadedBoardTextAttachment,
} from "./attachments";
import * as store from "./store";

const readingImages = new Set<string>();

onInvalidate((resources, ctx) => {
  if (ctx?.sessionIds?.length) {
    if (resources.some((r) => r === "queuedMessages" || r === "session" || r === "sessions")) {
      const boardIds = store.boardsForDeliveryChats(ctx.sessionIds);
      if (boardIds.length) invalidate(["boards", "boardChannel", "boardThread"], { boardIds });
    }
  } else if (resources.includes("workspaces") || resources.includes("sessions")) {
    invalidate(["boards", "boardChannel", "boardThread"]);
  }
});

export function undeliveredStatus(post: Pick<BoardPost, "id" | "delivery_session_id">) {
  return readingImages.has(post.id) ||
    (post.delivery_session_id && isSendPending(post.delivery_session_id, post.id))
    ? "waiting"
    : "not_delivered";
}

/** Read the exact initial echoes for this page in one query, even across a change of recipient. */
export function withReceipts<T extends BoardPost>(posts: T[]): BoardRow<T>[] {
  const received = receivedUserTurns(
    getDatabase(),
    posts.flatMap((post) =>
      post.author_kind === "person" && post.delivery_session_id
        ? [{ sessionId: post.delivery_session_id, turnId: post.id }]
        : []
    )
  );
  return posts.map((post) => {
    if (post.author_kind !== "person") return post;
    return {
      ...post,
      delivery: received.has(post.id) ? "delivered" : undeliveredStatus(post),
    };
  });
}

async function formatDeliveredTextAttachment(
  item: LoadedBoardTextAttachment,
  workspacePath: string | undefined
): Promise<string> {
  const stats = formatPastedTextStats(item.lineCount, item.sizeBytes);
  const lang = markdownLangForKind(item.textKind);
  if (item.sizeBytes <= PASTE_INLINE_MAX_BYTES) {
    return (
      `**Pasted ${item.textKind}: ${item.name}** (${stats})\n` +
      formatMarkdownCodeBlock(item.content, lang)
    );
  }
  const relPath = await materializePasteFile(workspacePath, item.content, {
    title: item.name,
    kind: item.textKind,
  });
  const { preview, truncated } = buildPastedTextPreview(item.content);
  if (relPath) {
    const body = truncated ? `${preview}\n… (truncated; read full file at ${relPath})` : preview;
    return (
      `**Pasted ${item.textKind}: ${item.name}** (${stats}) — saved to \`${relPath}\` (read this file for the full content)\n` +
      `Preview (first 15 lines):\n` +
      formatMarkdownCodeBlock(body, lang)
    );
  }
  const body = truncated
    ? `${preview}\n… (truncated; call read_board with attachment "${item.id}" to read the full content)`
    : preview;
  return (
    `**Pasted ${item.textKind}: ${item.name}** (${stats}, attachment \`${item.id}\`) — call \`read_board\` with \`attachment: "${item.id}"\` for the full content\n` +
    `Preview (first 15 lines):\n` +
    formatMarkdownCodeBlock(body, lang)
  );
}

async function deliver(boardId: string, post: BoardPost, retry = false) {
  if (readingImages.has(post.id)) return { seq: post.seq };

  let recipient = post.delivery_session_id;
  if (post.attachments?.length) readingImages.add(post.id);
  try {
    let images: PartInput[] = [];
    let textAttachments: LoadedBoardTextAttachment[] = [];
    if (post.attachments?.length) {
      [images, textAttachments] = await Promise.all([
        attachmentImageParts(post.attachments),
        attachmentTextContents(post.attachments),
      ]);
    }
    const board = store.getBoard(boardId);
    // We record the recipient before every send, so only the last attempted chat can have this post's turn.
    // Refuse a used turn there before a retry can select a replacement.
    if (retry && recipient) requireUnusedTurn(recipient, post.id);
    recipient = null;
    recipient = store.selectAndRecordDeliveryChat(board);
    store.recordDelivery(boardId, post.seq, recipient, null);
    const permissionMode = continuedPermissionMode(recipient);
    if (permissionMode === "plan")
      throw new ConflictError(
        "The coordinator chat is in Plan mode, so it can read but not answer on the board. Turn Plan off there with /plan, send a message in the chat, then choose Send again."
      );
    const target = post.answer_to ?? post.thread_seq;
    const context = target && store.getPost(boardId, target);
    const excerpt = context && context.body.replace(/\s+/gu, " ").slice(0, 72).trimEnd();
    const question = post.answer_to ? ` · answer to #${post.answer_to}` : "";
    const thread = `thread ${post.thread_seq ?? post.seq}${question}${excerpt ? ` “${excerpt}”` : ""}`;
    let deliveredBody = post.body;
    if (textAttachments.length > 0) {
      const workspace = getWorkspaceForMiddleware(getDatabase(), board.workspace_id);
      const cwd =
        workspace && workspace.kind !== "cloud" ? computeWorkspacePath(workspace) : undefined;
      const sections = await Promise.all(
        textAttachments.map((item) => formatDeliveredTextAttachment(item, cwd))
      );
      deliveredBody = [post.body.trim(), ...sections].filter(Boolean).join("\n\n");
    }
    const text = boardDeliveryText(channelName(board.name), thread, deliveredBody);
    const content = images.length
      ? JSON.stringify([{ type: "text", text }, ...images] satisfies PartInput[])
      : text;
    await sendOrQueue({
      sessionId: recipient,
      turnId: post.id,
      preserveTurnId: true,
      content,
      ...continuedSettings(recipient),
      permissionMode,
    });
  } catch (error) {
    store.recordDelivery(
      boardId,
      post.seq,
      recipient,
      error instanceof Error ? error.message : "The chat could not receive this post."
    );
  } finally {
    readingImages.delete(post.id);
  }
  invalidate(["boards", "boardChannel", "boardThread"], { boardIds: [boardId] });
  return { seq: post.seq };
}

function deliverSavedPost(boardId: string, { post, created }: ReturnType<typeof store.savePost>) {
  if (created)
    void deliver(boardId, post).catch((error) =>
      console.error("[Boards] Could not record delivery", error)
    );
  return { seq: post.seq };
}

export function postBoardMessage(boardId: string, postId: string, input: BoardPostInput) {
  return deliverSavedPost(boardId, store.savePost(boardId, input, { kind: "person", postId }));
}

export async function postBoardAttachments(
  boardId: string,
  postId: string,
  input: BoardPostInput,
  attachments: { images?: BoardImageUpload[]; texts?: BoardTextUpload[] }
) {
  const saved = await withAttachments(attachments, (files) =>
    store.savePost(boardId, input, { kind: "person", postId }, files)
  );
  return deliverSavedPost(boardId, saved);
}

export async function retryBoardMessage(boardId: string, seq: number) {
  const board = store.getBoard(boardId);
  if (board.read_only) throw new ConflictError(boardReadOnlyReason[board.read_only]);
  const post = store.getPost(boardId, seq);
  if (post.author_kind !== "person")
    throw new ConflictError("Only the person’s posts can be sent again.");
  if (withReceipts([post])[0]?.delivery === "not_delivered") return deliver(boardId, post, true);
  return { seq };
}
