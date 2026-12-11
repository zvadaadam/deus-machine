import { useEffect, useRef, useState } from "react";
import { Layers, Loader2, Sparkles, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { ArtifactSummary } from "@shared/artifacts";
import { getErrorMessage } from "@shared/lib/errors";
import { Button } from "@/components/ui/button";
import { cn } from "@/shared/lib/utils";
import {
  useArtifactVersionHtml,
  useDeleteArtifact,
  useWorkspaceArtifacts,
} from "../api/artifacts.queries";
import { ArtifactErrorsButton } from "./ArtifactErrorsButton";
import { ArtifactFrame } from "./ArtifactFrame";
import { ArtifactViewerModal } from "./ArtifactViewerModal";

interface ArtifactsTabViewProps {
  workspaceId: string;
}

function formatRelative(ms: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function ArtifactGridCard({
  artifact,
  workspaceId,
  onOpen,
  onDelete,
}: {
  artifact: ArtifactSummary;
  workspaceId: string;
  onOpen: (artifact: ArtifactSummary) => void;
  onDelete: (artifact: ArtifactSummary) => void;
}) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pageErrors, setPageErrors] = useState<string[]>([]);

  useEffect(() => {
    const el = cardRef.current;
    if (!el || visible || typeof IntersectionObserver === "undefined") {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "160px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  const { data: versionData } = useArtifactVersionHtml(
    visible ? artifact.id : null,
    artifact.latestVersion
  );

  return (
    <div
      ref={cardRef}
      className="group border-border bg-bg-surface hover:border-foreground/25 relative flex flex-col overflow-hidden rounded-xl border text-left transition-colors"
    >
      {/* Edge-to-edge 2x scaled live preview */}
      <div className="bg-background border-border/60 relative aspect-[16/10] w-full overflow-hidden border-b">
        {versionData?.html ? (
          <ArtifactFrame
            html={versionData.html}
            title={artifact.title}
            pageKey={`tab-${artifact.id}`}
            version={artifact.latestVersion}
            thumbnail
            scaled
            interactive={false}
            onPageErrors={setPageErrors}
            className="h-full w-full"
          />
        ) : (
          <div className="text-muted-foreground/50 flex h-full w-full items-center justify-center">
            <Sparkles className="h-5 w-5" />
          </div>
        )}
      </div>

      {/* Footer metadata */}
      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <button
          type="button"
          onClick={() => onOpen(artifact)}
          className="min-w-0 flex-1 text-left outline-none after:absolute after:inset-0"
        >
          <div className="text-foreground group-hover:text-primary truncate text-xs font-medium transition-colors">
            {artifact.title}
          </div>
          <div className="text-muted-foreground mt-0.5 flex items-center gap-1.5 text-[11px]">
            <span className="truncate font-mono">{artifact.directory}</span>
            <span>·</span>
            <span className="shrink-0">{formatRelative(artifact.publishedAtMs)}</span>
          </div>
        </button>
        <div className="relative z-10 flex shrink-0 items-center gap-1">
          <ArtifactErrorsButton
            errors={pageErrors}
            workspaceId={workspaceId}
            title={artifact.title}
            directory={artifact.directory}
            version={artifact.latestVersion}
          />
          <span className="bg-muted text-muted-foreground pointer-events-none rounded px-1.5 py-0.5 font-mono text-[10px]">
            v{artifact.latestVersion}
          </span>
          {confirmDelete ? (
            <div className="flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
              <Button
                variant="destructive"
                size="xs"
                className="h-5 px-1.5 text-[10px]"
                onClick={() => {
                  setConfirmDelete(false);
                  onDelete(artifact);
                }}
              >
                Delete
              </Button>
              <Button
                variant="ghost"
                size="xs"
                className="h-5 px-1 text-[10px]"
                onClick={() => setConfirmDelete(false)}
              >
                Cancel
              </Button>
            </div>
          ) : (
            <Button
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground hover:text-destructive opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
              title="Delete artifact"
              aria-label={`Delete ${artifact.title}`}
              onClick={(e) => {
                e.stopPropagation();
                setConfirmDelete(true);
              }}
            >
              <Trash2 className="h-3 w-3" />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

export function ArtifactsTabView({ workspaceId }: ArtifactsTabViewProps) {
  const { data: artifacts = [], isLoading } = useWorkspaceArtifacts(workspaceId);
  const deleteArtifact = useDeleteArtifact();
  const [activeArtifact, setActiveArtifact] = useState<ArtifactSummary | null>(null);

  const handleDelete = async (artifact: ArtifactSummary) => {
    try {
      await deleteArtifact.mutateAsync({ artifactId: artifact.id });
      toast.success(`Deleted "${artifact.title}"`);
    } catch (error) {
      toast.error(`Couldn't delete artifact: ${getErrorMessage(error)}`);
    }
  };

  return (
    <div className="bg-background flex h-full min-h-0 flex-col">
      <div className="border-border flex h-10 shrink-0 items-center justify-between border-b px-3.5">
        <div className="flex items-center gap-2">
          <Layers className="text-muted-foreground h-3.5 w-3.5" />
          <span className="text-foreground text-xs font-medium">Artifacts</span>
          {artifacts.length > 0 && (
            <span className="bg-muted text-muted-foreground rounded-full px-1.5 py-0.5 font-mono text-[10px]">
              {artifacts.length}
            </span>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3.5">
        {isLoading ? (
          <div className="text-muted-foreground flex h-40 items-center justify-center gap-2 text-xs">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>Loading artifacts…</span>
          </div>
        ) : artifacts.length === 0 ? (
          <div className="border-border/70 bg-bg-surface/40 mx-auto mt-10 flex max-w-sm flex-col items-center rounded-xl border border-dashed px-6 py-8 text-center">
            <Sparkles className="text-muted-foreground/70 mb-2.5 h-6 w-6" />
            <h3 className="text-foreground text-sm font-medium">No artifacts yet</h3>
            <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
              Ask any agent to build an interactive diagram, UI mockup, dashboard, comparison, or
              slide deck — or type <span className="text-foreground font-mono">@</span> in chat to
              pick a template.
            </p>
          </div>
        ) : (
          <div className={cn("grid gap-3", "grid-cols-[repeat(auto-fill,minmax(240px,1fr))]")}>
            {artifacts.map((artifact) => (
              <ArtifactGridCard
                key={artifact.id}
                artifact={artifact}
                workspaceId={workspaceId}
                onOpen={(item) => setActiveArtifact(item)}
                onDelete={(item) => void handleDelete(item)}
              />
            ))}
          </div>
        )}
      </div>

      <ArtifactViewerModal
        artifactId={activeArtifact?.id ?? null}
        initialVersion={activeArtifact?.latestVersion}
        open={Boolean(activeArtifact)}
        onOpenChange={(open) => {
          if (!open) setActiveArtifact(null);
        }}
      />
    </div>
  );
}
