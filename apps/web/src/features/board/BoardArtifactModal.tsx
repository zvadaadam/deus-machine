import { useCallback, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download, Loader2, Maximize2, Minimize2, X } from "lucide-react";
import { toast } from "sonner";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { ArtifactFrame, downloadBakedArtifactHtml, useArtifactTheme } from "@/features/artifacts";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { cn } from "@/shared/lib/utils";
import { humanizeArtifactName, type BoardArtifact } from "./postFiles";

export function BoardArtifactModal({
  boardId,
  artifact,
  close,
}: {
  boardId: string;
  artifact: BoardArtifact | null;
  close: () => void;
}) {
  const mobile = useIsMobile();
  const Container = mobile ? Sheet : Dialog;
  const Content = mobile ? SheetContent : DialogContent;
  const Title = mobile ? SheetTitle : DialogTitle;
  const trigger = useRef<HTMLElement | null>(null);

  // Radix keeps the modal mounted during exit animation. Retain the last artifact until unmount.
  const [last, setLast] = useState(artifact);
  const [fullscreen, setFullscreen] = useState(false);

  if (artifact && artifact.id !== last?.id) {
    setLast(artifact);
    setFullscreen(false);
  }
  if (!artifact && fullscreen) {
    setFullscreen(false);
  }

  const handleClose = useCallback(() => {
    setFullscreen(false);
    close();
  }, [close]);

  const shown = artifact ?? last;
  if (!shown) return null;

  return (
    <Container
      open={!!artifact}
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
    >
      <Content
        aria-describedby={undefined}
        showCloseButton={false}
        onOpenAutoFocus={() => {
          trigger.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          trigger.current?.focus({ preventScroll: true });
        }}
        className={
          mobile
            ? "w-full gap-0 border-0 p-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] sm:max-w-none"
            : cn(
                "border-border-subtle bg-background tempo-slow ease-move flex max-w-none flex-col gap-0 overflow-hidden rounded-xl p-0 shadow-2xl transition-[width,height] sm:max-w-none",
                fullscreen ? "h-[96dvh] w-[98vw]" : "h-[min(88dvh,58rem)] w-[min(92vw,72rem)]"
              )
        }
      >
        <ArtifactModalBody
          key={shown.id}
          boardId={boardId}
          artifact={shown}
          Title={Title}
          mobile={mobile}
          fullscreen={fullscreen}
          setFullscreen={setFullscreen}
          close={handleClose}
        />
      </Content>
    </Container>
  );
}

function ArtifactModalBody({
  boardId,
  artifact,
  Title,
  mobile,
  fullscreen,
  setFullscreen,
  close,
}: {
  boardId: string;
  artifact: BoardArtifact;
  Title: typeof DialogTitle | typeof SheetTitle;
  mobile: boolean;
  fullscreen: boolean;
  setFullscreen: (next: boolean) => void;
  close: () => void;
}) {
  const runtime = useRuntimeClient();
  const theme = useArtifactTheme();

  const { data, isLoading, error } = useQuery({
    queryKey: [api.boardAttachmentText.name, boardId, artifact.id],
    queryFn: () => runtime.call(api.boardAttachmentText, { boardId, attachmentId: artifact.id }),
    staleTime: Infinity,
  });

  const title = data?.title || humanizeArtifactName(artifact.name);

  const handleShortcutKey = useCallback(
    (payload: { key: string }) => {
      if (payload.key === "Escape") close();
    },
    [close]
  );

  function downloadHtml() {
    if (!data?.content) return;
    try {
      downloadBakedArtifactHtml({ title, html: data.content, theme });
    } catch {
      toast.error("Could not download " + artifact.name);
    }
  }

  return (
    <div className="bg-background flex h-full min-h-0 flex-col overflow-hidden">
      <header className="border-border-subtle bg-bg-surface flex h-12 shrink-0 items-center justify-between gap-3 border-b px-4">
        <Title className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">
          {title}
        </Title>

        <div className="flex shrink-0 items-center gap-1">
          {data?.content && (
            <button
              type="button"
              onClick={downloadHtml}
              title="Download"
              aria-label="Download"
              className="control-interaction text-text-muted hover:text-foreground hover:bg-control-hover flex size-8 items-center justify-center rounded-lg pointer-coarse:size-10"
            >
              <Download className="size-4" aria-hidden />
            </button>
          )}

          {!mobile && (
            <button
              type="button"
              onClick={() => setFullscreen(!fullscreen)}
              title={fullscreen ? "Exit fullscreen" : "Fullscreen"}
              aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
              aria-pressed={fullscreen}
              className="control-interaction text-text-muted hover:text-foreground hover:bg-control-hover flex size-8 items-center justify-center rounded-lg"
            >
              {fullscreen ? (
                <Minimize2 className="size-4" aria-hidden />
              ) : (
                <Maximize2 className="size-4" aria-hidden />
              )}
            </button>
          )}

          <button
            type="button"
            onClick={close}
            title="Close"
            aria-label="Close"
            className="control-interaction text-text-muted hover:text-foreground hover:bg-control-hover flex size-8 items-center justify-center rounded-lg pointer-coarse:size-10"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
      </header>

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {isLoading ? (
          <div className="text-text-muted flex h-full items-center justify-center">
            <Loader2 className="size-5 animate-spin" aria-hidden />
          </div>
        ) : error ? (
          <div className="text-text-muted flex h-full items-center justify-center p-6 text-center">
            <p className="max-w-sm text-sm">{getErrorMessage(error)}</p>
          </div>
        ) : data ? (
          <ArtifactFrame
            html={data.content}
            title={title}
            pageKey={`board-modal-${artifact.id}`}
            interactive
            autoFocusFrame
            onShortcutKey={handleShortcutKey}
            className="h-full w-full"
          />
        ) : null}
      </div>
    </div>
  );
}
