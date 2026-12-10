import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Maximize2 } from "lucide-react";
import { api } from "@shared/api";
import { Skeleton } from "@/components/ui/skeleton";
import { ArtifactFrame } from "@/features/artifacts";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import { cn } from "@/shared/lib/utils";
import { humanizeArtifactName, type BoardArtifact } from "./postFiles";
import { BoardArtifactModal } from "./BoardArtifactModal";

export function BoardArtifacts({
  boardId,
  artifacts,
  active,
  select,
}: {
  boardId: string;
  artifacts: BoardArtifact[];
  active: BoardArtifact | null;
  select: (artifact: BoardArtifact | null) => void;
}) {
  if (!artifacts.length) return null;

  return (
    <>
      <div className="mt-2.5 flex max-w-[520px] flex-col gap-2.5">
        {artifacts.map((artifact) => (
          <BoardArtifactCard
            key={artifact.id}
            boardId={boardId}
            artifact={artifact}
            isOpen={active?.id === artifact.id}
            onOpen={() => select(artifact)}
          />
        ))}
      </div>

      <BoardArtifactModal boardId={boardId} artifact={active} close={() => select(null)} />
    </>
  );
}

function BoardArtifactCard({
  boardId,
  artifact,
  isOpen,
  onOpen,
}: {
  boardId: string;
  artifact: BoardArtifact;
  isOpen: boolean;
  onOpen: () => void;
}) {
  const runtime = useRuntimeClient();
  const stageRef = useRef<HTMLDivElement>(null);
  const noObserver = typeof IntersectionObserver === "undefined";
  const [hasEntered, setHasEntered] = useState(noObserver);
  const [inView, setInView] = useState(noObserver);

  // Keep IntersectionObserver active so offscreen cards unmount their live iframe
  // while keeping the fetched HTML cached in TanStack Query once entered.
  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const intersecting = entries.some((entry) => entry.isIntersecting);
        setInView(intersecting);
        if (intersecting) setHasEntered(true);
      },
      { rootMargin: "400px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const { data, isLoading, error } = useQuery({
    queryKey: [api.boardAttachmentText.name, boardId, artifact.id],
    queryFn: () => runtime.call(api.boardAttachmentText, { boardId, attachmentId: artifact.id }),
    enabled: hasEntered,
    staleTime: Infinity,
  });

  const displayTitle = data?.title || humanizeArtifactName(artifact.name);

  return (
    <div
      data-no-thread-open="true"
      className={cn(
        "group/artifact bg-bg-surface border-border-subtle hover:border-border-default relative flex w-full flex-col overflow-hidden rounded-xl border text-left transition-colors",
        isOpen && "border-border-strong"
      )}
    >
      <div
        ref={stageRef}
        aria-hidden
        className="bg-background pointer-events-none relative aspect-[16/10] w-full overflow-hidden select-none"
      >
        {!hasEntered || isLoading ? (
          <Skeleton className="h-full w-full rounded-none" />
        ) : error || !data ? (
          <div className="text-text-muted flex h-full items-center justify-center px-4 text-xs">
            Preview unavailable
          </div>
        ) : inView ? (
          <>
            <ArtifactFrame
              html={data.content}
              title={displayTitle}
              pageKey={`board-att-${artifact.id}`}
              thumbnail
              disableScripts
              scaled
              interactive={false}
              className="h-full w-full"
            />
            <div className="from-bg-surface/90 via-bg-surface/20 pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t to-transparent" />
          </>
        ) : null}
      </div>

      <div className="border-border-subtle bg-bg-surface flex items-center justify-between gap-2.5 border-t px-3.5 py-2.5">
        <button
          type="button"
          onClick={onOpen}
          aria-label={`Open ${displayTitle}`}
          className="text-foreground focus-visible:after:ring-ring/60 min-w-0 flex-1 cursor-pointer truncate text-left text-sm font-medium outline-none after:absolute after:inset-0 after:rounded-xl after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-inset"
        >
          {displayTitle}
        </button>
        <Maximize2
          size={14}
          aria-hidden
          className="text-text-muted group-hover/artifact:text-foreground pointer-events-none shrink-0 transition-colors"
        />
      </div>
    </div>
  );
}
