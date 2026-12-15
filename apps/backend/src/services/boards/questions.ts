import { boardQuestionTitle } from "@shared/board-mentions";
import type { BoardPost, BoardQuestion } from "@shared/boards";
import { mentionCandidateSql } from "@shared/schema";
import { STORED_ECHO } from "../../db/turns";

// Only legacy replies closed a whole thread. An explicit answer stays attached to its
// question through queueing and retries, until the same user echo as its receipt arrives.
export function questionCandidates(scope: string) {
  return `json_group_array(json_object(
      'seq', q.seq, 'thread', COALESCE(q.thread_seq, q.seq), 'body', q.body,
      'about_workspace_id', q.about_workspace_id, 'created_at', q.created_at,
      'answer', CASE WHEN a.seq IS NOT NULL THEN json_object(
        'seq', a.seq, 'id', a.id, 'delivery_session_id', a.delivery_session_id,
        'delivery_refusal', a.delivery_refusal) END)) AS candidates
    FROM board_messages q LEFT JOIN board_messages a
      ON a.board_id = q.board_id AND a.answer_to = q.seq AND a.answer_to > 0
    WHERE ${scope} AND q.author_kind = 'bot' AND ${mentionCandidateSql("q.body")}
    AND NOT EXISTS (SELECT 1 FROM board_messages reply WHERE reply.board_id = q.board_id
      AND reply.thread_seq = COALESCE(q.thread_seq, q.seq) AND reply.seq > q.seq
      AND reply.author_kind = 'person' AND reply.answer_to IS NULL)
    AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = a.delivery_session_id
      AND m.turn_id = a.id AND m.origin IS NULL AND ${STORED_ECHO})`;
}

type Question = Omit<BoardQuestion, "answer"> & {
  answer: Pick<BoardPost, "seq" | "id" | "delivery_session_id" | "delivery_refusal"> | null;
};
type Candidate = Omit<Question, "title"> & { body: string };

/** One source for the sidebar count, jump targets and inline answer controls. */
export function awaitingQuestions(candidates: string) {
  const awaiting = new Map<number, Question>();
  for (const { body, ...question } of JSON.parse(candidates) as Candidate[]) {
    const title = boardQuestionTitle(body);
    if (title === undefined) continue;
    awaiting.set(question.seq, { ...question, title: title || `Question #${question.seq}` });
  }
  return awaiting;
}
