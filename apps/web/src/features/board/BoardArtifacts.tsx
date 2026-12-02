import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Maximize2 } from "lucide-react";
import { api } from "@shared/api";
import { Skeleton } from "@/components/ui/skeleton";
import { SandboxedHtmlFrame } from "@/features/file-browser/ui/SandboxedHtmlFrame";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import { cn } from "@/shared/lib/utils";
import { humanizeArtifactName, type BoardArtifact } from "./postFiles";
import { BoardArtifactModal } from "./BoardArtifactModal";

const VIRTUAL_PREVIEW_WIDTH = 960;
const DEFAULT_STAGE_SIZE = { width: 440, height: 210 };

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
      <div className="mt-2.5 flex max-w-[440px] flex-col gap-2.5">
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
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [stageSize, setStageSize] = useState(DEFAULT_STAGE_SIZE);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || visible || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        setStageSize((prev) =>
          prev.width === el.clientWidth && prev.height === el.clientHeight
            ? prev
            : { width: el.clientWidth, height: el.clientHeight }
        );
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const { data, isLoading, error } = useQuery({
    queryKey: [api.boardAttachmentText.name, boardId, artifact.id],
    queryFn: () => runtime.call(api.boardAttachmentText, { boardId, attachmentId: artifact.id }),
    enabled: visible,
    staleTime: Infinity,
  });

  const displayTitle = data?.title || humanizeArtifactName(artifact.name);
  const scale = stageSize.width / VIRTUAL_PREVIEW_WIDTH;
  const virtualHeight = Math.ceil(stageSize.height / scale);

  return (
    <button
      type="button"
      data-no-thread-open="true"
      onClick={onOpen}
      aria-label={`Open ${displayTitle}`}
      className={cn(
        "control-interaction group/artifact bg-bg-surface border-border-subtle hover:border-border-default flex w-full flex-col overflow-hidden rounded-xl border text-left transition-colors",
        isOpen && "border-border-strong"
      )}
    >
      <div ref={stageRef} className="bg-bg-base relative h-[210px] w-full overflow-hidden">
        {!visible || isLoading ? (
          <Skeleton className="h-full w-full rounded-none" />
        ) : error || !data ? (
          <div className="text-text-muted flex h-full items-center justify-center px-4 text-xs">
            Preview unavailable
          </div>
        ) : (
          <>
            <div
              className="pointer-events-none absolute top-0 left-0 origin-top-left select-none"
              style={{
                width: `${VIRTUAL_PREVIEW_WIDTH}px`,
                height: `${virtualHeight}px`,
                transform: `scale(${scale})`,
              }}
            >
              <SandboxedHtmlFrame html={data.content} title={displayTitle} thumbnail />
            </div>
            <div
              aria-hidden
              className="from-bg-surface/90 via-bg-surface/20 pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t to-transparent"
            />
          </>
        )}
      </div>

      <div className="border-border-subtle bg-bg-surface flex items-center justify-between gap-2.5 border-t px-3.5 py-2.5">
        <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">
          {displayTitle}
        </span>
        <Maximize2
          size={14}
          aria-hidden
          className="text-text-muted group-hover/artifact:text-foreground shrink-0 transition-colors"
        />
      </div>
    </button>
  );
}
