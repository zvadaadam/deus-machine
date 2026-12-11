import { useState } from "react";
import { ChevronRight, Download, Layers, Loader2, MessageSquarePlus, Sparkles } from "lucide-react";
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

/**
 * Conductor-style inline chat & board artifact embed card:
 * - Edge-to-edge non-scroll-trapping live preview on top
 * - Calm 32px footer bar below where clicking anywhere on the card opens the full modal
 * - Compact hover-accessible quick actions (Comment, Download) floating above the hit target
 * - The page's errors, when it reports any, with Fix
 */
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
        <Sparkles className="h-3 w-3 opacity-60" />
        <span>Artifact unavailable</span>
      </div>
    );
  }

  return (
    <>
      <div
        data-no-thread-open="true"
        className={cn(
          "group/artifact border-border bg-bg-surface has-[button:focus-visible]:ring-ring relative my-3 w-full overflow-hidden rounded-xl border shadow-xs transition-colors has-[button:focus-visible]:ring-1",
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

        {/* Calm 32px footer bar */}
        <div className="border-border/80 group-hover/artifact:bg-accent/40 flex h-8 items-center gap-2 border-t px-3 transition-colors">
          <Layers className="text-muted-foreground h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <button
            type="button"
            onClick={() => {
              setModalVersion(effectiveVersion);
              setOpenInCommentMode(false);
              setModalOpen(true);
            }}
            className="text-foreground min-w-0 flex-1 truncate text-left text-xs font-medium outline-none after:absolute after:inset-0"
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
          <span className="bg-muted text-muted-foreground pointer-events-none relative z-10 shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px]">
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
              className="text-primary relative z-10 shrink-0 cursor-pointer text-[10px] font-medium outline-none hover:underline focus-visible:underline"
            >
              v{detail!.latestVersion} available
            </button>
          )}

          <div className="relative z-10 flex shrink-0 items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground hover:text-foreground"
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
              className="text-muted-foreground hover:text-foreground"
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
              className="text-muted-foreground group-hover/artifact:text-foreground h-3.5 w-3.5 shrink-0 transition-colors"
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
