import * as api from "@shared/api/boards";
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
  handle(api.boardChannel, ({ boardId, before }) => {
    const page = store.channelPage(boardId, before);
    if (!page) return null;
    const { board, posts, questions } = page;
    board.questions = questions.map(({ answer, ...question }) => {
      if (!answer) return question;
      const { seq, delivery_refusal } = answer;
      return {
        ...question,
        answer: { seq, delivery_refusal, delivery: undeliveredStatus(answer) },
      };
    });
    return { board, posts: withReceipts(posts) };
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
  handle(api.renameBoard, ({ boardId, name }) => store.renameBoard(boardId, name)),
  handle(api.boardAttachmentText, ({ boardId, attachmentId }) =>
    readBoardAttachmentText(boardId, attachmentId)
  ),
];
