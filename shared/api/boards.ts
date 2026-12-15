import { z } from "zod";
import {
  boardAttachmentIssue,
  boardEmoji,
  boardPostFields,
  boardImageUpload,
  boardTextUpload,
  BOARD_ATTACHMENT_LIMIT,
  type Board,
  type BoardAttachmentText,
  type BoardChannelPage,
  type BoardThreadPage,
} from "../boards";
import { utf8ByteLength } from "../pasted-text";
import { live, out, read, write } from "./op";
import { TitleSchema } from "../title";

const board = z.object({ boardId: z.string().min(1) });
const sequence = z.number().int().positive();
const page = board.extend({ before: sequence.optional() });
export const boards = live({ name: "boards", output: out<Board[]>() });
export const boardChannel = live({
  name: "boardChannel",
  input: page,
  output: out<BoardChannelPage | null>(),
});
export const boardThread = live({
  name: "boardThread",
  input: page.extend({ thread: sequence }),
  output: out<BoardThreadPage>(),
});
export const postBoardMessage = write({
  name: "postBoardMessage",
  input: board
    .extend({
      ...boardPostFields.shape,
      answerTo: sequence.optional(),
      body: z.string().trim().max(8000),
      postId: z.uuid(),
      images: z.array(boardImageUpload).max(BOARD_ATTACHMENT_LIMIT).optional(),
      texts: z.array(boardTextUpload).max(BOARD_ATTACHMENT_LIMIT).optional(),
    })
    .superRefine((post, ctx) => {
      if (!post.body && !post.images?.length && !post.texts?.length) {
        ctx.addIssue({
          code: "custom",
          message: "Write a message or attach an image or pasted text.",
        });
        return;
      }
      const imageSizes = (post.images ?? []).map(
        ({ data }) => (3 * data.length) / 4 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0)
      );
      const textSizes = (post.texts ?? []).map(({ content }) => utf8ByteLength(content));
      const issue = boardAttachmentIssue(imageSizes, textSizes);
      if (issue) ctx.addIssue({ code: "custom", message: issue });
    }),
  output: out<{ seq: number }>(),
});
export const setBoardReaction = write({
  name: "setBoardReaction",
  input: board.extend({ seq: sequence, emoji: boardEmoji, active: z.boolean() }),
  output: out<{ seq: number }>(),
});
export const retryBoardMessage = write({
  name: "retryBoardMessage",
  input: board.extend({ seq: sequence }),
  output: out<{ seq: number }>(),
});
export const renameBoard = write({
  name: "renameBoard",
  input: board.extend({ name: TitleSchema }),
  output: out<Board>(),
});
export const boardAttachmentText = read({
  name: "boardAttachmentText",
  input: board.extend({ attachmentId: z.uuid() }),
  output: out<BoardAttachmentText>(),
});
