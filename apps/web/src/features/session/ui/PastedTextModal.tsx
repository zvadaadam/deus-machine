import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownToLine, Braces, Check, Copy, Loader2, Pencil, Trash2, X } from "lucide-react";
import {
  classifyPastedText,
  formatPastedTextStats,
  type PastedTextKind,
} from "@shared/pasted-text";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useCopyToClipboard } from "@/shared/hooks";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { cn } from "@/shared/lib/utils";

export const PASTE_KIND_BADGE_CLASS: Record<PastedTextKind, string> = {
  JSON: "bg-accent-blue/12 text-accent-blue border-accent-blue/25",
  LOG: "bg-warning/12 text-warning border-warning/25",
  DIFF: "bg-accent-green/12 text-accent-green border-accent-green/25",
  MD: "bg-accent-gold/12 text-accent-gold border-accent-gold/25",
  TXT: "bg-control-surface text-text-secondary border-border-default",
};

const PREVIEW_RENDER_CHAR_CAP = 250_000;
const JSON_PRETTY_MAX_CHARS = 256 * 1024;

export interface PastedTextModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  kind: PastedTextKind;
  lines?: number;
  bytes?: number;
  path?: string;
  /** Full text content when available. */
  content?: string | null;
  /** Optional fallback preview when a materialized local file is unavailable on disk. */
  fallbackContent?: string | null;
  isLoading?: boolean;
  loadError?: string | null;
  /** Staged-chip actions (omit for read-only sent chips). */
  onSave?: (nextContent: string) => void;
  onExpand?: () => void;
  expandDisabledReason?: string;
  onRemove?: () => void;
}

export function PastedTextModal(props: PastedTextModalProps) {
  const mobile = useIsMobile();
  const Container = mobile ? Sheet : Dialog;
  const Content = mobile ? SheetContent : DialogContent;
  const Title = mobile ? SheetTitle : DialogTitle;
  const trigger = useRef<HTMLElement | null>(null);

  return (
    <Container open={props.open} onOpenChange={props.onOpenChange}>
      <Content
        {...(mobile ? { side: "bottom" as const } : {})}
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
            ? "border-border-subtle bg-background flex h-[88dvh] w-full flex-col gap-0 overflow-hidden rounded-t-2xl border-t p-0 pb-[env(safe-area-inset-bottom)]"
            : "border-border-subtle bg-background flex h-[min(82dvh,46rem)] w-[min(92vw,52rem)] max-w-none flex-col gap-0 overflow-hidden rounded-xl p-0 shadow-2xl sm:max-w-none"
        }
      >
        {props.open && <PastedTextModalBody {...props} Title={Title} />}
      </Content>
    </Container>
  );
}

function PastedTextModalBody({
  onOpenChange,
  title,
  kind,
  lines,
  bytes,
  path,
  content,
  fallbackContent,
  isLoading = false,
  loadError = null,
  onSave,
  onExpand,
  expandDisabledReason,
  onRemove,
  Title,
}: PastedTextModalProps & { Title: typeof DialogTitle | typeof SheetTitle }) {
  const { copy, copied } = useCopyToClipboard();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(content ?? "");
  const [prettyJson, setPrettyJson] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const editorRef = useRef<HTMLTextAreaElement>(null);

  const effectiveContent = content ?? fallbackContent ?? "";
  const isShowingFallback = !content && Boolean(fallbackContent);

  const liveMeta = useMemo(() => {
    if (editing) return classifyPastedText(draft);
    if (content != null && (lines === undefined || bytes === undefined)) {
      const classified = classifyPastedText(content);
      return {
        kind,
        title,
        lines: lines ?? classified.lines,
        bytes: bytes ?? classified.bytes,
      };
    }
    return { kind, title, lines, bytes };
  }, [editing, draft, content, kind, title, lines, bytes]);

  const formattedJson = useMemo(() => {
    if (kind !== "JSON" || !effectiveContent || effectiveContent.length > JSON_PRETTY_MAX_CHARS) {
      return null;
    }
    try {
      const formatted = JSON.stringify(JSON.parse(effectiveContent), null, 2);
      return formatted !== effectiveContent ? formatted : null;
    } catch {
      return null;
    }
  }, [kind, effectiveContent]);

  useEffect(() => {
    if (editing) editorRef.current?.focus();
  }, [editing]);

  const displayedText = prettyJson && formattedJson ? formattedJson : effectiveContent;
  const isRenderCapped = !showAll && displayedText.length > PREVIEW_RENDER_CHAR_CAP;
  const visibleText = isRenderCapped
    ? displayedText.slice(0, PREVIEW_RENDER_CHAR_CAP)
    : displayedText;

  const stats = formatPastedTextStats(liveMeta.lines, liveMeta.bytes);
  const canSave = draft.trim().length > 0;

  function startEdit() {
    setDraft(content ?? "");
    setEditing(true);
  }

  function handleSave() {
    if (!onSave || !canSave) return;
    onSave(draft);
    setEditing(false);
  }

  return (
    <div
      data-no-thread-open="true"
      className="bg-background flex h-full min-h-0 flex-col overflow-hidden"
    >
      <header className="border-border-subtle bg-bg-surface flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={cn(
              "inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 font-mono text-[10px] leading-none font-semibold tracking-wide uppercase",
              PASTE_KIND_BADGE_CLASS[liveMeta.kind]
            )}
          >
            {liveMeta.kind}
          </span>
          <div className="min-w-0 flex-1">
            <Title className="text-foreground truncate text-sm font-medium">{liveMeta.title}</Title>
            <div className="text-text-muted flex flex-wrap items-center gap-x-2 text-xs tabular-nums">
              {stats && <span>{stats}</span>}
              {path && <span className="truncate font-mono text-[11px]">{path}</span>}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!editing && formattedJson && (
            <Button
              type="button"
              variant={prettyJson ? "secondary" : "ghost"}
              size="xs"
              onClick={() => setPrettyJson((prev) => !prev)}
              title={prettyJson ? "Show raw JSON" : "Format JSON"}
              className="gap-1"
            >
              <Braces className="size-3.5" aria-hidden />
              <span className="hidden sm:inline">{prettyJson ? "Raw" : "Format"}</span>
            </Button>
          )}

          {!editing && effectiveContent && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => copy(effectiveContent)}
              title={copied ? "Copied" : "Copy text"}
              aria-label={copied ? "Copied" : "Copy text"}
              className="gap-1"
            >
              {copied ? (
                <Check className="text-accent-green size-3.5" aria-hidden />
              ) : (
                <Copy className="size-3.5" aria-hidden />
              )}
              <span>{copied ? "Copied" : "Copy"}</span>
            </Button>
          )}

          {!editing && onSave && content != null && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={startEdit}
              title="Edit pasted text"
              className="gap-1"
            >
              <Pencil className="size-3.5" aria-hidden />
              <span>Edit</span>
            </Button>
          )}

          {!editing && onExpand && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={Boolean(expandDisabledReason)}
              title={expandDisabledReason ?? "Expand into composer"}
              onClick={() => {
                onExpand();
                onOpenChange(false);
              }}
              className="gap-1"
            >
              <ArrowDownToLine className="size-3.5" aria-hidden />
              <span className="hidden sm:inline">Expand into composer</span>
              <span className="sm:hidden">Expand</span>
            </Button>
          )}

          {!editing && onRemove && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              title="Remove pasted text"
              aria-label="Remove pasted text"
              onClick={() => {
                onRemove();
                onOpenChange(false);
              }}
              className="text-text-muted hover:text-accent-red"
            >
              <Trash2 className="size-3.5" aria-hidden />
            </Button>
          )}

          <button
            type="button"
            onClick={() => onOpenChange(false)}
            title="Close"
            aria-label="Close"
            className="control-interaction text-text-muted hover:text-foreground hover:bg-control-hover flex size-8 items-center justify-center rounded-lg pointer-coarse:size-10"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {editing ? (
          <>
            <textarea
              ref={editorRef}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              aria-label="Edit pasted text"
              className="bg-background text-foreground min-h-0 flex-1 resize-none overflow-auto p-4 font-mono text-xs leading-relaxed outline-none"
            />
            <footer className="border-border-subtle bg-bg-surface flex shrink-0 items-center justify-end gap-2 border-t px-4 py-2.5">
              <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
                Cancel
              </Button>
              <Button type="button" size="sm" disabled={!canSave} onClick={handleSave}>
                Save changes
              </Button>
            </footer>
          </>
        ) : isLoading ? (
          <div className="text-text-muted flex flex-1 items-center justify-center gap-2 text-sm">
            <Loader2 className="size-4 animate-spin" aria-hidden />
            <span>Loading pasted text…</span>
          </div>
        ) : loadError && !effectiveContent ? (
          <div className="text-text-muted flex flex-1 items-center justify-center p-6 text-center text-sm">
            <p className="max-w-sm">{loadError}</p>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-auto p-4">
            {isShowingFallback && (
              <p className="border-border-default bg-bg-surface text-text-secondary mb-3 rounded-lg border px-3 py-2 text-xs">
                {loadError
                  ? `Showing saved preview (${loadError}).`
                  : "Showing saved preview. Full file is no longer available on disk."}
              </p>
            )}
            <pre className="text-foreground font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">
              {visibleText}
            </pre>
            {isRenderCapped && (
              <div className="border-border-subtle mt-4 flex items-center justify-between gap-2 border-t pt-3 text-xs">
                <span className="text-text-muted">
                  Showing first {(PREVIEW_RENDER_CHAR_CAP / 1000).toLocaleString("en-US")}k
                  characters for fast viewing. Copy always copies the full text.
                </span>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  onClick={() => setShowAll(true)}
                >
                  Show full text
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
