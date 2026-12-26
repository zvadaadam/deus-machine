import {
  boardDeliveryText,
  boardReadOnlyReason,
  channelName,
  type BoardAttachment,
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

/**
 * The newest attempt to send each post. Until the chat has the post, only `preparing` says it is not lost.
 * A stopped attempt can settle after its retry began, so an attempt writes only while it is the newest.
 */
const attempts = new Map<string, { preparing: boolean }>();

onInvalidate((resources, ctx) => {
  if (ctx?.sessionIds?.length) {
    if (resources.some((r) => r === "queuedMessages" || r === "session" || r === "sessions")) {
      const boardIds = store.boardsOfChats(ctx.sessionIds);
      if (boardIds.length) invalidate(["boards", "boardChannel", "boardThread"], { boardIds });
    }
  } else if (resources.includes("workspaces") || resources.includes("sessions")) {
    invalidate(["boards", "boardChannel", "boardThread"]);
  }
});

export function undeliveredStatus(post: Pick<BoardPost, "id" | "delivery_session_id">) {
  return attempts.get(post.id)?.preparing ||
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

async function deliveredTexts(workspaceId: string, attachments: BoardAttachment[]) {
  const texts = await attachmentTextContents(attachments);
  const workspace = getWorkspaceForMiddleware(getDatabase(), workspaceId);
  const cwd = workspace && workspace.kind !== "cloud" ? computeWorkspacePath(workspace) : undefined;
  return Promise.all(texts.map((item) => formatDeliveredTextAttachment(item, cwd)));
}

async function deliver(boardId: string, post: BoardPost, retry = false) {
  if (attempts.get(post.id)?.preparing) return { seq: post.seq };

  let recipient = post.delivery_session_id;
  const attempt = { preparing: true };
  attempts.set(post.id, attempt);
  try {
    const [images, texts] = post.attachments?.length
      ? await Promise.all([
          attachmentImageParts(post.attachments),
          deliveredTexts(store.getBoard(boardId).workspace_id, post.attachments),
        ])
      : [[], []];
    // From here to the send nothing waits: the board, its chat and their settings may have changed while files were read.
    // We record the recipient before every send, so only the last attempted chat can have this post's turn.
    // Refuse a used turn there before a retry can select a replacement.
    if (retry && recipient) requireUnusedTurn(recipient, post.id);
    recipient = null;
    const { name, chat, model } = store.beginDelivery(boardId, post.seq);
    recipient = chat;
    if (continuedPermissionMode(chat) === "plan")
      throw new ConflictError(
        "The coordinator chat is in Plan mode, so it can read but not answer on the board. Turn Plan off there with /plan, send a message in the chat, then choose Send again."
      );
    const target = post.answer_to ?? post.thread_seq;
    const context = target && store.getPost(boardId, target);
    const excerpt = context && context.body.replace(/\s+/gu, " ").slice(0, 72).trimEnd();
    const question = post.answer_to ? ` · answer to #${post.answer_to}` : "";
    const thread = `thread ${post.thread_seq ?? post.seq}${question}${excerpt ? ` “${excerpt}”` : ""}`;
    const body = [post.body.trim(), ...texts].filter(Boolean).join("\n\n");
    const text = boardDeliveryText(channelName(name), thread, body);
    const content = images.length
      ? JSON.stringify([{ type: "text", text }, ...images] satisfies PartInput[])
      : text;
    const sent = sendOrQueue({
      sessionId: chat,
      turnId: post.id,
      preserveTurnId: true,
      content,
      ...continuedSettings(chat, { model }),
      // The answer goes on the board, which Plan mode cannot write to.
      permissionMode: "bypass_permissions",
    });
    // The chat has it now, so a Stop there shows at once.
    attempt.preparing = false;
    await sent;
  } catch (error) {
    if (attempts.get(post.id) === attempt)
      store.recordDelivery(
        boardId,
        post.seq,
        recipient,
        error instanceof Error ? error.message : "The chat could not receive this post."
      );
  } finally {
    if (attempts.get(post.id) === attempt) attempts.delete(post.id);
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
