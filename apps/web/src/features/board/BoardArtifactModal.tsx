import { useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Code, Code2, Download, Eye, Loader2, Maximize2, Minimize2, X } from "lucide-react";
import { toast } from "sonner";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import { useTheme } from "@/app/providers";
import { CopyIcon } from "@/components/ui/copy-icon";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { SandboxedHtmlFrame } from "@/features/file-browser/ui/SandboxedHtmlFrame";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { highlightFileLines } from "@/shared/lib/syntaxHighlighter";
import { cn } from "@/shared/lib/utils";
import { formatArtifactBytes, type BoardArtifact } from "./postFiles";

type ViewMode = "preview" | "source";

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
  const [mode, setMode] = useState<ViewMode>("preview");
  const [fullscreen, setFullscreen] = useState(false);

  if (artifact && artifact.id !== last?.id) {
    setLast(artifact);
    setMode("preview");
    setFullscreen(false);
  }
  const shown = artifact ?? last;
  if (!shown) return null;

  return (
    <Container
      open={!!artifact}
      onOpenChange={(open) => {
        if (!open) close();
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
                "border-border-subtle bg-background tempo-moderate flex max-w-none flex-col gap-0 overflow-hidden rounded-xl p-0 shadow-2xl transition-[width,height] sm:max-w-none",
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
          mode={mode}
          setMode={setMode}
          fullscreen={fullscreen}
          setFullscreen={setFullscreen}
          close={close}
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
  mode,
  setMode,
  fullscreen,
  setFullscreen,
  close,
}: {
  boardId: string;
  artifact: BoardArtifact;
  Title: typeof DialogTitle | typeof SheetTitle;
  mobile: boolean;
  mode: ViewMode;
  setMode: (mode: ViewMode) => void;
  fullscreen: boolean;
  setFullscreen: (next: boolean) => void;
  close: () => void;
}) {
  const runtime = useRuntimeClient();
  const { actualTheme } = useTheme();
  const { copy, copied } = useCopyToClipboard();

  const { data, isLoading, error } = useQuery({
    queryKey: [api.boardAttachmentText.name, boardId, artifact.id],
    queryFn: () => runtime.call(api.boardAttachmentText, { boardId, attachmentId: artifact.id }),
    staleTime: Infinity,
  });

  const shikiTheme = useMemo(
    () => (actualTheme === "dark" ? "github-dark" : "github-light"),
    [actualTheme]
  );

  const { data: highlightedLines, isLoading: isHighlighting } = useQuery({
    queryKey: ["artifact-highlight", artifact.id, data?.content, shikiTheme],
    queryFn: () => highlightFileLines(data!.content, "html", shikiTheme),
    enabled: mode === "source" && !!data?.content,
    staleTime: Infinity,
  });

  const title = data?.title || artifact.name;

  function downloadHtml() {
    if (!data?.content) return;
    try {
      const blob = new Blob([data.content], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = data.name || artifact.name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch {
      toast.error("Could not download " + artifact.name);
    }
  }

  return (
    <div className="bg-background flex h-full min-h-0 flex-col overflow-hidden">
      <header className="border-border-subtle bg-bg-surface flex h-14 shrink-0 items-center gap-2 border-b px-3 sm:gap-2.5 sm:px-4">
        <span className="bg-accent-blue-surface text-accent-blue border-accent-blue/25 hidden size-8 shrink-0 items-center justify-center rounded-lg border sm:flex">
          <Code2 className="size-4" aria-hidden />
        </span>

        <div className="min-w-0 flex-1">
          <Title className="text-foreground truncate text-sm font-semibold">{title}</Title>
          <p className="text-text-muted flex items-center gap-1.5 truncate text-xs">
            <span className="truncate">{artifact.name}</span>
            {data && (
              <>
                <span aria-hidden>·</span>
                <span className="shrink-0 tabular-nums">{formatArtifactBytes(data.sizeBytes)}</span>
              </>
            )}
            <span className="hidden shrink-0 sm:inline" aria-hidden>
              ·
            </span>
            <span className="hidden shrink-0 sm:inline">Sandboxed</span>
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          {/* Preview | Source segmented toggle */}
          <div
            role="group"
            aria-label="Artifact view mode"
            className="bg-bg-base border-border-subtle inline-flex items-center rounded-lg border p-0.5"
          >
            <button
              type="button"
              aria-pressed={mode === "preview"}
              onClick={() => setMode("preview")}
              className={cn(
                "control-interaction inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium sm:px-2",
                mode === "preview"
                  ? "bg-bg-elevated text-foreground shadow-xs"
                  : "text-text-muted hover:text-foreground"
              )}
            >
              <Eye className="size-3.5" aria-hidden />
              <span>Preview</span>
            </button>
            <button
              type="button"
              aria-pressed={mode === "source"}
              onClick={() => setMode("source")}
              className={cn(
                "control-interaction inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium sm:px-2",
                mode === "source"
                  ? "bg-bg-elevated text-foreground shadow-xs"
                  : "text-text-muted hover:text-foreground"
              )}
            >
              <Code className="size-3.5" aria-hidden />
              <span>Source</span>
            </button>
          </div>

          {data?.content && (
            <>
              {!mobile && (
                <button
                  type="button"
                  onClick={() => void copy(data.content)}
                  title={copied ? "Copied" : "Copy HTML"}
                  aria-label={copied ? "Copied" : "Copy HTML"}
                  className="control-interaction text-text-muted hover:text-foreground hover:bg-control-hover flex size-8 items-center justify-center rounded-lg"
                >
                  <CopyIcon copied={copied} className="size-4" />
                </button>
              )}
              <button
                type="button"
                onClick={downloadHtml}
                title="Download HTML"
                aria-label="Download HTML"
                className="control-interaction text-text-muted hover:text-foreground hover:bg-control-hover flex size-8 items-center justify-center rounded-lg pointer-coarse:size-10"
              >
                <Download className="size-4" aria-hidden />
              </button>
            </>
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
            <div className="flex flex-col items-center gap-2.5">
              <Loader2 className="size-5 animate-spin" aria-hidden />
              <span className="text-sm">Loading artifact…</span>
            </div>
          </div>
        ) : error ? (
          <div className="text-text-muted flex h-full items-center justify-center p-6 text-center">
            <p className="max-w-sm text-sm">{getErrorMessage(error)}</p>
          </div>
        ) : !data ? null : mode === "preview" ? (
          <SandboxedHtmlFrame html={data.content} title={title} />
        ) : (
          <div className="h-full overflow-auto py-2">
            {isHighlighting ? (
              <div className="text-text-muted flex h-40 items-center justify-center">
                <Loader2 className="size-5 animate-spin" aria-hidden />
              </div>
            ) : (
              <div className="w-max min-w-full">
                {highlightedLines?.map((htmlLine, idx) => (
                  <div
                    key={idx}
                    className="relative flex items-stretch font-mono text-[11px] leading-4"
                  >
                    <span className="text-muted-foreground w-12 shrink-0 px-3 text-right select-none">
                      {idx + 1}
                    </span>
                    <span
                      className="text-foreground/90 flex-1 py-px pr-4 pl-4 whitespace-pre"
                      dangerouslySetInnerHTML={{ __html: htmlLine }}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
