import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  Download,
  Ellipsis,
  Layers,
  Loader2,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { getErrorMessage } from "@shared/lib/errors";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { cn } from "@/shared/lib/utils";
import { formatArtifactDate } from "../lib/formatArtifactDate";
import { useArtifactDraft } from "../lib/artifactDraft";
import {
  useAddArtifactComment,
  useArtifactComments,
  useArtifactDetail,
  useArtifactVersionHtml,
  useDeleteArtifact,
  useDeleteArtifactComment,
  useSaveArtifactComments,
} from "../api/artifacts.queries";
import { downloadBakedArtifactHtml, useArtifactTheme } from "../lib/themeSnapshot";
import { ArtifactErrorsButton } from "./ArtifactErrorsButton";
import { ArtifactFrame } from "./ArtifactFrame";
import { ArtifactAnnotationOverlay } from "./ArtifactAnnotationOverlay";

export interface ArtifactViewerModalProps {
  artifactId: string | null;
  initialVersion?: number;
  initialCommentMode?: boolean;
  initialCommentNumber?: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ArtifactViewerModal({
  artifactId,
  initialVersion,
  initialCommentMode = false,
  initialCommentNumber,
  open,
  onOpenChange,
}: ArtifactViewerModalProps) {
  const mobile = useIsMobile();
  const Container = mobile ? Sheet : Dialog;
  const Content = mobile ? SheetContent : DialogContent;
  const Title = mobile ? SheetTitle : DialogTitle;
  const triggerRef = useRef<HTMLElement | null>(null);
  const commentModeRef = useRef(initialCommentMode);
  const [fullscreen, setFullscreen] = useState(false);

  const handleClose = useCallback(() => {
    commentModeRef.current = false;
    setFullscreen(false);
    onOpenChange(false);
  }, [onOpenChange]);

  const handleCommentModeChange = useCallback((active: boolean) => {
    commentModeRef.current = active;
  }, []);

  if (!artifactId) return null;

  return (
    <Container
      open={open}
      onOpenChange={(next) => {
        if (!next) handleClose();
      }}
    >
      <Content
        aria-describedby={undefined}
        showCloseButton={false}
        onEscapeKeyDown={(event) => {
          if (commentModeRef.current) {
            event.preventDefault();
          }
        }}
        onOpenAutoFocus={() => {
          triggerRef.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          triggerRef.current?.focus({ preventScroll: true });
        }}
        className={
          mobile
            ? "w-full gap-0 border-0 p-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] sm:max-w-none"
            : cn(
                "border-border bg-background tempo-slow ease-move flex max-w-none flex-col gap-0 overflow-hidden rounded-xl p-0 shadow-2xl transition-[width,height] sm:max-w-none",
                fullscreen ? "h-[97dvh] w-[98vw]" : "h-[min(92dvh,64rem)] w-[min(94vw,80rem)]"
              )
        }
      >
        <ArtifactViewerModalBody
          key={`${artifactId}:${initialVersion ?? "latest"}:${initialCommentNumber ?? ""}`}
          artifactId={artifactId}
          initialVersion={initialVersion}
          initialCommentMode={initialCommentMode}
          initialCommentNumber={initialCommentNumber}
          Title={Title}
          mobile={mobile}
          fullscreen={fullscreen}
          setFullscreen={setFullscreen}
          onCommentModeChange={handleCommentModeChange}
          onClose={handleClose}
        />
      </Content>
    </Container>
  );
}

interface BodyProps {
  artifactId: string;
  initialVersion?: number;
  initialCommentMode: boolean;
  initialCommentNumber?: number;
  Title: typeof DialogTitle;
  mobile: boolean;
  fullscreen: boolean;
  setFullscreen: React.Dispatch<React.SetStateAction<boolean>>;
  onCommentModeChange: (active: boolean) => void;
  onClose: () => void;
}

function ArtifactViewerModalBody({
  artifactId,
  initialVersion,
  initialCommentMode,
  initialCommentNumber,
  Title,
  mobile,
  fullscreen,
  setFullscreen,
  onCommentModeChange,
  onClose,
}: BodyProps) {
  const theme = useArtifactTheme();
  const [iframeEl, setIframeEl] = useState<HTMLIFrameElement | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | undefined>(initialVersion);
  const [commentMode, setCommentMode] = useState(initialCommentMode);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // The errors keep the version whose page made them, so while another version
  // loads they are neither shown under its number nor sent by Fix as its errors.
  const [pageErrors, setPageErrors] = useState<{ version: number; errors: string[] } | null>(null);

  const { data: detail } = useArtifactDetail(artifactId);
  const effectiveVersion = selectedVersion ?? detail?.latestVersion ?? initialVersion ?? 1;
  const shownErrors = pageErrors?.version === effectiveVersion ? pageErrors.errors : [];
  const { data: versionData, isLoading } = useArtifactVersionHtml(artifactId, effectiveVersion);
  const overlayHandlesEscape = commentMode && !isLoading && Boolean(versionData?.html);

  useEffect(() => {
    onCommentModeChange(overlayHandlesEscape);
    return () => onCommentModeChange(false);
  }, [overlayHandlesEscape, onCommentModeChange]);
  const { data: comments = [] } = useArtifactComments(artifactId, effectiveVersion);
  const addComment = useAddArtifactComment();
  const saveComments = useSaveArtifactComments();
  const deleteComment = useDeleteArtifactComment();
  const deleteArtifact = useDeleteArtifact();

  const draft = useArtifactDraft(detail?.workspaceId, onClose);

  const title = versionData?.title ?? detail?.title ?? "Artifact";
  const versions = detail?.versions ?? [];

  const handleShortcutKey = useCallback(
    (payload: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => {
      if (payload.key === "Escape") {
        if (commentMode) setCommentMode(false);
        else onClose();
      } else if (
        (payload.key === "c" || payload.key === "C") &&
        !payload.metaKey &&
        !payload.ctrlKey
      ) {
        setCommentMode((prev) => !prev);
      }
    },
    [commentMode, onClose]
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable)
      ) {
        return;
      }
      if (
        (event.key === "c" || event.key === "C") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        event.preventDefault();
        setCommentMode((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const versionHtml = versionData?.html;
  const handleDownload = useCallback(() => {
    if (!versionHtml) return;
    downloadBakedArtifactHtml({
      title,
      version: effectiveVersion,
      html: versionHtml,
      theme,
    });
  }, [effectiveVersion, theme, title, versionHtml]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Header chrome */}
      <div className="border-border-subtle bg-bg-surface flex min-h-12 shrink-0 items-center justify-between gap-1 border-b pr-1.5 pl-3 sm:gap-2 sm:pr-2.5 sm:pl-4">
        <div className="flex min-w-0 items-center gap-2">
          <Layers className="text-text-secondary hidden size-4 shrink-0 md:block" aria-hidden />
          <Title title={title} className="text-foreground min-w-0 truncate text-base font-medium">
            {title}
          </Title>

          {/* Version picker dropdown */}
          {versions.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="xs"
                  className="text-text-secondary hover:text-foreground shrink-0 gap-1 px-1.5 text-sm tabular-nums pointer-coarse:h-11"
                >
                  <span>
                    {!mobile && effectiveVersion === detail?.latestVersion
                      ? `Latest (v${effectiveVersion})`
                      : `v${effectiveVersion}`}
                  </span>
                  <ChevronDown className="h-3 w-3 opacity-70" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-64">
                {versions.map((ver) => (
                  <DropdownMenuItem
                    key={ver.version}
                    onClick={() => setSelectedVersion(ver.version)}
                    className="flex items-center justify-between gap-2 text-sm tabular-nums pointer-coarse:min-h-11"
                  >
                    <span className="font-medium">
                      v{ver.version}
                      {ver.version === detail?.latestVersion ? " (Latest)" : ""}
                    </span>
                    <span className="text-text-secondary">
                      {formatArtifactDate(ver.createdAtMs)}
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        <div className="flex shrink-0 items-center sm:gap-1">
          {!confirmDelete && (
            <>
              <ArtifactErrorsButton
                errors={shownErrors}
                closeViewer={onClose}
                workspaceId={detail?.workspaceId}
                title={title}
                directory={detail?.directory}
                version={effectiveVersion}
              />
              <Button
                variant={commentMode ? "default" : "ghost"}
                size="xs"
                className={cn(
                  "gap-1.5 text-sm pointer-coarse:h-11",
                  mobile && "w-11 px-0",
                  !commentMode && "text-muted-foreground hover:text-foreground"
                )}
                onClick={() => setCommentMode((prev) => !prev)}
                title="Annotate the page (C)"
                aria-label="Comment"
                aria-pressed={commentMode}
              >
                <MessageSquarePlus className="h-3.5 w-3.5" />
                {!mobile && <span>Comment</span>}
                {!mobile && comments.length > 0 && (
                  <span
                    className={cn(
                      "rounded-full px-1.5 text-xs leading-4 tabular-nums",
                      commentMode
                        ? "bg-primary-foreground/20 text-primary-foreground"
                        : "bg-muted text-foreground"
                    )}
                  >
                    {comments.length}
                  </span>
                )}
              </Button>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Artifact actions"
                    className="text-text-secondary pointer-coarse:size-11"
                  >
                    <Ellipsis className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem disabled={!versionHtml} onSelect={handleDownload}>
                    <Download /> Download HTML
                  </DropdownMenuItem>
                  <DropdownMenuItem variant="destructive" onSelect={() => setConfirmDelete(true)}>
                    <Trash2 /> Delete artifact…
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          )}
          {confirmDelete && (
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="xs"
                autoFocus
                onClick={() => setConfirmDelete(false)}
                disabled={deleteArtifact.isPending}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="xs"
                disabled={deleteArtifact.isPending}
                onClick={async () => {
                  try {
                    await deleteArtifact.mutateAsync({ artifactId });
                    toast.success("Artifact deleted");
                    onClose();
                  } catch (error) {
                    toast.error(`Couldn't delete artifact: ${getErrorMessage(error)}`);
                  }
                }}
              >
                Delete artifact
              </Button>
            </div>
          )}

          {!mobile && !confirmDelete && (
            <Button
              variant="ghost"
              size="icon-xs"
              className="text-text-secondary hover:text-foreground pointer-coarse:size-11"
              onClick={() => setFullscreen((f) => !f)}
              title={fullscreen ? "Exit fullscreen" : "Expand"}
              aria-label={fullscreen ? "Exit fullscreen" : "Expand"}
            >
              {fullscreen ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )}
            </Button>
          )}

          <Button
            variant="ghost"
            size="icon-xs"
            className="text-text-secondary hover:text-foreground pointer-coarse:size-11"
            onClick={onClose}
            title="Close (Esc)"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* Interactive preview stage + annotation overlay */}
      <div className="bg-background relative min-h-0 flex-1">
        {isLoading || !versionData?.html ? (
          <div className="text-muted-foreground flex h-full items-center justify-center gap-2 text-xs">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>Loading artifact…</span>
          </div>
        ) : (
          <>
            <ArtifactFrame
              html={versionData.html}
              title={title}
              pageKey={`modal-${artifactId}`}
              version={effectiveVersion}
              autoFocusFrame
              onFrameLoad={(el) => setIframeEl(el)}
              onShortcutKey={handleShortcutKey}
              onPageErrors={(errors) => setPageErrors({ version: effectiveVersion, errors })}
              className="h-full w-full"
            />
            <ArtifactAnnotationOverlay
              artifactId={artifactId}
              artifactTitle={title}
              artifactDirectory={detail?.directory ?? "artifact"}
              version={effectiveVersion}
              draftTarget={draft}
              iframeEl={iframeEl}
              comments={comments}
              active={commentMode}
              initialCommentNumber={initialCommentNumber}
              onExit={() => setCommentMode(false)}
              onAddComment={async ({ comment, mark }) => {
                const res = await addComment.mutateAsync({
                  artifactId,
                  version: effectiveVersion,
                  comment,
                  mark,
                });
                return res.comment;
              }}
              onClearComments={async () => {
                await saveComments.mutateAsync({
                  artifactId,
                  version: effectiveVersion,
                  comments: [],
                });
              }}
              onDeleteComment={async (commentId) => {
                await deleteComment.mutateAsync({
                  artifactId,
                  commentId,
                });
              }}
            />
          </>
        )}
      </div>
    </div>
  );
}
