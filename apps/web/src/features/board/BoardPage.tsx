import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { channelName, type BoardDetail, type BoardQuestion } from "@shared/boards";
import { getErrorMessage } from "@shared/lib/errors";
import { SidebarInset } from "@/components/ui/sidebar";
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from "@/components/ui/resizable";
import { useUnreadStore } from "@/features/session/store/unreadStore";
import type { SidebarProfile } from "@/features/sidebar/model/types";
import { AnimatePresence, m } from "framer-motion";
import { tempo } from "@/shared/lib/tempo";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/shared/lib/utils";
import { openBoard, type BoardLink } from "./address";
import { BoardAvatar } from "./BoardAvatar";
import { BoardFileViewer } from "./BoardFileViewer";
import { BoardWorkspaceProvider, useCoordinatorWorking } from "./workspaces";
import { BoardPanel } from "./BoardPanel";
import { BackToChannel, BoardHeader } from "./BoardHeader";
import { BoardQuestions } from "./BoardQuestions";
import { ArtifactDraftContext } from "@/features/artifacts/lib/artifactDraft";
import { BoardComposer, boardClosed, boardComposerId } from "./BoardComposer";
import { CopyThreadLinkButton } from "./CopyThreadLink";
import { BoardRows, replyCount } from "./BoardMessage";
import { BoardScroll } from "./BoardScroll";
import { boardThreadSeenKey, useBoardChannel, useBoardThread, useBoardSeenScope } from "./queries";
import { boardViewActions, useBoardView } from "./view";

function LoadingRows({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className="space-y-6 p-4">
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex gap-3" aria-hidden>
          <Skeleton className="size-8" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-4 w-3/4" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** An empty board made from "New board", its words beside the composer they point to. */
function Welcome({ board }: { board: BoardDetail }) {
  return (
    <div className="mt-auto px-4 pt-6 pb-3">
      <BoardAvatar kind="bot" board={board} className="size-10" />
      <h2 className="text-foreground mt-3 text-2xl font-semibold wrap-anywhere">
        Welcome to #{channelName(board.name)}
      </h2>
      {!boardClosed(board) && (
        <p className="text-text-secondary mt-1.5 max-w-md text-base">
          Describe the work here. Your coordinator starts a workspace for each task and posts
          updates on this board.
        </p>
      )}
    </div>
  );
}

/** Says that the chat the board delivers to is working. Its room stays, so nothing moves. */
function CoordinatorWorking({ board }: { board: BoardDetail }) {
  const working = useCoordinatorWorking(board);
  return (
    <p role="status" className="text-text-muted h-4 shrink-0 px-4 text-xs">
      <AnimatePresence initial={false}>
        {working && (
          <m.span
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: tempo.fast.exit }}
            transition={tempo.fast}
          >
            The coordinator is working…
          </m.span>
        )}
      </AnimatePresence>
    </p>
  );
}

/** Marks the posts up to `seq` seen, now or once the window is in front. */
function useSeen(mark: "seeBoard" | "seeBoardThread", key: string, seq: number | undefined) {
  useEffect(() => {
    if (seq === undefined) return;
    const seen = () => {
      if (!document.hidden) useUnreadStore.getState()[mark](key, seq);
    };
    seen();
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, [mark, key, seq]);
}

type JumpTarget = Pick<BoardQuestion, "thread" | "seq">;
type Jump = JumpTarget & { done: () => void };

function ThreadPane({
  board,
  profile,
  thread,
  compact,
  jump,
  onJump,
}: {
  board: BoardDetail;
  profile: SidebarProfile;
  thread: number;
  compact: boolean;
  jump?: Jump;
  onJump: (target: JumpTarget) => void;
}) {
  const [before, page] = useState<number>();
  const latest = useCallback(() => page(undefined), []);
  const { data, error } = useBoardThread({ boardId: board.id, thread, before });
  const seenScope = useBoardSeenScope();
  const newest = data && Math.max(data.root.seq, data.replies.at(-1)?.seq ?? 0);
  useSeen(
    "seeBoardThread",
    boardThreadSeenKey(seenScope, board.id, thread),
    before || jump ? undefined : newest
  );
  return (
    <aside
      aria-label="Thread"
      className={cn(
        "bg-bg-surface flex h-full min-w-0 flex-col",
        !compact && "border-border-subtle border-l"
      )}
    >
      <header
        className={cn(
          "border-border-subtle @container flex h-11 shrink-0 items-center border-b",
          compact ? "gap-1 px-2" : "gap-2 px-4"
        )}
      >
        {compact && <BackToChannel onClick={() => openBoard(board.id)} />}
        <h2 className="text-foreground text-base font-semibold">Thread</h2>
        <span className="text-text-muted min-w-0 truncate text-xs tabular-nums">#{thread}</span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {compact && <BoardQuestions board={board} onJump={onJump} />}
          <CopyThreadLinkButton
            boardId={board.id}
            thread={thread}
            variant={compact ? "icon" : "header"}
          />
          {!compact && (
            <button
              type="button"
              aria-label="Close thread"
              className="hover:bg-control-hover grid size-8 place-items-center rounded-md pointer-coarse:size-11"
              onClick={() => openBoard(board.id)}
            >
              <X size={16} />
            </button>
          )}
        </div>
      </header>
      {data ? (
        <>
          <ArtifactDraftContext.Provider
            value={{
              kind: "reply",
              composerId: boardClosed(board) ? null : boardComposerId(board.id, thread),
            }}
          >
            <BoardScroll
              label="Thread messages"
              jump={jump}
              posts={data.replies}
              before={before}
              page={page}
              earlier={data.hasEarlier ? data.replies[0]?.seq : undefined}
            >
              <BoardRows
                board={board}
                profile={profile}
                posts={[data.root]}
                seenScope={seenScope}
              />
              <p className="text-text-muted px-4 pt-4 text-xs font-medium">
                {replyCount(data.root.reply_count)}
              </p>
              <BoardRows
                key={before ?? "latest"}
                board={board}
                profile={profile}
                posts={data.replies}
                onQuestion={(seq) => onJump({ thread, seq })}
                seenScope={seenScope}
                previousDate={data.root.created_at}
              />
            </BoardScroll>
          </ArtifactDraftContext.Provider>
          <BoardComposer board={board} thread={thread} posts={data.replies} onPosted={latest} />
        </>
      ) : error ? (
        <p role="status" className="text-text-muted p-4 text-sm">
          {getErrorMessage(error)}
        </p>
      ) : (
        <LoadingRows label="Loading thread" />
      )}
    </aside>
  );
}

/**
 * A pane that slides in over what is there, and away again. Every opening is a new pane:
 * framer-motion 12 finishes an exit it is told to stop once that exit's time is up, and a pane
 * brought back at that moment is never removed when it leaves again.
 */
function SlideOver({ open, children }: { open: boolean; children: ReactNode }) {
  const [last, setLast] = useState({ open, count: 0 });
  if (last.open !== open) setLast({ open, count: last.count + Number(open) });
  return (
    <AnimatePresence initial={false}>
      {open && (
        <m.div
          key={last.count}
          className="absolute inset-0 z-10"
          initial={{ x: "100%" }}
          animate={{ x: 0 }}
          exit={{ x: "100%", transition: tempo.slow.exit }}
          transition={tempo.slow}
        >
          {children}
        </m.div>
      )}
    </AnimatePresence>
  );
}

type BoardPageProps = { address: BoardLink; profile: SidebarProfile };
function Channel({
  address: { boardId, thread },
  profile,
  compact,
}: BoardPageProps & { compact: boolean }) {
  const [before, page] = useState<number>();
  const latest = useCallback(() => page(undefined), []);
  const { data, error } = useBoardChannel({ boardId, before });
  const [jump, setJump] = useState<Jump>();
  // Beside the channel the panel is there unless the person hid it. Over it (a phone) it is opened each time,
  // and a thread puts it away.
  const hidden = useBoardView((view) => view.panelHidden);
  const [over, setOver] = useState(false);
  if (over && (thread || !compact)) setOver(false);
  const panelOpen = !thread && (compact ? over : !hidden);
  const togglePanel = () => {
    if (thread) openBoard(boardId);
    if (compact) setOver(!panelOpen);
    else boardViewActions.setPanelHidden(panelOpen);
  };
  const openThread = (seq: number) => openBoard(boardId, seq);
  const jumpTo = ({ thread, seq }: JumpTarget) => {
    setJump({ thread, seq, done: () => setJump(undefined) });
    openThread(thread);
  };
  const covered = compact && (!!thread || panelOpen);
  const seenScope = useBoardSeenScope();
  useSeen("seeBoard", seenScope + boardId, before || covered ? undefined : data?.board.last_seq);
  useEffect(() => {
    if (!covered && !thread) return;
    const close = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        document.querySelector('[role="dialog"], [role="menu"]')
      )
        return;
      if (thread) openBoard(boardId);
      else setOver(false);
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [boardId, thread, covered]);
  if (data === undefined && !error) return <LoadingRows label="Loading board" />;
  if (!data)
    return (
      <p role="status" className="text-text-muted p-6 text-sm">
        {error ? getErrorMessage(error) : "This board no longer exists."}
      </p>
    );
  const { board, posts } = data;
  const threadPane = !!thread && (
    <ThreadPane
      key={thread}
      board={board}
      profile={profile}
      thread={thread}
      compact={compact}
      jump={jump?.thread === thread ? jump : undefined}
      onJump={jumpTo}
    />
  );
  const channel = (
    <main className="flex h-full w-full min-w-0 flex-col">
      <BoardHeader board={board} onJump={jumpTo} panelOpen={panelOpen} onPanel={togglePanel} />
      <BoardFileViewer board={board} />
      <div className="mx-auto flex min-h-0 w-full max-w-[880px] flex-1 flex-col">
        <ArtifactDraftContext.Provider
          value={{
            kind: "channel",
            composerId: boardClosed(board) ? null : boardComposerId(board.id),
          }}
        >
          <BoardScroll
            label="Channel messages"
            posts={posts}
            before={before}
            page={page}
            earlier={posts[0] && posts[0].seq > 1 ? posts[0].seq : undefined}
          >
            {!posts.length && <Welcome board={board} />}
            <BoardRows
              key={before ?? "latest"}
              board={board}
              profile={profile}
              posts={posts}
              channel
              onThread={openThread}
              selected={thread}
              seenScope={seenScope}
            />
          </BoardScroll>
        </ArtifactDraftContext.Provider>
        {!boardClosed(board) && <CoordinatorWorking board={board} />}
        <BoardComposer board={board} posts={posts} onPosted={latest} />
      </div>
    </main>
  );
  if (compact)
    return (
      <>
        <div className="h-full min-h-0" {...(covered && { inert: "" })} aria-hidden={covered}>
          {channel}
        </div>
        <SlideOver open={covered}>
          {threadPane || <BoardPanel board={board} onBack={() => setOver(false)} />}
        </SlideOver>
      </>
    );
  return (
    <ResizablePanelGroup direction="horizontal" autoSaveId="board-thread">
      <ResizablePanel id="board-channel" order={1} defaultSize={55} minSize={25}>
        {channel}
      </ResizablePanel>
      {/* One column: the panel, and a thread over it. Both have the width the person gave it. */}
      {(threadPane || !hidden) && (
        <>
          <ResizableHandle />
          <ResizablePanel id="board-thread" order={2} defaultSize={45} minSize={25}>
            <div className="relative h-full overflow-clip">
              {!hidden && (
                <div className="h-full" {...(threadPane && { inert: "" })}>
                  <BoardPanel board={board} />
                </div>
              )}
              <SlideOver open={!!threadPane}>{threadPane}</SlideOver>
            </div>
          </ResizablePanel>
        </>
      )}
    </ResizablePanelGroup>
  );
}

export function BoardPage(props: BoardPageProps) {
  const container = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState<boolean>();
  useLayoutEffect(() => {
    const element = container.current!;
    const measure = () => setCompact(element.clientWidth < 840);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <SidebarInset className="min-w-0">
      <div
        ref={container}
        className="border-border-subtle bg-bg-surface relative flex h-full min-h-0 flex-1 flex-col overflow-hidden rounded-xl border"
      >
        {compact !== undefined && (
          <BoardWorkspaceProvider>
            <Channel {...props} compact={compact} />
          </BoardWorkspaceProvider>
        )}
      </div>
    </SidebarInset>
  );
}
