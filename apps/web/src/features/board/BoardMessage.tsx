import { Fragment, useMemo, useState, type ReactNode } from "react";
import { ChevronRight, CornerUpLeft } from "lucide-react";
import {
  postFileWorkspace,
  type BoardDetail,
  type BoardRow,
  type BoardThread,
} from "@shared/boards";
import { boardOptions } from "@shared/board-options";
import { BoardReactions } from "./BoardReactions";
import { BoardOptions } from "./BoardOptions";
import { AnswerReceipt, WriteAnswer } from "./BoardQuestions";
import { usePostFiles, type BoardArtifact } from "./postFiles";
import { BoardArtifacts } from "./BoardArtifacts";
import { BoardMedia } from "./BoardMedia";
import { BoardPastes } from "./BoardPastes";
import { BoardMarkdown } from "./BoardMarkdown";
import type { SidebarProfile } from "@/features/sidebar/model/types";
import { profileName } from "@/features/sidebar/ui/ProfileAvatar";
import { useUnreadStore } from "@/features/session/store/unreadStore";
import { cn } from "@/shared/lib/utils";
import { BoardAvatar } from "./BoardAvatar";
import { BoardReceipt } from "./BoardReceipt";
import { CopyThreadLinkButton } from "./CopyThreadLink";
import { WorkspaceChip } from "./WorkspaceChip";
import { boardMentions, workspaceMentions } from "./mentions";
import { boardThreadSeenKey } from "./queries";
import { shouldOpenThreadOnClick } from "./threadClick";
import { dayLabel, formatClock, lastReplyLabel, localDate } from "./timestamps";

const emptySeen: Record<string, number> = {};

export const replyCount = (count: number) => count + (count === 1 ? " reply" : " replies");

type BoardMessageRow = BoardRow | BoardRow<BoardThread>;
type MessageProps = {
  board: BoardDetail;
  profile: SidebarProfile;
  post: BoardMessageRow;
  onQuestion?: (seq: number) => void;
  /** In the channel: open this root's thread. */
  onThread?: (seq: number) => void;
};

export function BoardRows({
  board,
  profile,
  posts,
  channel,
  selected,
  onQuestion,
  onThread,
  seenScope = "",
  previousDate,
}: Omit<MessageProps, "post"> & {
  posts: BoardMessageRow[];
  channel?: boolean;
  selected?: number;
  seenScope?: string;
  previousDate?: string;
}) {
  const [initialSeq] = useState(() => posts.at(-1)?.seq ?? 0);
  const seenThreads = useUnreadStore((s) =>
    channel ? (s.seenBoardThreads ?? emptySeen) : emptySeen
  );
  const seenFloor = useUnreadStore((s) =>
    channel ? (s.seenBoardThreadsFloor ?? emptySeen) : emptySeen
  );
  const boardFloor = seenFloor[seenScope + board.id] ?? 0;
  const initialDay = previousDate && localDate(previousDate).toDateString();
  return posts.map((post, index) => {
    const date = localDate(post.created_at);
    const prevDay =
      index === 0 ? initialDay : localDate(posts[index - 1]!.created_at).toDateString();
    const showDay = prevDay !== date.toDateString();
    const isSelected = post.seq === selected;
    const lastReplyAt = "last_reply_at" in post ? post.last_reply_at : null;
    const lastReply =
      channel && post.reply_count > 0 && lastReplyAt ? localDate(lastReplyAt) : null;
    const lastReplyText = lastReply ? lastReplyLabel(lastReply) : null;
    const lastSeq = "last_seq" in post ? post.last_seq : undefined;
    const seenSeq = Math.max(
      seenThreads[boardThreadSeenKey(seenScope, board.id, post.seq)] ?? 0,
      boardFloor
    );
    const hasUnreadReplies =
      !!channel &&
      !board.read_only &&
      post.reply_count > 0 &&
      !isSelected &&
      typeof lastSeq === "number" &&
      lastSeq > seenSeq;
    return (
      <Fragment key={post.id}>
        {showDay && (
          <p className="text-text-muted px-4 pt-4 pb-1 text-xs font-medium">{dayLabel(date)}</p>
        )}
        <BoardMessage
          board={board}
          profile={profile}
          post={post}
          channel={channel}
          selected={isSelected}
          onQuestion={onQuestion}
          onThread={onThread}
          questionInView={
            !board.read_only &&
            !!post.answer_to &&
            (post.thread_seq === post.answer_to || posts.some((p) => p.seq === post.answer_to))
          }
          seenScope={seenScope}
          entering={post.seq > initialSeq}
        >
          {channel && (
            <button
              type="button"
              aria-expanded={isSelected}
              onClick={() => onThread?.(post.seq)}
              className={cn(
                "group/replies text-accent-blue mt-1.5 inline-flex max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-sm py-0.5 text-left text-xs font-medium pointer-coarse:min-h-9",
                !post.reply_count &&
                  "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
              )}
            >
              <span className="shrink-0 group-hover/replies:underline">
                {post.reply_count ? replyCount(post.reply_count) : "Reply in thread"}
              </span>
              {hasUnreadReplies && (
                <span
                  role="img"
                  aria-label="Unread replies"
                  title="Unread replies"
                  className="bg-accent-gold size-1.5 shrink-0 rounded-full"
                />
              )}
              {lastReply && lastReplyText && (
                <span className="text-text-muted min-w-0 truncate font-normal tabular-nums">
                  <span className="sr-only">, </span>
                  <time dateTime={lastReply.toISOString()} title={lastReply.toLocaleString()}>
                    {lastReplyText}
                  </time>
                </span>
              )}
              <ChevronRight
                size={13}
                aria-hidden
                className={cn(
                  "shrink-0 transition-transform group-hover/replies:translate-x-0.5",
                  (!hasUnreadReplies || lastReplyText) && "-ml-1",
                  lastReplyText && "text-text-muted/80 group-hover/replies:text-accent-blue"
                )}
              />
            </button>
          )}
        </BoardMessage>
      </Fragment>
    );
  });
}

function BoardMessage({
  board,
  profile,
  post,
  channel,
  selected,
  onQuestion,
  onThread,
  questionInView,
  seenScope,
  entering,
  children,
}: MessageProps & {
  channel?: boolean;
  entering: boolean;
  selected?: boolean;
  questionInView: boolean;
  seenScope?: string;
  children?: ReactNode;
}) {
  const coordinator = post.author_kind === "bot";
  // Signed out, the board calls the person "You", as the phone does.
  const person = profileName(profile, "You");
  // The coordinator's `@you` and a person's `@name` of a board workspace are drawn alike.
  const transform = useMemo(
    () =>
      coordinator
        ? boardMentions(person)
        : workspaceMentions(Object.values(board.workspaces).map((w) => w.name)),
    [coordinator, person, board.workspaces]
  );
  const subject = post.about_workspace_id && board.workspaces[post.about_workspace_id];
  const answerTo = post.answer_to;
  const question =
    post.awaiting && !board.read_only
      ? board.questions?.find((q) => q.seq === post.seq)
      : undefined;
  // Either live read can arrive first. Never offer a second answer while they catch up.
  // Older hosts have only the post's awaiting flag.
  const canAnswer =
    post.awaiting &&
    !board.read_only &&
    post.answer_preview == null &&
    (board.questions === undefined || (question && !question.answer));
  const isQuestion = !!question || post.answer_preview != null;
  // The selected thread already shows this receipt. Wait for both live reads before
  // treating a preview with no delivery status as a confirmed answer.
  const showReceipt = !selected && (!post.awaiting || question?.answer);
  const choices = useMemo(
    () => (canAnswer ? boardOptions(post.body) : null),
    [canAnswer, post.body]
  );
  const workspaceId = postFileWorkspace(post, board);
  const files = usePostFiles(post, workspaceId);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [activeArtifact, setActiveArtifact] = useState<BoardArtifact | null>(null);
  const markdown = (text: string) =>
    text && (
      <BoardMarkdown
        boardId={board.id}
        workspaceId={workspaceId}
        files={files}
        openMedia={setActiveIndex}
        transformText={transform}
        className="text-foreground wrap-anywhere"
      >
        {(choices?.references ?? "") + text}
      </BoardMarkdown>
    );
  const time = localDate(post.created_at);
  const hasReactions = (post.reactions?.length ?? 0) > 0;
  const headerRightPadding = channel
    ? !board.read_only && !hasReactions
      ? "pr-16 pointer-coarse:pr-24"
      : "pr-9 pointer-coarse:pr-12"
    : !board.read_only && !hasReactions
      ? "pr-9 pointer-coarse:pr-12"
      : undefined;
  return (
    <article
      data-message={post.id}
      data-seq={post.seq}
      tabIndex={isQuestion ? -1 : undefined}
      onClick={
        channel
          ? (event) => {
              if (shouldOpenThreadOnClick(event)) onThread?.(post.seq);
            }
          : undefined
      }
      className={cn(
        "group relative grid grid-cols-[32px_minmax(0,1fr)] items-start gap-x-3 px-3 py-3 transition-colors md:px-4",
        channel && !selected && "cursor-pointer",
        entering && "chat-item-enter",
        selected ? "bg-bg-raised" : "hover:bg-bg-raised/50",
        isQuestion &&
          "focus:bg-warning/5 focus-visible:ring-warning/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset"
      )}
    >
      <BoardAvatar kind={post.author_kind} board={board} profile={profile} />
      <div className="min-w-0">
        <div
          className={cn("mb-1.5 flex min-h-5 flex-wrap items-center gap-x-2", headerRightPadding)}
        >
          <strong className="text-foreground text-base font-semibold wrap-anywhere">
            {coordinator ? "Coordinator" : person}
          </strong>
          {coordinator && subject && (
            <WorkspaceChip
              id={post.about_workspace_id}
              name={subject.name}
              archived={subject.archived}
            />
          )}
          <span className="inline-flex items-center gap-1">
            <time
              className="text-text-muted text-xs tabular-nums"
              dateTime={time.toISOString()}
              title={time.toLocaleString()}
            >
              {formatClock(time)}
            </time>
            {!coordinator && <BoardReceipt board={board} post={post} placement="header" />}
          </span>
        </div>
        {answerTo && post.question_title && onQuestion && (
          <button
            type="button"
            aria-label={`Go to question, ${post.question_title}`}
            onClick={() => onQuestion(answerTo)}
            className="text-text-secondary hover:text-foreground mb-1 flex max-w-full items-center gap-1.5 rounded-sm text-left text-xs hover:underline pointer-coarse:min-h-11"
          >
            <CornerUpLeft aria-hidden size={12} className="shrink-0" />
            <span className="truncate">{post.question_title}</span>
          </button>
        )}
        {choices ? (
          <>
            {markdown(choices.before)}
            <BoardOptions boardId={board.id} post={post} choices={choices} seenScope={seenScope} />
            {markdown(choices.after)}
          </>
        ) : (
          markdown(post.body)
        )}
        <BoardPastes boardId={board.id} pastes={files.pastes} />
        <BoardMedia media={files.media} activeIndex={activeIndex} select={setActiveIndex} />
        <BoardArtifacts
          boardId={board.id}
          artifacts={files.artifacts}
          active={activeArtifact}
          select={setActiveArtifact}
        />
        {canAnswer && question && (
          <WriteAnswer board={board} question={question} hasOptions={!!choices} />
        )}
        {showReceipt && post.answer_preview != null && (
          <AnswerReceipt board={board} answer={question?.answer} preview={post.answer_preview} />
        )}
        {!coordinator && !questionInView && (
          <BoardReceipt board={board} post={post} placement="body" />
        )}
        <BoardReactions
          board={board}
          post={post}
          actions={
            channel ? (
              <CopyThreadLinkButton
                boardId={board.id}
                thread={post.seq}
                className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 data-[copied=true]:opacity-100 pointer-coarse:opacity-100"
              />
            ) : undefined
          }
        />
        {children}
      </div>
    </article>
  );
}
