import * as api from "@shared/api/boards";
import type { BoardQuestion } from "@shared/boards";
import { uuidv7 } from "@shared/lib/uuid";
import { parseModelValue } from "@shared/models";
import { toTitle } from "@shared/title";
import { createLocalWorkspace } from "../services/workspace-init.service";
import { readBoardAttachmentText } from "../services/boards/attachments";
import {
  postBoardAttachments,
  postBoardMessage,
  retryBoardMessage,
  undeliveredStatus,
  withReceipts,
} from "../services/boards/delivery";
import * as store from "../services/boards/store";
import { handle } from "./registry";

export default [
  handle(api.boards, store.listBoards),
  handle(api.createBoard, async (input) => {
    const id = uuidv7();
    await createLocalWorkspace(
      { repository_id: input.repoId },
      {
        role: "coordinator",
        title: toTitle(input.name + " coordinator")!,
        firstHarness: parseModelValue(input.coordinatorModel)!.harness,
        onInsert: (workspace) => store.reserveBoard(id, workspace, input),
      }
    );
    return { id };
  }),
  handle(api.updateBoardModels, store.updateBoardModels),
  handle(api.setBoardInstructions, store.setBoardInstructions),
  handle(api.boardChannel, ({ boardId, before }) => {
    const page = store.channelPage(boardId, before);
    if (!page) return null;
    const questions = page.questions.map(({ answer, ...question }): BoardQuestion => {
      if (!answer) return question;
      const { seq, delivery_refusal } = answer;
      return {
        ...question,
        answer: { seq, delivery_refusal, delivery: undeliveredStatus(answer) },
      };
    });
    return { board: { ...page.board, questions }, posts: withReceipts(page.posts) };
  }),
  handle(api.boardThread, ({ boardId, thread, before }) => {
    const page = store.threadPage(boardId, thread, before);
    const [root, ...replies] = withReceipts([page.root, ...page.replies]);
    return { root: root!, replies, hasEarlier: page.hasEarlier };
  }),
  handle(api.postBoardMessage, ({ boardId, postId, images, texts, ...post }) =>
    images?.length || texts?.length
      ? postBoardAttachments(boardId, postId, post, { images, texts })
      : postBoardMessage(boardId, postId, post)
  ),
  handle(api.setBoardReaction, ({ boardId, seq, emoji, active }) =>
    store.setReaction(boardId, seq, { emoji, author_kind: "person" }, active)
  ),
  handle(api.retryBoardMessage, ({ boardId, seq }) => retryBoardMessage(boardId, seq)),
  handle(api.renameBoard, store.renameBoard),
  handle(api.boardAttachmentText, ({ boardId, attachmentId }) =>
    readBoardAttachmentText(boardId, attachmentId)
  ),
];
