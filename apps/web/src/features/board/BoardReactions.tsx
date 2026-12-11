import { useState, type ReactNode } from "react";
import { SmilePlus } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { api } from "@shared/api";
import { boardEmoji, type Board, type BoardEmoji, type BoardPost } from "@shared/boards";
import { getErrorMessage } from "@shared/lib/errors";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import { cn } from "@/shared/lib/utils";

const labels: Record<BoardEmoji, string> = {
  "❤️": "Heart",
  "👍": "Thumbs up",
  "👀": "Eyes",
  "✅": "Check mark",
  "🔥": "Fire",
  "🎉": "Party popper",
};

export function BoardReactions({
  board,
  post,
  actions,
}: {
  board: Board;
  post: BoardPost;
  actions?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const runtime = useRuntimeClient();
  const mutation = useMutation({
    mutationFn: (emoji: BoardEmoji) =>
      runtime.call(api.setBoardReaction, {
        boardId: board.id,
        seq: post.seq,
        emoji,
        active: !mine(emoji),
      }),
  });
  const reactions = post.reactions ?? [];
  const hasReactions = reactions.length > 0;
  const mine = (emoji: BoardEmoji) =>
    reactions.some((r) => r.emoji === emoji && r.author_kind === "person");

  const renderAddReaction = (inline: boolean) => (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Add reaction"
          title="Add reaction"
          className={cn(
            "control-interaction text-text-muted hover:bg-control-hover hover:text-foreground",
            inline
              ? "border-border-subtle hover:border-border-default inline-flex h-6 items-center justify-center rounded-full border px-2 opacity-65 group-focus-within:opacity-100 group-hover:opacity-100 hover:opacity-100 data-[state=open]:opacity-100 pointer-coarse:min-h-8 pointer-coarse:px-2.5 pointer-coarse:opacity-100"
              : "grid size-7 place-items-center rounded-md opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100 pointer-coarse:size-11 pointer-coarse:opacity-100"
          )}
        >
          <SmilePlus size={inline ? 13.5 : 15} aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent
        aria-label="Choose a reaction"
        align={inline ? "start" : "end"}
        collisionPadding={8}
        className="flex w-auto p-1"
      >
        {boardEmoji.options.map((emoji) => (
          <button
            key={emoji}
            type="button"
            aria-label={labels[emoji]}
            aria-pressed={mine(emoji)}
            title={labels[emoji]}
            disabled={mutation.isPending}
            className="control-interaction hover:bg-control-hover aria-pressed:bg-bg-selection grid size-8 place-items-center rounded-lg text-base pointer-coarse:size-11"
            onClick={() => {
              mutation.mutate(emoji);
              setOpen(false);
            }}
          >
            {emoji}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );

  const showTopRightAdd = !board.read_only && !hasReactions;
  const showInlineAdd = !board.read_only && hasReactions;

  return (
    <>
      {(actions || showTopRightAdd) && (
        <div className="absolute top-2 right-3 flex items-center gap-0.5 pointer-coarse:top-0 pointer-coarse:right-1">
          {actions}
          {showTopRightAdd && renderAddReaction(false)}
        </div>
      )}
      {hasReactions && (
        <div className="mt-1.5 -ml-2 flex flex-wrap items-center gap-1">
          {boardEmoji.options.map((emoji) => {
            const authors = reactions.filter((r) => r.emoji === emoji);
            if (!authors.length) return null;
            const own = mine(emoji);
            const who = [
              own && "You",
              authors.some((r) => r.author_kind === "bot") && "Coordinator",
            ]
              .filter(Boolean)
              .join(", ");
            const summary = `${authors.length} ${authors.length === 1 ? "reaction" : "reactions"} · ${who}`;
            return (
              <Tooltip key={emoji}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label={labels[emoji] + ", " + summary}
                    aria-pressed={own}
                    aria-disabled={!!board.read_only || mutation.isPending}
                    onClick={() => {
                      if (!board.read_only && !mutation.isPending) mutation.mutate(emoji);
                    }}
                    className={cn(
                      "control-interaction border-border-subtle text-text-secondary inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs tabular-nums pointer-coarse:min-h-8",
                      !board.read_only && "hover:bg-control-hover",
                      own && "border-accent-blue/35 bg-accent-blue/10 text-foreground"
                    )}
                  >
                    <span>{emoji}</span>
                    {authors.length}
                  </button>
                </TooltipTrigger>
                <TooltipContent>{summary}</TooltipContent>
              </Tooltip>
            );
          })}
          {showInlineAdd && renderAddReaction(true)}
        </div>
      )}
      {mutation.error && (
        <p role="alert" className="text-text-muted mt-1 text-xs">
          {getErrorMessage(mutation.error)}
        </p>
      )}
    </>
  );
}
