import type { RefObject } from "react";
import { Hash } from "lucide-react";
import { channelName, type BoardDetail, type BoardQuestion } from "@shared/boards";
import { AnimatedTitle } from "@/components/ui/animated-title";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { BoardQuestions } from "./BoardQuestions";

export function BoardHeader({
  board,
  onJump,
  aboutOpen,
  onAbout,
  nameButton,
}: {
  board: BoardDetail;
  onJump: (question: BoardQuestion) => void;
  aboutOpen: boolean;
  onAbout: () => void;
  nameButton: RefObject<HTMLButtonElement>;
}) {
  const channel = channelName(board.name);
  return (
    <header className="border-border-subtle @container flex h-11 shrink-0 items-center gap-2 border-b px-3 md:px-4">
      <SidebarTrigger className="shrink-0 md:hidden" />
      <h1 className="text-foreground flex min-w-0 text-base font-semibold">
        <button
          ref={nameButton}
          type="button"
          title={`About #${channel}`}
          aria-expanded={aboutOpen}
          // Leaves the caret in a half-written reply, which the panel hands focus back to.
          onMouseDown={(event) => event.preventDefault()}
          onClick={onAbout}
          className="control-interaction hover:bg-control-hover aria-expanded:bg-control-hover relative -mx-1 flex h-7 min-w-0 items-center gap-1 rounded-md px-1 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-2"
        >
          <Hash aria-hidden className="size-4 shrink-0" />
          <span className="truncate">
            <AnimatedTitle text={channel} entityId={board.id} />
          </span>
        </button>
      </h1>
      <div className="ml-auto flex shrink-0">
        <BoardQuestions board={board} onJump={onJump} />
      </div>
    </header>
  );
}
