import { z } from "zod";
import {
  boardAttachmentIssue,
  BOARD_BODY_LIMIT,
  boardEmoji,
  boardPostFields,
  boardImageUpload,
  boardTextUpload,
  BOARD_ATTACHMENT_LIMIT,
  type BoardAttachmentText,
  type BoardChannelPage,
  type BoardListItem,
  type BoardThreadPage,
} from "../boards";
import { utf8ByteLength } from "../pasted-text";
import { live, out, read, write } from "./op";
import { TitleSchema } from "../title";
import { modelValue, parseModelValue } from "../models";

const board = z.object({ boardId: z.string().min(1) });
const sequence = z.number().int().positive();
const page = board.extend({ before: sequence.optional() });
export const boards = live({ name: "boards", output: out<BoardListItem[]>() });
const localModel = z
  .string()
  .max(256)
  .refine((value) => {
    const pick = parseModelValue(value);
    return (
      pick &&
      !pick.gatewayRevision &&
      modelValue(pick.harness, pick.model) === value &&
      !/\s/.test(value)
    );
  }, "Choose a local model.");
const boardModels = z.object({
  coordinatorModel: localModel,
  workerModels: z
    .array(localModel)
    .min(1)
    .refine((values) => new Set(values).size === values.length, "Choose distinct worker models."),
});
export const createBoard = write({
  name: "createBoard",
  input: boardModels.extend({ repoId: z.string().min(1), name: TitleSchema }),
  output: out<{ id: string }>(),
});
/** What is left out stays as it is, so two windows can each change one. */
export const updateBoardModels = write({
  name: "updateBoardModels",
  input: boardModels.partial().extend(board.shape),
  output: out<void>(),
});
export const setBoardInstructions = write({
  name: "setBoardInstructions",
  input: board.extend({
    instructions: z
      .string()
      .trim()
      .max(BOARD_BODY_LIMIT, `Keep the instructions to ${BOARD_BODY_LIMIT} characters.`),
  }),
  output: out<void>(),
});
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
      body: z.string().trim().max(BOARD_BODY_LIMIT),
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
  output: out<void>(),
});
export const boardAttachmentText = read({
  name: "boardAttachmentText",
  input: board.extend({ attachmentId: z.uuid() }),
  output: out<BoardAttachmentText>(),
});
