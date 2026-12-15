import { useState } from "react";
import { ChevronRight, Download, Layers, Loader2, MessageSquarePlus } from "lucide-react";
import type { ArtifactEmbedAspect } from "@shared/artifacts";
import { Button } from "@/components/ui/button";
import { cn } from "@/shared/lib/utils";
import { useArtifactDetail, useArtifactVersionHtml } from "../api/artifacts.queries";
import { downloadBakedArtifactHtml, useArtifactTheme } from "../lib/themeSnapshot";
import { ArtifactErrorsButton } from "./ArtifactErrorsButton";
import { ArtifactFrame } from "./ArtifactFrame";
import { ArtifactViewerModal } from "./ArtifactViewerModal";

interface ArtifactEmbedCardProps {
  artifactId: string;
  version?: number;
  className?: string;
}

const ASPECT_CLASS: Record<ArtifactEmbedAspect, string> = {
  "2:1": "aspect-[2/1] max-h-[380px]",
  "16:9": "aspect-video max-h-[460px]",
  "4:3": "aspect-[4/3] max-h-[520px]",
  "1:1": "aspect-square max-h-[520px]",
};

export function ArtifactEmbedCard({ artifactId, version, className }: ArtifactEmbedCardProps) {
  const theme = useArtifactTheme();
  const [modalOpen, setModalOpen] = useState(false);
  const [modalVersion, setModalVersion] = useState<number | undefined>(undefined);
  const [openInCommentMode, setOpenInCommentMode] = useState(false);
  const [pageErrors, setPageErrors] = useState<string[]>([]);

  const { data: detail, isError: detailError } = useArtifactDetail(artifactId);
  const effectiveVersion = version ?? detail?.latestVersion;
  const {
    data: versionData,
    isLoading,
    isError: htmlError,
  } = useArtifactVersionHtml(artifactId, effectiveVersion);

  const title = versionData?.title ?? detail?.title ?? "Artifact";
  const aspect: ArtifactEmbedAspect = versionData?.embedAspect ?? detail?.embedAspect ?? "16:9";
  const displayVersion = versionData?.version ?? effectiveVersion ?? 1;
  const hasNewerVersion = Boolean(detail && version && detail.latestVersion > version);

  if (detailError || htmlError) {
    return (
      <div
        className={cn(
          "border-border bg-muted/60 text-muted-foreground my-2 inline-flex w-fit items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs select-none",
          className
        )}
      >
        <Layers className="h-3 w-3 opacity-60" />
        <span>Artifact unavailable</span>
      </div>
    );
  }

  return (
    <>
      <div
        data-no-thread-open="true"
        className={cn(
          "group/artifact border-border-default bg-bg-surface hover:border-border-strong @container relative isolate my-3 w-full overflow-hidden rounded-xl border shadow-xs transition-colors",
          className
        )}
      >
        {/* Edge-to-edge live preview stage (non-scroll-trapping; click anywhere to open full viewer) */}
        <div className={cn("bg-background relative w-full overflow-hidden", ASPECT_CLASS[aspect])}>
          {isLoading || !versionData?.html ? (
            <div className="text-muted-foreground flex h-full w-full items-center justify-center gap-2 text-xs">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Rendering artifact…</span>
            </div>
          ) : (
            <ArtifactFrame
              html={versionData.html}
              title={title}
              pageKey={`embed-${artifactId}`}
              version={displayVersion}
              scaled
              interactive={false}
              onPageErrors={setPageErrors}
              className="h-full w-full"
            />
          )}
        </div>

        {/* The title button stretches across the preview. Keep the actions above it. */}
        <div className="border-border-subtle group-hover/artifact:bg-control-hover flex min-h-10 items-center gap-1.5 border-t pr-1.5 pl-3 transition-colors pointer-coarse:min-h-12">
          <Layers className="text-text-tertiary h-4 w-4 shrink-0" aria-hidden="true" />
          <button
            type="button"
            onClick={() => {
              setModalVersion(effectiveVersion);
              setOpenInCommentMode(false);
              setModalOpen(true);
            }}
            title={title}
            className="text-foreground focus-visible:after:ring-ring min-w-0 flex-1 truncate text-left text-base font-medium outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-inset"
          >
            {title}
          </button>

          <ArtifactErrorsButton
            errors={pageErrors}
            workspaceId={detail?.workspaceId}
            title={title}
            directory={detail?.directory}
            version={displayVersion}
            className="relative z-10 shrink-0"
          />
          <span className="text-text-tertiary pointer-events-none relative z-10 shrink-0 text-sm tabular-nums">
            v{displayVersion}
          </span>
          {hasNewerVersion && (
            <button
              type="button"
              onClick={() => {
                setModalVersion(detail!.latestVersion);
                setOpenInCommentMode(false);
                setModalOpen(true);
              }}
              className="control-interaction bg-control-surface hover:bg-control-surface-hover relative z-10 shrink-0 rounded-md px-2 py-1 text-xs font-medium tabular-nums"
            >
              v{detail!.latestVersion} available
            </button>
          )}

          <div className="relative z-10 flex shrink-0 items-center gap-0.5 @max-[320px]:hidden">
            <Button
              variant="ghost"
              size="icon-xs"
              className="text-text-secondary hover:text-foreground pointer-coarse:size-11"
              title="Add comments"
              aria-label="Add comments"
              onClick={() => {
                setModalVersion(effectiveVersion);
                setOpenInCommentMode(true);
                setModalOpen(true);
              }}
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              className="text-text-secondary hover:text-foreground pointer-coarse:size-11"
              title="Download standalone HTML"
              aria-label="Download standalone HTML"
              disabled={!versionData?.html}
              onClick={() => {
                if (!versionData?.html) return;
                downloadBakedArtifactHtml({
                  title,
                  version: displayVersion,
                  html: versionData.html,
                  theme,
                });
              }}
            >
              <Download className="h-3.5 w-3.5" />
            </Button>
            <ChevronRight
              className="text-muted-foreground group-hover/artifact:text-foreground mr-1 h-3.5 w-3.5 shrink-0 transition-colors pointer-coarse:hidden"
              aria-hidden="true"
            />
          </div>
        </div>
      </div>

      <ArtifactViewerModal
        artifactId={artifactId}
        initialVersion={modalVersion ?? effectiveVersion}
        initialCommentMode={openInCommentMode}
        open={modalOpen}
        onOpenChange={setModalOpen}
      />
    </>
  );
}
