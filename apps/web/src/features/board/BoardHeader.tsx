import { ArrowLeft, Hash, PanelRightClose, PanelRightOpen } from "lucide-react";
import { channelName, type BoardDetail, type BoardQuestion } from "@shared/boards";
import { AnimatedTitle } from "@/components/ui/animated-title";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { BoardQuestions } from "./BoardQuestions";

/** Leads back from what covers the channel on a phone. */
export const BackToChannel = ({ onClick }: { onClick: () => void }) => (
  <button
    type="button"
    aria-label="Back to channel"
    onClick={onClick}
    className="control-interaction hover:bg-control-hover -ml-1 grid size-8 shrink-0 place-items-center rounded-md pointer-coarse:size-11"
  >
    <ArrowLeft aria-hidden size={16} />
  </button>
);

/** The channel's own line. Its last button shows and hides the panel, as a chat's does for its workspace. */
export function BoardHeader({
  board,
  onJump,
  panelOpen,
  onPanel,
}: {
  board: BoardDetail;
  onJump: (question: BoardQuestion) => void;
  panelOpen: boolean;
  onPanel: () => void;
}) {
  const channel = channelName(board.name);
  const PanelIcon = panelOpen ? PanelRightClose : PanelRightOpen;
  const label = panelOpen ? "Hide panel" : "Show panel";
  return (
    <header className="border-border-subtle @container flex h-11 shrink-0 items-center gap-2 border-b px-3 md:px-4">
      <SidebarTrigger className="shrink-0 md:hidden" />
      <h1 className="text-foreground flex min-w-0 items-center gap-1 text-base font-semibold">
        <Hash aria-hidden className="size-4 shrink-0" />
        <span className="truncate">
          <AnimatedTitle text={channel} entityId={board.id} />
        </span>
      </h1>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <BoardQuestions board={board} onJump={onJump} />
        <button
          type="button"
          aria-label={label}
          title={label}
          onClick={onPanel}
          className="control-interaction text-text-muted hover:text-text-secondary hover:bg-control-hover active:bg-control-pressed -mr-1.5 grid size-7 shrink-0 place-items-center rounded-lg pointer-coarse:size-11"
        >
          <PanelIcon aria-hidden className="size-4" />
        </button>
      </div>
    </header>
  );
}
