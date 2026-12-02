import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Code2 } from "lucide-react";
import { api } from "@shared/api";
import type { BoardAttachmentText } from "@shared/boards";
import { cn } from "@/shared/lib/utils";
import { formatArtifactBytes, type BoardArtifact } from "./postFiles";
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
      <div className="mt-2 flex max-w-xl flex-col gap-2">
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
  const queryClient = useQueryClient();
  const cached = queryClient.getQueryData<BoardAttachmentText>([
    api.boardAttachmentText.name,
    boardId,
    artifact.id,
  ]);
  const displayTitle = cached?.title || artifact.name;
  return (
    <button
      type="button"
      data-no-thread-open="true"
      onClick={onOpen}
      aria-label={`Open HTML artifact ${displayTitle}`}
      className={cn(
        "control-interaction group/artifact bg-bg-elevated/80 border-border-default hover:border-border-strong hover:bg-bg-raised flex w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors",
        isOpen && "border-accent-blue/60 bg-bg-raised"
      )}
    >
      <span className="bg-accent-blue-surface text-accent-blue border-accent-blue/25 flex size-9 shrink-0 items-center justify-center rounded-lg border">
        <Code2 className="size-4" aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="text-foreground block truncate text-sm font-medium">{displayTitle}</span>
        <span className="text-text-muted flex items-center gap-1.5 text-xs">
          <span className="truncate">{artifact.name}</span>
          {cached && (
            <>
              <span aria-hidden>·</span>
              <span className="shrink-0 tabular-nums">{formatArtifactBytes(cached.sizeBytes)}</span>
            </>
          )}
          <span aria-hidden>·</span>
          <span className="text-accent-blue shrink-0 font-medium">Interactive HTML</span>
        </span>
      </span>
      <span className="text-text-muted group-hover/artifact:text-foreground bg-bg-surface border-border-subtle inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium">
        <span>Open</span>
        <ArrowUpRight className="size-3.5" aria-hidden />
      </span>
    </button>
  );
}
