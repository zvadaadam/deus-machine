import { z } from "zod";
import type { HostToolSource } from "@zvada/agent-server/core";
import { OperatorError, refuse, type SessionCaller } from "@zvada/agent-server/operator";
import { readBoardAttachmentText, withAttachments } from "./attachments";
import {
  BOARD_ATTACHMENT_LIMIT,
  boardEmoji,
  boardPostFields,
  boardReadOnlyReason,
  isTextAttachment,
} from "@shared/boards";
import { tool } from "@shared/host-tool";
import { TitleSchema } from "@shared/title";
import { AppError } from "../../lib/errors";
import * as store from "./store";
import { coordinatorState, pinBoardTools } from "./coordinator";
import { COORDINATOR_GUIDE } from "./guide";
import { runTool, theOperator, workspaceArg } from "../assistants/operator";

const boardArg = z
  .string()
  .min(1)
  .optional()
  .describe("Board ID. Omit when this workspace has one board.");
export function boardSource(sessionId: string): HostToolSource | undefined {
  if (!pinBoardTools(sessionId) || coordinatorState(sessionId) !== "ready") return;
  const result = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  const tools = [
    tool(
      "create_board",
      "Create a named board in the person's sidebar. This chat receives its messages.",
      { name: TitleSchema },
      async ({ name }) => result(store.createBoard(sessionId, name))
    ),
    tool(
      "rename_board",
      "Rename a board in the person's sidebar. Omit board when this workspace has one board.",
      { board: boardArg, name: TitleSchema },
      async ({ board, name }, caller: SessionCaller) => {
        const source = store.deliverySource(sessionId, caller.turnId);
        const id = store.boardForChat(sessionId, board ?? source?.board);
        const updated = store.renameBoard(id, name);
        return result({ board: updated.id, name: updated.name });
      }
    ),
    tool(
      "post_to_board",
      'Post a channel message, or reply to a root by number. To include an interactive visual, call PublishArtifact and put its `<artifact id="..." version="..."></artifact>` tag in body.',
      {
        board: boardArg,
        ...boardPostFields.shape,
        new_thread: z
          .boolean()
          .optional()
          .describe(
            "Set to true to start a new top-level thread even during a board-delivery turn. Cannot be combined with thread."
          ),
        attachments: z
          .array(z.string().min(1))
          .max(BOARD_ATTACHMENT_LIMIT)
          .optional()
          .describe(
            "Image, video, or standalone HTML artifact paths relative to the named workspace, or this workspace if omitted."
          ),
        workspace: workspaceArg.describe(
          "The workspace this post reports on. Set it when the post is about one workspace: the person opens that workspace from the post."
        ),
      },
      async ({ board, workspace, attachments, new_thread, ...input }, caller: SessionCaller) => {
        if (new_thread && input.thread !== undefined)
          throw new OperatorError("invalid_input", "Pass either thread or new_thread, not both.");
        const about = workspace && (await theOperator().find(caller, workspace)).workspace.id;
        const id = store.boardForChat(sessionId, board);
        const author = { kind: "bot" as const, aboutWorkspaceId: about };
        const { post } = attachments?.length
          ? await withAttachments(
              { workspaceId: about || store.getBoard(id).workspace_id, paths: attachments },
              (files) => store.savePost(id, input, author, files)
            )
          : store.savePost(id, input, author);
        return result({ board: id, thread: post.thread_seq ?? post.seq, seq: post.seq });
      }
    ),
    tool(
      "react_to_board",
      "Add or remove a reaction. On a board delivery, omit board and seq to react to the delivered message.",
      {
        board: boardArg,
        seq: z.number().int().positive().optional(),
        emoji: boardEmoji,
        action: z.enum(["add", "remove"]).default("add"),
      },
      async ({ board, seq, emoji, action }, caller: SessionCaller) => {
        const source = store.deliverySource(sessionId, caller.turnId);
        const id = store.boardForChat(sessionId, board ?? source?.board);
        const target = seq ?? (id === source?.board ? source.seq : undefined);
        if (target === undefined) throw refuse.unsupported("Pass the message sequence as seq.");
        return result(
          store.setReaction(id, target, { emoji, author_kind: "bot" }, action === "add")
        );
      }
    ),
    tool(
      "read_board",
      "Read threads by latest activity and their open questions, messages in one thread, or a pasted text attachment by ID. An answer_seq is saved but has not reached the coordinator. For the next page pass the returned cursor as after (or next_offset as offset for attachments).",
      {
        board: boardArg,
        thread: boardPostFields.shape.thread,
        after: z.number().int().nonnegative().optional(),
        attachment: z
          .string()
          .min(1)
          .optional()
          .describe("Text attachment ID to read in bounded chunks."),
        offset: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Character offset when reading an attachment (default 0)."),
        limit: z
          .number()
          .int()
          .positive()
          .max(128_000)
          .optional()
          .describe("Maximum characters to return when reading an attachment (default 64000)."),
      },
      async ({ board, thread, after, attachment, offset, limit }) => {
        const id = store.boardForChat(sessionId, board);
        const { name } = store.getBoard(id);
        if (attachment) {
          const text = await readBoardAttachmentText(id, attachment);
          const start = Math.min(offset ?? 0, text.content.length);
          const maxChars = limit ?? 64_000;
          const end = Math.min(start + maxChars, text.content.length);
          return result({
            board: id,
            name,
            attachment: text.id,
            attachment_name: text.name,
            content: text.content.slice(start, end),
            offset: start,
            total_chars: text.content.length,
            ...(end < text.content.length && { next_offset: end }),
          });
        }
        if (thread) {
          const posts = store.readThread(id, thread, after);
          return result({
            board: id,
            name,
            messages: posts.map(({ seq, body, author_kind, answer_to, reactions, attachments }) => {
              const textFiles = attachments?.filter(isTextAttachment);
              return {
                seq,
                body,
                author: author_kind,
                ...(answer_to && { answer_to }),
                reactions,
                ...(textFiles?.length
                  ? {
                      attachments: textFiles.map((file) => ({
                        id: file.id,
                        name: file.name,
                        kind: file.textKind,
                        lines: file.lineCount,
                        bytes: file.sizeBytes,
                      })),
                    }
                  : {}),
              };
            }),
            cursor: posts.at(-1)?.seq,
          });
        }
        const roots = store.readThreads(id, after);
        const questions = store.questionsForThreads(
          id,
          roots.map((root) => root.seq)
        );
        return result({
          board: id,
          name,
          questions: [...questions.values()].map(({ seq, thread, title, answer }) => ({
            seq,
            thread,
            title,
            ...(answer && { answer_seq: answer.seq }),
          })),
          threads: roots.map(({ seq, body, reply_count, last_line, reactions }) => ({
            thread: seq,
            body: body.slice(0, 200),
            replies: reply_count,
            last_line,
            reactions,
          })),
          cursor: roots.at(-1)?.last_seq,
        });
      },
      { readOnly: true }
    ),
  ];
  return {
    name: "boards",
    instructions: COORDINATOR_GUIDE,
    tools,
    async call(name, args, caller, signal) {
      const state = caller.sessionId === sessionId ? coordinatorState(sessionId) : undefined;
      if (state !== "ready")
        throw refuse.access(
          state === "archived"
            ? boardReadOnlyReason.archived
            : "This chat does not belong to an active coordinator workspace."
        );
      try {
        const from: SessionCaller = { kind: "session", ...caller, signal };
        const run = (input: Record<string, unknown>) =>
          runTool(
            tools,
            name,
            input,
            from,
            (error) => error.issues[0]?.message ?? "Check the board tool arguments."
          );
        const source =
          (name === "read_board" || name === "post_to_board") &&
          store.deliverySource(sessionId, caller.turnId);
        if (source && name === "read_board") return await run({ board: source.board, ...args });
        if (source && name === "post_to_board") {
          if (args.new_thread === true) {
            if (args.thread !== undefined)
              throw new OperatorError(
                "invalid_input",
                "Pass either thread or new_thread, not both."
              );
            return await run({ board: source.board, ...args });
          }
          if (args.board !== undefined && args.board !== source.board && args.thread === undefined)
            throw refuse.unsupported("Name a thread when replying on a different board.");
          return await run({ ...source, ...args });
        }
        return await run(args);
      } catch (error) {
        if (error instanceof AppError) throw refuse.unsupported(error.message);
        throw error;
      }
    },
  };
}
