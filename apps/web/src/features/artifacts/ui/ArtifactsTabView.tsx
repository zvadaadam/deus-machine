import { useRef, useState } from "react";
import { useInView } from "framer-motion";
import { Layers, LayoutGrid, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { ArtifactSummary } from "@shared/artifacts";
import { getErrorMessage } from "@shared/lib/errors";
import { Button } from "@/components/ui/button";
import { uiActions } from "@/shared/stores/uiStore";
import { formatArtifactDate } from "../lib/formatArtifactDate";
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

function browseTemplates() {
  uiActions.setActiveSettingsSection("artifacts");
  uiActions.openSettings();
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
  const visible = useInView(cardRef, {
    once: true,
    margin: "160px",
    initial: typeof IntersectionObserver === "undefined",
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pageErrors, setPageErrors] = useState<string[]>([]);

  const { data: versionData } = useArtifactVersionHtml(
    visible ? artifact.id : null,
    artifact.latestVersion
  );

  return (
    <div
      ref={cardRef}
      className="group border-border-default bg-bg-surface hover:border-border-strong @container relative isolate flex min-w-0 flex-col overflow-hidden rounded-xl border text-left shadow-xs transition-colors"
    >
      {/* Edge-to-edge 2x scaled live preview */}
      <div className="bg-background border-border-subtle relative aspect-[4/3] w-full overflow-hidden border-b @min-[300px]:aspect-video">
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
            <Layers className="h-5 w-5" />
          </div>
        )}
      </div>

      {/* Footer metadata */}
      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <button
          type="button"
          onClick={() => onOpen(artifact)}
          title={artifact.title}
          className="focus-visible:after:ring-ring min-w-0 flex-1 text-left outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-inset"
        >
          <div className="text-foreground truncate text-base font-medium">{artifact.title}</div>
          <div
            title={artifact.directory}
            className="text-text-tertiary mt-0.5 flex items-center gap-1.5 text-sm tabular-nums"
          >
            <span>v{artifact.latestVersion}</span>
            <span aria-hidden>·</span>
            <time className="truncate" dateTime={new Date(artifact.publishedAtMs).toISOString()}>
              {formatArtifactDate(artifact.publishedAtMs)}
            </time>
            <span className="sr-only">{artifact.directory}</span>
          </div>
        </button>
        <div className="relative z-10 flex shrink-0 items-center gap-1">
          {!confirmDelete && (
            <ArtifactErrorsButton
              errors={pageErrors}
              workspaceId={workspaceId}
              title={artifact.title}
              directory={artifact.directory}
              version={artifact.latestVersion}
            />
          )}
          {confirmDelete ? (
            <div className="flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
              <Button
                variant="destructive"
                size="xs"
                className="px-2 pointer-coarse:h-11"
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
                className="px-2 pointer-coarse:h-11"
                onClick={() => setConfirmDelete(false)}
              >
                Cancel
              </Button>
            </div>
          ) : (
            <Button
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground hover:text-destructive opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:size-11 pointer-coarse:opacity-100"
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
  const { data: artifacts = [], isLoading, isError, refetch } = useWorkspaceArtifacts(workspaceId);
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
      <header className="border-border-subtle flex min-h-11 shrink-0 items-center gap-2 border-b px-4">
        <Layers className="text-text-secondary size-4" aria-hidden />
        <h2 className="text-base font-medium">Artifacts</h2>
        {artifacts.length > 0 && (
          <>
            <span className="text-text-tertiary text-sm tabular-nums">{artifacts.length}</span>
            <Button
              className="ml-auto gap-1.5 pointer-coarse:h-11"
              size="xs"
              variant="ghost"
              onClick={browseTemplates}
            >
              <LayoutGrid className="size-3.5" /> Templates
            </Button>
          </>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {isLoading ? (
          <div
            role="status"
            className="text-text-secondary flex h-full items-center justify-center gap-2 text-sm"
          >
            <Loader2 className="size-4 animate-spin" /> Loading artifacts…
          </div>
        ) : isError ? (
          <div role="alert" className="flex h-full flex-col items-center justify-center gap-3">
            <p>Couldn’t load artifacts.</p>
            <Button size="sm" variant="secondary" onClick={() => void refetch()}>
              Try again
            </Button>
          </div>
        ) : artifacts.length === 0 ? (
          <div className="mx-auto flex min-h-full max-w-[32ch] flex-col items-center justify-center py-8 text-center">
            <div className="border-border-subtle bg-card text-text-secondary mb-4 grid size-11 place-items-center rounded-xl border shadow-xs">
              <Layers className="size-5" aria-hidden />
            </div>
            <h3 className="text-foreground text-lg font-medium text-balance">No artifacts yet</h3>
            <p className="text-text-secondary mt-1.5 text-base text-pretty">
              Ask for a diagram, dashboard or prototype in chat. Type @ to choose a template.
            </p>
            <Button
              className="mt-4 pointer-coarse:h-11"
              variant="secondary"
              size="sm"
              onClick={browseTemplates}
            >
              Browse templates
            </Button>
          </div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,240px),1fr))] gap-3">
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
