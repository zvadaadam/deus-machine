import { useState, useMemo, type ReactNode } from "react";
import { Loader2, X, Code, BookOpen, Eye, FolderOpen, ArrowUpRight } from "lucide-react";
import { CopyIcon } from "@/components/ui/copy-icon";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { highlightFileLines } from "@/shared/lib/syntaxHighlighter";
import { detectLanguageFromPath } from "@/features/session/ui/tools/utils/detectLanguage";
import { MarkdownRenderer } from "@/components/markdown/MarkdownRenderer";
import { BOARD_HTML_MAX_BYTES } from "@shared/boards";
import { WORKSPACE_FILES_GONE } from "@shared/types/files";
import { cn } from "@/shared/lib/utils";
import { getErrorMessage } from "@shared/lib/errors";
import { useTheme } from "@/shared/theme/ThemeProvider";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { CLOUD_FILE_UNSHOWN } from "@/features/workspace/lib/reach";
import { ArtifactFrame } from "@/features/artifacts";
import { useFileContent } from "../api/useFileContent";
import { PierreFileIcon } from "../lib/pierreIcons";
import { useQuery } from "@tanstack/react-query";

function isMarkdownFile(filePath: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(filePath);
}

function isHtmlFile(filePath: string): boolean {
  return /\.html?$/i.test(filePath);
}

interface FileViewerProps {
  workspaceId: string;
  workspaceName?: string;
  header?: (
    hasCheckout: boolean,
    recheckCheckout: () => Promise<boolean>,
    tools?: ReactNode
  ) => ReactNode;
  onPreviewBinary?: () => void;
  /** Relative path within the workspace */
  filePath: string;
  /** Optional close handler — renders a close button in the header */
  onClose?: () => void;
  /** Optional Escape handler forwarded from sandboxed HTML previews (e.g. when hosted in a modal/sheet) */
  onEscape?: () => void;
  /** Reveal this file inside the Files explorer tree tab */
  onRevealInFiles?: () => void;
  /** Open this file in its own dedicated workspace tab */
  onOpenInNewTab?: () => void;
}

/**
 * FileViewer - Display full file content with syntax highlighting
 *
 * Reads from the working tree via the runtime socket.
 * Shows current file state including unsaved/uncommitted changes.
 *
 * Features:
 * - Syntax highlighting via Shiki
 * - Line numbers
 * - Copy button
 * - Loading/error states
 */
export function FileViewer({
  workspaceId,
  workspaceName,
  header,
  onPreviewBinary,
  filePath,
  onClose,
  onEscape,
  onRevealInFiles,
  onOpenInNewTab,
}: FileViewerProps) {
  const { copy, copied } = useCopyToClipboard();
  const isMarkdown = isMarkdownFile(filePath);
  const isHtml = isHtmlFile(filePath);
  const [showRawMarkdown, setShowRawMarkdown] = useState(false);
  // Default workspace HTML files (e.g. Vite index.html) to Source; Preview resets on file change.
  const [previewHtmlPath, setPreviewHtmlPath] = useState<string | null>(null);

  // Use app theme provider for syntax highlighting
  const { actualTheme } = useTheme();
  const shikiTheme = useMemo(
    () => (actualTheme === "dark" ? "github-dark" : "github-light"),
    [actualTheme]
  );

  /**
   * Extract filename and path context from full file path
   */
  const pathParts = filePath.split("/").filter((part) => part.length > 0);
  const filename = pathParts.pop() || filePath;
  const pathContext = pathParts.length > 0 ? pathParts.join("/") + "/" : "";

  /**
   * Detect programming language from file extension
   */
  const language = filePath ? detectLanguageFromPath(filePath) : "text";

  // The hosted chat has no fileContent operation. A Mac-backed cloud workspace does.
  const hosted = isCloudDirectWebMode();
  const {
    data: content,
    isLoading: isContentLoading,
    isFetching,
    refetch,
    error,
  } = useFileContent(hosted ? null : workspaceId, filePath, !!header);

  const canPreviewHtml = isHtml && !!content && content.length <= BOARD_HTML_MAX_BYTES;
  const showingHtmlPreview = canPreviewHtml && previewHtmlPath === filePath;

  // Highlight entire file at once (single Shiki call instead of per-line)
  const { data: highlightedLines, isLoading: isHighlighting } = useQuery({
    queryKey: ["file-highlight", filePath, content, shikiTheme],
    queryFn: () => highlightFileLines(content!, language, shikiTheme),
    enabled: !!content && !error && !showingHtmlPreview,
    staleTime: Infinity, // Don't refetch highlighting for same content
  });

  const failure = hosted ? CLOUD_FILE_UNSHOWN : error && getErrorMessage(error);
  const filesGone = failure === WORKSPACE_FILES_GONE;
  const binary = failure === "binary_file";
  const message = binary
    ? `${filename} can't be shown here.`
    : filesGone && workspaceName
      ? `${workspaceName}'s files are gone.`
      : workspaceName && failure === "File not found"
        ? `This file isn't in ${workspaceName} any more.`
        : failure;
  const isEmpty = content != null && content.length === 0;
  const lines = content?.split("\n") || [];
  const isLoading = isContentLoading || (!showingHtmlPreview && isHighlighting);

  /**
   * Render a single line with line number
   */
  const renderLine = (highlightedCode: string, lineNum: number) => {
    return (
      <div key={lineNum} className="relative flex items-stretch font-mono text-[11px] leading-4">
        {/* Line number gutter */}
        <span className="text-muted-foreground w-12 flex-shrink-0 px-3 text-right select-none">
          {lineNum}
        </span>
        {/* Code content */}
        <span
          className="text-foreground/90 flex-1 py-px pr-4 pl-4 whitespace-pre"
          dangerouslySetInnerHTML={{ __html: highlightedCode }}
        />
      </div>
    );
  };

  const tools = (
    <div className="flex items-center gap-1">
      {/* HTML interactive preview / source toggle */}
      {canPreviewHtml && !isContentLoading && !error && (
        <div
          role="group"
          aria-label="HTML view mode"
          className="bg-bg-base border-border-subtle inline-flex items-center rounded-md border p-0.5"
        >
          <button
            type="button"
            aria-pressed={showingHtmlPreview}
            onClick={() => setPreviewHtmlPath(filePath)}
            className={cn(
              "control-interaction inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium",
              showingHtmlPreview
                ? "bg-bg-elevated text-foreground"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <Eye className="h-3 w-3" aria-hidden />
            <span>Preview</span>
          </button>
          <button
            type="button"
            aria-pressed={!showingHtmlPreview}
            onClick={() => setPreviewHtmlPath(null)}
            className={cn(
              "control-interaction inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium",
              !showingHtmlPreview
                ? "bg-bg-elevated text-foreground"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <Code className="h-3 w-3" aria-hidden />
            <span>Source</span>
          </button>
        </div>
      )}

      {/* Markdown preview/raw toggle */}
      {isMarkdown && !isLoading && !error && content && (
        <button
          type="button"
          onClick={() => setShowRawMarkdown((v) => !v)}
          className="control-interaction text-muted-foreground hover:text-foreground flex h-5 w-5 items-center justify-center rounded-lg"
          title={showRawMarkdown ? "Show preview" : "Show raw markdown"}
          aria-label={showRawMarkdown ? "Show preview" : "Show raw markdown"}
        >
          {showRawMarkdown ? <BookOpen className="h-3 w-3" /> : <Code className="h-3 w-3" />}
        </button>
      )}

      {/* Reveal in Files explorer */}
      {onRevealInFiles && (
        <button
          type="button"
          onClick={onRevealInFiles}
          className="control-interaction text-muted-foreground hover:text-foreground flex h-5 w-5 items-center justify-center rounded-lg"
          title="Show in Files"
          aria-label="Show in Files"
        >
          <FolderOpen className="h-3 w-3" />
        </button>
      )}

      {/* Open in dedicated tab */}
      {onOpenInNewTab && (
        <button
          type="button"
          onClick={onOpenInNewTab}
          className="control-interaction text-muted-foreground hover:text-foreground flex h-5 w-5 items-center justify-center rounded-lg"
          title="Open in new tab"
          aria-label="Open in new tab"
        >
          <ArrowUpRight className="h-3 w-3" />
        </button>
      )}

      {/* Copy button */}
      {!isLoading && !error && content && (
        <button
          type="button"
          onClick={() => void copy(content)}
          className="control-interaction text-muted-foreground hover:text-foreground flex h-5 w-5 items-center justify-center rounded-lg"
          title={copied ? "Copied" : "Copy file content"}
          aria-label={copied ? "Copied" : "Copy file content"}
        >
          <CopyIcon copied={copied} className="size-3" />
        </button>
      )}

      {/* Close button */}
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          className="control-interaction text-muted-foreground hover:text-foreground flex h-5 w-5 items-center justify-center rounded-lg"
          title="Close file preview"
          aria-label="Close file preview"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  );
  return (
    <div className="bg-background flex h-full flex-col overflow-hidden">
      {header ? (
        header(
          !isFetching && !filesGone,
          async () => {
            const result = await refetch();
            return getErrorMessage(result.error) !== WORKSPACE_FILES_GONE;
          },
          tools
        )
      ) : (
        <div className="border-border-subtle flex-shrink-0 border-b">
          <div className="flex h-10 items-center justify-between gap-4 px-4">
            {/* Left: File path hierarchy */}
            <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
              <PierreFileIcon
                fileName={filename || "file"}
                size={13}
                className="text-muted-foreground/70 flex-shrink-0"
              />
              {pathContext && (
                <span className="text-muted-foreground/50 min-w-0 truncate font-normal">
                  {pathContext}
                </span>
              )}
              <span className="text-foreground shrink-0 font-medium">{filename || "Untitled"}</span>
            </div>

            {/* Right: Toggle + Copy + Tab/Tree + Close buttons */}
            {tools}
          </div>
        </div>
      )}
      {/* File content - Scrollable */}
      <div
        className={cn(
          "relative min-h-0 flex-1",
          showingHtmlPreview
            ? "overflow-hidden"
            : "overflow-auto scroll-smooth motion-reduce:scroll-auto"
        )}
      >
        {isLoading ? (
          <div className="text-muted-foreground/60 flex h-64 items-center justify-center">
            <div className="flex flex-col items-center gap-3">
              <Loader2 className="h-6 w-6 animate-spin" />
              <span className="text-sm">Loading file...</span>
            </div>
          </div>
        ) : message ? (
          <div className="text-muted-foreground/60 flex h-64 items-center justify-center">
            <div className="flex max-w-sm flex-col items-center gap-2 text-center">
              <p className="text-sm">{message}</p>
              {binary && onPreviewBinary && (
                <button
                  type="button"
                  className="text-foreground text-sm underline"
                  onClick={onPreviewBinary}
                >
                  Open preview
                </button>
              )}
            </div>
          </div>
        ) : isEmpty || lines.length === 0 ? (
          <div className="text-muted-foreground/60 flex h-64 items-center justify-center">
            <p className="text-sm">Empty file</p>
          </div>
        ) : showingHtmlPreview ? (
          <ArtifactFrame
            html={content!}
            title={filename || "HTML preview"}
            pageKey={`file-preview-${filename || "html"}`}
            offlineOnly
            interactive
            onShortcutKey={(payload) => {
              if (payload.key === "Escape") (onEscape ?? onClose)?.();
            }}
          />
        ) : isMarkdown && !showRawMarkdown ? (
          <div
            className={cn(
              "markdown-content px-6 py-4",
              header &&
                "mx-auto max-w-[96ch] [&_table]:block [&_table]:overflow-x-auto [&_table]:[word-break:normal] [&_th]:whitespace-nowrap"
            )}
          >
            <MarkdownRenderer allowHtml>{content!}</MarkdownRenderer>
          </div>
        ) : (
          <div className="w-max min-w-full">
            {highlightedLines?.map((html, idx) => renderLine(html, idx + 1))}
          </div>
        )}
      </div>
    </div>
  );
}
