import { useRef, useState } from "react";
import {
  ArrowRight,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Clock3,
  MessageCircleQuestion,
  Reply,
} from "lucide-react";
import Markdown from "react-markdown";
import type { BoardDetail, BoardQuestion } from "@shared/boards";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/shared/lib/utils";
import { BoardComposer } from "./BoardComposer";
import { FailedDeliveryCallout } from "./BoardReceipt";
import { formatClock, localDate } from "./timestamps";

export function BoardQuestions({
  board,
  onJump,
}: {
  board: BoardDetail;
  onJump: (question: BoardQuestion) => void;
}) {
  const selected = useRef<BoardQuestion>();
  const questions = board.questions;
  if (board.read_only || !questions?.length) return null;
  const single = questions.length === 1;
  const label = single ? "question" : "questions";
  const ActionIcon = single ? ArrowRight : ChevronDown;
  const failed = questions.some((q) => q.answer?.delivery === "not_delivered");
  const button = (
    <Button
      variant="ghost"
      size="xs"
      aria-label={`${questions.length} ${label}`}
      className={cn(
        "relative shrink-0 gap-1.5 px-2 text-xs tabular-nums pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-2",
        failed
          ? "text-destructive bg-destructive-tint hover:bg-destructive/15 hover:text-destructive"
          : "bg-warning/10 text-warning hover:bg-warning/15 hover:text-warning"
      )}
      onClick={single ? () => onJump(questions[0]!) : undefined}
    >
      <MessageCircleQuestion aria-hidden className="@[320px]:hidden" />
      <span>
        {questions.length}
        <span className="hidden @[320px]:inline"> {label}</span>
      </span>
      <ActionIcon aria-hidden className="hidden @[320px]:block" />
    </Button>
  );
  if (single) return button;
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        collisionPadding={12}
        className="w-80 max-w-(--radix-dropdown-menu-content-available-width)"
        onCloseAutoFocus={(event) => {
          // Hand focus to the post after the menu has released it.
          if (!selected.current) return;
          event.preventDefault();
          onJump(selected.current);
          selected.current = undefined;
        }}
      >
        <DropdownMenuLabel className="text-text-muted text-xs">Waiting on you</DropdownMenuLabel>
        {questions.map((question) => {
          const workspace =
            question.about_workspace_id && board.workspaces[question.about_workspace_id];
          const failed = question.answer?.delivery === "not_delivered";
          return (
            <DropdownMenuItem
              key={question.seq}
              textValue={question.title}
              className="justify-between py-2 pointer-coarse:min-h-11"
              onSelect={() => {
                selected.current = question;
              }}
            >
              <span className="min-w-0">
                <span className="line-clamp-2 font-medium wrap-anywhere">{question.title}</span>
                <span className="text-text-secondary mt-0.5 block truncate text-xs">
                  {workspace ? workspace.name : `Thread #${question.thread}`} ·{" "}
                  {formatClock(localDate(question.created_at))}
                  {question.answer && (
                    <span className={failed ? "text-destructive" : undefined}>
                      {" "}
                      · {failed ? "Not delivered" : "Queued"}
                    </span>
                  )}
                </span>
              </span>
              <ChevronRight className="size-3.5" aria-hidden />
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function AnswerReceipt({
  board,
  answer,
  preview,
}: {
  board: BoardDetail;
  answer?: BoardQuestion["answer"];
  preview: string;
}) {
  const queued = answer?.delivery === "waiting";
  return (
    <>
      <div
        role="status"
        className="text-text-secondary mt-2 flex min-w-0 items-center gap-1.5 text-xs"
      >
        {!answer && (
          <CheckCheck
            size={14}
            className="text-success shrink-0"
            aria-label="Delivered to coordinator"
          />
        )}
        {queued && <Clock3 size={13} className="shrink-0" aria-hidden />}
        <span className="shrink-0">
          {queued ? "Answer queued" : answer ? "Your answer" : "You answered"}
        </span>
        <span className="text-foreground truncate font-medium">
          <Markdown allowedElements={["code", "em", "strong"]} unwrapDisallowed skipHtml>
            {preview || "Attachment"}
          </Markdown>
        </span>
      </div>
      {answer?.delivery === "not_delivered" && (
        <FailedDeliveryCallout board={board} post={answer} />
      )}
    </>
  );
}

export function WriteAnswer({
  board,
  question,
  hasOptions,
}: {
  board: BoardDetail;
  question: BoardQuestion;
  hasOptions: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          size="xs"
          className="text-text-secondary mr-3 -ml-2 gap-1.5 px-2 text-xs pointer-coarse:min-h-11"
        >
          <Reply aria-hidden /> {hasOptions ? "Other answer" : "Write an answer"}
        </Button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined} className="gap-0 p-0">
        <DialogTitle className="pt-4 pr-12 pl-4 text-base leading-snug wrap-anywhere">
          {question.title}
        </DialogTitle>
        <BoardComposer
          board={board}
          thread={question.thread}
          answerTo={question.seq}
          posts={[]}
          onPosted={() => setOpen(false)}
        />
      </DialogContent>
    </Dialog>
  );
}
