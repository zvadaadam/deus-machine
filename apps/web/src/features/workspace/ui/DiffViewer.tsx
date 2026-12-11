import { useMemo, useEffect, useCallback, useRef, type CSSProperties } from "react";
import { Plus, MessageSquarePlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { FileDiff } from "@pierre/diffs/react";
import type { DiffLineAnnotation } from "@pierre/diffs/react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { FileDiff as WorkspaceFileDiff } from "@shared/api/workspaces";
import type { FileChange } from "@shared/types/workspace";
import { useDiffOptions } from "@/shared/lib/diffOptions";
import { sessionComposerActions } from "@/features/session/store/sessionComposerStore";
import { serializeDiffCommentReference } from "@/features/session/lib/parseDiffCommentTags";
import {
  useWorkspaceLayoutStore,
  workspaceLayoutActions,
  type DiffComment,
  type DiffCommentSide,
} from "@/features/workspace/store/workspaceLayoutStore";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { cn } from "@/shared/lib/utils";
import { canExpandDiff, parseFileDiff } from "../lib/parseFileDiff";

interface DiffViewerProps {
  fileChange: FileChange;
  data?: WorkspaceFileDiff;
  /** Optional pre-parsed diff metadata (computed once in ChangesDiffSection). */
  fileDiff?: FileDiffMetadata | null;
  isLoading?: boolean;
  error?: string | null;
  /** Whether unchanged lines across the whole file should be expanded */
  expandUnchanged: boolean;
  /** Workspace ID for comment persistence across collapse/expand and sending to chat */
  workspaceId: string;
}

const EMPTY_COMMENTS: DiffComment[] = [];

/**
 * DiffViewer — Embedded git diff viewer powered by @pierre/diffs.
 *
 * Renders unified/split diffs with syntax highlighting, word-level change detection,
 * inline review annotations, and hunk separators inside ChangesDiffSection.
 */
interface DiffCommentMeta {
  id: string;
  text: string;
  createdAt?: string;
  isDraft?: boolean;
}

const EMBEDDED_DIFF_STYLE: CSSProperties = {
  height: "auto",
  overflow: "visible",
};

export function DiffViewer({
  fileChange,
  data,
  fileDiff: fileDiffProp,
  isLoading = false,
  error: errorProp = null,
  expandUnchanged,
  workspaceId,
}: DiffViewerProps) {
  const filePath = fileChange.file;
  const comments = useWorkspaceLayoutStore((state) => {
    const byFile = state.layouts[workspaceId]?.diffComments;
    return byFile && Object.hasOwn(byFile, filePath) ? byFile[filePath] : EMPTY_COMMENTS;
  });
  const draftComment = useWorkspaceLayoutStore((state) => {
    const byFile = state.layouts[workspaceId]?.diffCommentDrafts;
    return byFile && Object.hasOwn(byFile, filePath) ? byFile[filePath] : null;
  });
  const isMobile = useIsMobile();

  // Mobile long-press tracking
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const lastEnteredLineRef = useRef<{ lineNumber: number; side: DiffCommentSide } | null>(null);

  const baseDiffOptions = useDiffOptions<DiffCommentMeta>();

  const diff = data?.diff ?? "";
  const diffIsEmpty = diff.trim().length === 0;
  const hasContent = !isLoading && !errorProp && !diffIsEmpty;

  const displayFileDiff = useMemo(
    () => (fileDiffProp !== undefined ? fileDiffProp : parseFileDiff(fileChange, data)),
    [data, fileChange, fileDiffProp]
  );

  const canExpand = canExpandDiff(displayFileDiff);

  // Disable word-level diffs for large diffs (2000 line threshold)
  const isLargeDiff = useMemo(
    () => displayFileDiff != null && countDiffLines(displayFileDiff) > LARGE_DIFF_LINE_THRESHOLD,
    [displayFileDiff]
  );

  const createCommentId = () =>
    `comment-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  const openDraftAt = useCallback(
    (lineNumber: number, side: DiffCommentSide) => {
      const drafts = workspaceLayoutActions.getLayout(workspaceId).diffCommentDrafts;
      const current = Object.hasOwn(drafts, filePath) ? drafts[filePath] : null;
      if (current && current.lineNumber === lineNumber && current.side === side) return;
      workspaceLayoutActions.setDiffCommentDraft(workspaceId, filePath, {
        lineNumber,
        side,
        text: "",
      });
    },
    [filePath, workspaceId]
  );

  const handleStartComment = useCallback(
    (getHoveredLine: () => { lineNumber: number; side: DiffCommentSide } | undefined) => {
      const hovered = getHoveredLine();
      if (!hovered) return;
      openDraftAt(hovered.lineNumber, hovered.side);
    },
    [openDraftAt]
  );

  // Mobile: open comment on line tap
  const handleMobileLineClick = useCallback(
    (props: { lineNumber: number; annotationSide: DiffCommentSide }) => {
      openDraftAt(props.lineNumber, props.annotationSide);
    },
    [openDraftAt]
  );

  // Track which line the finger is over (for long-press)
  const handleLineEnter = useCallback(
    (props: { lineNumber: number; annotationSide: DiffCommentSide }) => {
      lastEnteredLineRef.current = { lineNumber: props.lineNumber, side: props.annotationSide };
    },
    []
  );

  const handleLineLeave = useCallback(() => {
    lastEnteredLineRef.current = null;
  }, []);

  // Long-press touch handlers
  const handleTouchStart = useCallback(
    (e: React.TouchEvent) => {
      clearTimeout(longPressTimerRef.current);
      if (e.touches.length !== 1) {
        touchStartRef.current = null;
        return;
      }

      const touch = e.touches[0];
      touchStartRef.current = { x: touch.clientX, y: touch.clientY };
      longPressTimerRef.current = setTimeout(() => {
        if (lastEnteredLineRef.current) {
          const { lineNumber, side } = lastEnteredLineRef.current;
          openDraftAt(lineNumber, side);
        }
      }, 500);
    },
    [openDraftAt]
  );

  const handleTouchMove = useCallback((e: React.TouchEvent) => {
    if (!touchStartRef.current) return;
    const touch = e.touches[0];
    const dx = touch.clientX - touchStartRef.current.x;
    const dy = touch.clientY - touchStartRef.current.y;
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
      clearTimeout(longPressTimerRef.current);
      touchStartRef.current = null;
      lastEnteredLineRef.current = null;
    }
  }, []);

  const handleTouchEnd = useCallback(() => {
    clearTimeout(longPressTimerRef.current);
    touchStartRef.current = null;
    lastEnteredLineRef.current = null;
  }, []);

  const handleTouchCancel = handleTouchEnd;

  useEffect(() => () => clearTimeout(longPressTimerRef.current), []);

  const diffOptions = useMemo(
    () => ({
      ...baseDiffOptions,
      overflow: "scroll" as const,
      disableFileHeader: true,
      enableGutterUtility: hasContent,
      expandUnchanged: expandUnchanged && canExpand,
      ...(isLargeDiff && { lineDiffType: "none" as const }),
      ...(isMobile &&
        hasContent && {
          onLineClick: handleMobileLineClick,
          onLineEnter: handleLineEnter,
          onLineLeave: handleLineLeave,
        }),
    }),
    [
      baseDiffOptions,
      canExpand,
      expandUnchanged,
      handleLineEnter,
      handleLineLeave,
      handleMobileLineClick,
      hasContent,
      isMobile,
      isLargeDiff,
    ]
  );

  const handleSaveDraft = useCallback(() => {
    const drafts = workspaceLayoutActions.getLayout(workspaceId).diffCommentDrafts;
    const draft = Object.hasOwn(drafts, filePath) ? drafts[filePath] : null;
    if (!draft) return;
    const trimmed = draft.text.trim();
    if (!trimmed) {
      workspaceLayoutActions.setDiffCommentDraft(workspaceId, filePath, null);
      return;
    }
    const newComment: DiffComment = {
      id: createCommentId(),
      lineNumber: draft.lineNumber,
      side: draft.side,
      text: trimmed,
      createdAt: new Date().toISOString(),
    };
    workspaceLayoutActions.addDiffComment(workspaceId, filePath, newComment);
    workspaceLayoutActions.setDiffCommentDraft(workspaceId, filePath, null);
  }, [filePath, workspaceId]);

  const handleCancelDraft = useCallback(() => {
    workspaceLayoutActions.setDiffCommentDraft(workspaceId, filePath, null);
  }, [filePath, workspaceId]);

  const handleRemoveComment = useCallback(
    (id: string) => {
      workspaceLayoutActions.removeDiffComment(workspaceId, filePath, id);
    },
    [filePath, workspaceId]
  );

  const formatCommentForChat = useCallback(
    (comment: DiffComment, lineNumber: number, side: DiffCommentSide) => {
      const fileLabel = filePath || "file";
      const sideLabel = side === "additions" ? "addition" : "deletion";
      return serializeDiffCommentReference({
        file: fileLabel,
        line: lineNumber,
        side: sideLabel,
        text: comment.text,
      });
    },
    [filePath]
  );

  const handleSendToChat = useCallback(
    (comment: DiffComment) => {
      const sid = workspaceLayoutActions.getLayout(workspaceId).activeChatTabSessionId;
      if (!sid) return;
      const text = formatCommentForChat(comment, comment.lineNumber, comment.side);
      sessionComposerActions.appendDraft(sid, text);
    },
    [formatCommentForChat, workspaceId]
  );

  const lineAnnotations = useMemo<DiffLineAnnotation<DiffCommentMeta>[]>(
    () => [
      ...comments.map((comment) => ({
        side: comment.side,
        lineNumber: comment.lineNumber,
        metadata: {
          id: comment.id,
          text: comment.text,
          createdAt: comment.createdAt,
        },
      })),
      ...(draftComment
        ? [
            {
              side: draftComment.side,
              lineNumber: draftComment.lineNumber,
              metadata: {
                id: "draft",
                text: draftComment.text,
                isDraft: true,
              },
            },
          ]
        : []),
    ],
    [comments, draftComment]
  );

  const renderAnnotation = useCallback(
    (annotation: DiffLineAnnotation<DiffCommentMeta>) => {
      const meta = annotation.metadata;
      if (!meta) return null;

      if (meta.isDraft) {
        const draft = draftComment;
        return (
          <div className="diff-comment-card">
            <Textarea
              value={draft?.text ?? ""}
              onChange={(event) => {
                const drafts = workspaceLayoutActions.getLayout(workspaceId).diffCommentDrafts;
                const current = Object.hasOwn(drafts, filePath) ? drafts[filePath] : null;
                if (!current) return;
                workspaceLayoutActions.setDiffCommentDraft(workspaceId, filePath, {
                  ...current,
                  text: event.target.value,
                });
              }}
              placeholder="Add a review comment…"
              className="min-h-[88px] text-sm"
            />
            <div className="diff-comment-actions">
              <Button
                size="sm"
                className="diff-comment-save"
                onClick={handleSaveDraft}
                disabled={!draft?.text.trim()}
              >
                Save comment
              </Button>
              <Button size="sm" variant="ghost" onClick={handleCancelDraft}>
                Cancel
              </Button>
            </div>
          </div>
        );
      }

      const savedComment: DiffComment = {
        id: meta.id,
        lineNumber: annotation.lineNumber,
        side: annotation.side,
        text: meta.text,
        createdAt: meta.createdAt ?? "",
      };

      return (
        <div className="diff-comment-card">
          <p className="diff-comment-text">{meta.text}</p>
          <div className="diff-comment-actions">
            <Button size="sm" variant="ghost" onClick={() => handleSendToChat(savedComment)}>
              <MessageSquarePlus className="h-3.5 w-3.5" />
              Add to chat
            </Button>
            <Button size="sm" variant="ghost" onClick={() => handleRemoveComment(meta.id)}>
              Remove
            </Button>
          </div>
        </div>
      );
    },
    [
      draftComment,
      filePath,
      handleCancelDraft,
      handleRemoveComment,
      handleSaveDraft,
      handleSendToChat,
      workspaceId,
    ]
  );

  return (
    <div
      className="relative"
      {...(isMobile &&
        hasContent && {
          onTouchStart: handleTouchStart,
          onTouchMove: handleTouchMove,
          onTouchEnd: handleTouchEnd,
          onTouchCancel: handleTouchCancel,
          onContextMenu: (e: React.MouseEvent) => {
            const target = e.target as HTMLElement;
            if (target.closest("textarea, input, [contenteditable]")) return;
            e.preventDefault();
          },
        })}
    >
      {isLoading ? (
        <div className="flex items-center justify-center px-6 py-6">
          <div className="w-full max-w-none animate-pulse space-y-2.5">
            {["w-4/5", "w-3/4", "w-5/6", "w-2/3", "w-4/6"].map((width, index) => (
              <div key={index} className="flex items-center gap-3">
                <div className="bg-muted/30 h-3 w-8 rounded-sm" />
                <div className={`h-3 ${width} bg-muted/30 rounded-sm`} />
              </div>
            ))}
          </div>
        </div>
      ) : errorProp ? (
        <div className="text-muted-foreground/60 flex items-center justify-center py-6">
          <div className="flex max-w-sm flex-col items-center gap-2 text-center">
            <p className="text-sm">{errorProp}</p>
          </div>
        </div>
      ) : diffIsEmpty ? (
        <div className="text-muted-foreground/60 flex items-center justify-center py-6">
          <p className="text-sm">
            {fileChange.status === "renamed" ? "The contents are unchanged." : "No changes"}
          </p>
        </div>
      ) : !displayFileDiff ? (
        <div className="text-muted-foreground/60 flex items-center justify-center py-6">
          <p className="text-sm">Unable to render diff</p>
        </div>
      ) : (
        <div className={cn("animate-fade-in diffs-theme", isMobile && "diffs-theme-compact")}>
          <FileDiff<DiffCommentMeta>
            fileDiff={displayFileDiff}
            options={diffOptions}
            disableWorkerPool
            lineAnnotations={lineAnnotations}
            renderAnnotation={renderAnnotation}
            renderGutterUtility={(getHoveredLine) => (
              <button
                type="button"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  handleStartComment(getHoveredLine);
                }}
                className="diff-hover-action"
                title="Add comment"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            )}
            style={EMBEDDED_DIFF_STYLE}
          />
        </div>
      )}
    </div>
  );
}

// Above this threshold, disable word-level diffs
const LARGE_DIFF_LINE_THRESHOLD = 2000;

function countDiffLines(fileDiff: FileDiffMetadata): number {
  let total = 0;
  for (const hunk of fileDiff.hunks) {
    total += hunk.additionCount + hunk.deletionCount;
  }
  return total;
}
