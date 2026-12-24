import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { JumpToLatest } from "@/components/ui/jump-to-latest";
import { useAutoScroll } from "@/features/session/hooks/useAutoScroll";
import type { BoardPost } from "@shared/boards";

export function BoardScroll({
  label,
  posts,
  earlier,
  before,
  jump,
  page,
  children,
}: {
  label: string;
  posts: readonly BoardPost[];
  earlier?: number;
  before?: number;
  jump?: { seq: number; done: () => void };
  page: (before?: number) => void;
  children: ReactNode;
}) {
  const id = useId();
  const container = useRef<HTMLDivElement>(null);
  const newest = posts.at(-1);
  const {
    showScrollButton,
    handleScrollToBottomClick,
    transcriptRef,
    stopChase,
    preserveScrollPosition,
  } = useAutoScroll({
    running: false,
    // The sequence still advances when a new post replaces the oldest row of a full page.
    contentCount: newest?.seq ?? 0,
    lastContentId: newest?.id ?? null,
    messagesContainerRef: container,
    userSendCount: 0,
  });
  useLayoutEffect(() => {
    const el = container.current;
    if (!el) return;
    if (before) {
      preserveScrollPosition(() => {
        el.scrollTop = 0;
      });
    } else {
      el.scrollTop = el.scrollHeight;
      handleScrollToBottomClick();
    }
  }, [before, preserveScrollPosition, handleScrollToBottomClick]);
  useLayoutEffect(() => {
    if (!jump) return;
    const pane = container.current;
    const row = pane?.querySelector<HTMLElement>(`article[data-seq="${jump.seq}"]`);
    if (!row && before !== jump.seq + 1) {
      // The board counts older replies too. Read the page ending at this question directly.
      page(jump.seq + 1);
      return;
    }
    if (row && pane) {
      preserveScrollPosition(() => {
        row.scrollIntoView({ block: row.offsetHeight > pane.clientHeight ? "start" : "center" });
        row.focus({ preventScroll: true });
      });
    }
    jump.done();
  }, [jump, before, page, preserveScrollPosition]);
  return (
    // Its own layer: the jump button stays under the composer's @ list, which overlaps the feed.
    <div className="relative isolate min-h-0 flex-1">
      <div
        id={id}
        role="region"
        aria-label={label}
        ref={container}
        onWheel={stopChase}
        onTouchStart={stopChase}
        onKeyDown={stopChase}
        className="scroll-fade h-full overflow-y-auto overscroll-contain"
      >
        <div ref={transcriptRef} className="flex min-h-full flex-col pb-3">
          {(earlier || before) && (
            <nav
              aria-label={label + " pages"}
              className="text-text-secondary flex justify-center gap-4 px-4 pt-2 text-xs"
            >
              {earlier && (
                <button
                  type="button"
                  className="py-2 hover:underline"
                  onClick={() => page(earlier)}
                >
                  Load earlier
                </button>
              )}
              {before && (
                <button type="button" className="py-2 hover:underline" onClick={() => page()}>
                  Back to latest
                </button>
              )}
            </nav>
          )}
          {children}
        </div>
      </div>
      <JumpToLatest visible={showScrollButton} onClick={handleScrollToBottomClick} controls={id} />
    </div>
  );
}
