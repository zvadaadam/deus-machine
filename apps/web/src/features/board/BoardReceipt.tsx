import { AlertCircle, Check, CheckCheck } from "lucide-react";
import type { Board, BoardRow } from "@shared/boards";
import { useMutation } from "@tanstack/react-query";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { openChat } from "@/features/session/lib/openChat";
import { chatTabLabel } from "@/features/session/ui/tabs/types";
import { linkToWorkspace } from "@/features/workspace/lib/workspaceAddress";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import { cn } from "@/shared/lib/utils";
import { BoardAvatar } from "./BoardAvatar";
import { onPlainClick } from "./chatLink";

function HeaderReceipt({ board, post }: { board: Board; post: BoardRow }) {
  if (!post.delivery) return null;
  if (post.delivery === "not_delivered") {
    return (
      <Tooltip key="not_delivered">
        <TooltipTrigger asChild>
          <span
            tabIndex={0}
            role="img"
            aria-label="Not delivered"
            data-no-thread-open
            className="control-interaction text-destructive inline-flex size-5 cursor-default items-center justify-center rounded-sm"
          >
            <AlertCircle size={13.5} aria-hidden />
          </span>
        </TooltipTrigger>
        <TooltipContent>Not delivered</TooltipContent>
      </Tooltip>
    );
  }
  const waiting = post.delivery === "waiting";
  const name = chatTabLabel({
    title: post.delivery_title,
    sequence: post.delivery_chat ?? undefined,
    agentHarness: post.delivery_harness ?? "",
  });
  const label = `${waiting ? "Queued for" : "Sent to"} Coordinator · ${name}`;
  // A hidden chat has no tab to open.
  const chat = !post.delivery_hidden && !board.read_only && post.delivery_session_id;
  const icon = waiting ? <Check size={13} aria-hidden /> : <CheckCheck size={14} aria-hidden />;
  return (
    <Tooltip key={`${post.delivery}-${chat ? "link" : "status"}`}>
      <TooltipTrigger asChild>
        {chat ? (
          <a
            href={linkToWorkspace({ workspaceId: board.workspace_id, sessionId: chat })}
            aria-label={label}
            className={cn(
              "control-interaction hover:bg-control-hover hover:text-foreground focus-visible:text-foreground relative inline-flex size-5 items-center justify-center rounded-sm pointer-coarse:after:absolute pointer-coarse:after:-inset-2",
              waiting ? "text-text-muted/80" : "text-text-muted"
            )}
            onClick={onPlainClick(() => openChat(board.workspace_id, chat))}
          >
            {icon}
          </a>
        ) : (
          <span
            tabIndex={0}
            role="status"
            aria-label={label}
            data-no-thread-open
            className={cn(
              "control-interaction hover:text-text-secondary focus-visible:text-text-secondary inline-flex size-5 cursor-default items-center justify-center rounded-sm",
              waiting ? "text-text-muted/80" : "text-text-muted"
            )}
          >
            {icon}
          </span>
        )}
      </TooltipTrigger>
      <TooltipContent className="flex items-center gap-1.5">
        <BoardAvatar kind="bot" board={board} className="size-3.5" />
        <span>{label}</span>
      </TooltipContent>
    </Tooltip>
  );
}

export function FailedDeliveryCallout({
  board,
  post,
}: {
  board: Board;
  post: Pick<BoardRow, "seq" | "delivery_refusal">;
}) {
  const runtime = useRuntimeClient();
  const retry = useMutation({
    mutationFn: () => runtime.call(api.retryBoardMessage, { boardId: board.id, seq: post.seq }),
  });
  const reason = post.delivery_refusal ?? "the coordinator chat didn't get this.";
  return (
    <div
      role="status"
      data-no-thread-open
      className="border-destructive/30 bg-destructive-tint mt-2 flex w-fit max-w-full flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border px-2.5 py-2 text-xs"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <AlertCircle size={14} className="text-destructive mt-0.5 shrink-0" aria-hidden />
        <div className="min-w-0 leading-relaxed">
          <p className="text-foreground wrap-anywhere">
            <span className="text-destructive font-medium">Not delivered:</span> {reason}
          </p>
          {retry.error && (
            <p role="alert" className="text-destructive mt-0.5 font-medium">
              {getErrorMessage(retry.error)}
            </p>
          )}
        </div>
      </div>
      {!board.read_only && (
        <button
          type="button"
          className="control-interaction bg-destructive-surface text-destructive-foreground hover:bg-destructive/90 active:bg-destructive/80 focus-visible:ring-destructive-ring inline-flex h-6 shrink-0 items-center rounded-md px-2.5 text-xs font-medium pointer-coarse:min-h-8"
          disabled={retry.isPending}
          onClick={() => retry.mutate()}
        >
          Send again
        </button>
      )}
    </div>
  );
}

export function BoardReceipt({
  board,
  post,
  placement = "body",
}: {
  board: Board;
  post: BoardRow;
  placement?: "header" | "body";
}) {
  if (!post.delivery) return null;
  if (placement === "header") return <HeaderReceipt board={board} post={post} />;
  if (post.delivery !== "not_delivered") return null;
  return <FailedDeliveryCallout board={board} post={post} />;
}
