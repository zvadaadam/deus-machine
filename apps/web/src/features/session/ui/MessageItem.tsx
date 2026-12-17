import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import {
  extractPastedTextsFromTexts,
  formatPastedTextForCopy,
  type ParsedPastedText,
} from "@shared/pasted-text";
import { getRuntimeClient, runtimeForQueryClient } from "@/platform/ws";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import { tempo } from "@/shared/lib/tempo";
import type { Message } from "@/shared/types";
import { useSession } from "../context";
import { readUserMessageContent } from "../lib/userMessageContent";
import { useTranscriptFold } from "../lib/openChat";
import { TextBlock } from "./blocks/TextBlock";
import { bubbleClass, type BubbleJoins } from "./bubble";
import { SentFrom } from "./SentFrom";
import { AttachedConversation } from "./AttachedConversation";
import { PastedTextChip } from "./PastedTextCard";
import { PastedTextModal } from "./PastedTextModal";
import { readAsk } from "@shared/bot-messages";

import { cn } from "@/shared/lib/utils";
import { Check, Copy, ChevronDown, ChevronUp, Image } from "lucide-react";
import { ActionButton } from "./ActionButton";
import type { PendingMessageState } from "../lib/chatTimeline";
import { useCopyToClipboard } from "@/shared/hooks";
import { useMemo, memo, useState, useRef, useLayoutEffect } from "react";
import { AnimatePresence, m, useReducedMotion } from "framer-motion";

const COLLAPSE_MAX_HEIGHT = 144;
/** Require enough overflow beyond COLLAPSE_MAX_HEIGHT so 1–3 extra lines are shown instead of hidden behind "Show more". */
const COLLAPSE_OVERFLOW_BUFFER = 64;
const COLLAPSE_THRESHOLD = COLLAPSE_MAX_HEIGHT + COLLAPSE_OVERFLOW_BUFFER;
const COLLAPSE_FADE_HEIGHT = 28;
const COLLAPSE_MASK = `linear-gradient(to bottom, var(--mask-solid) calc(100% - ${COLLAPSE_FADE_HEIGHT}px), var(--mask-transparent) 100%)`;

interface MessageItemProps extends BubbleJoins {
  message: Message;
  /** The chat is a bot's: a message another chat's agent sent there may be an ask. */
  botChat?: boolean;
  /** Renders a subtle in-flight surface and caption while waiting to be read or echoed. */
  pending?: PendingMessageState;
  /** Fallback image count shown on a pending bubble before the echo carries image parts. */
  pendingImages?: number;
}

function MessagePastedTextModal({
  paste,
  open,
  onClose,
}: {
  paste: ParsedPastedText;
  open: boolean;
  onClose: () => void;
}) {
  const { workspaceId, cloud } = useSession();
  const runtime = useRuntimeClient();
  const shouldFetch = Boolean(open && paste.truncated && paste.path && workspaceId && !cloud);
  const { data, isLoading, error } = useQuery({
    queryKey: [api.fileContent.name, workspaceId, paste.path],
    queryFn: () => runtime.call(api.fileContent, { workspaceId: workspaceId!, path: paste.path! }),
    enabled: shouldFetch,
    staleTime: Infinity,
  });

  const fullContent = shouldFetch ? (data?.content ?? null) : paste.content;
  return (
    <PastedTextModal
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      title={paste.title}
      kind={paste.kind}
      lines={paste.lines}
      bytes={paste.bytes}
      path={paste.path}
      content={fullContent}
      fallbackContent={shouldFetch ? paste.content : null}
      isLoading={shouldFetch && isLoading}
      loadError={shouldFetch && error ? getErrorMessage(error) : null}
    />
  );
}

/**
 * The person's message, including attachments and its joins with adjacent user bubbles. In a
 * bot's chat, a message another chat's agent sent is the ask: its question, the conversation attached.
 */
export const MessageItem = memo(function MessageItem({
  message,
  botChat = false,
  pending,
  pendingImages = 0,
  previous,
  next,
}: MessageItemProps) {
  const { workspaceId, cloud } = useSession();
  const queryClient = useQueryClient();
  const { copy, copied } = useCopyToClipboard();
  const [isExpanded, toggle] = useTranscriptFold("message", message.id);
  const [shouldCollapse, setShouldCollapse] = useState(false);
  const [activePaste, setActivePaste] = useState<ParsedPastedText | null>(null);
  const [lastPaste, setLastPaste] = useState<ParsedPastedText | null>(null);
  if (activePaste && activePaste !== lastPaste) setLastPaste(activePaste);
  const shownPaste = activePaste ?? lastPaste;
  const reduced = useReducedMotion();
  const contentRef = useRef<HTMLDivElement>(null);

  /**
   * `parts` is the source of truth — the engine's user echo, and the composer's
   * optimistic bubble, which builds the same shapes locally.
   */
  const { images, rawTexts, pastedTexts, texts, ask } = useMemo(() => {
    const content = readUserMessageContent(message);
    const ask =
      botChat && message.origin?.kind === "session" ? readAsk(content.texts.join("\n")) : undefined;
    const rawTexts = ask ? [ask.question] : content.texts;
    const { pastedTexts, remainingTexts } = extractPastedTextsFromTexts(rawTexts);
    return {
      images: content.images,
      rawTexts,
      pastedTexts,
      texts: remainingTexts,
      ask,
    };
  }, [message, botChat]);

  const hasTextContent = texts.length > 0;
  const hasCopyableContent = hasTextContent || pastedTexts.length > 0;
  const collapsed = shouldCollapse && !isExpanded;

  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el) return;

    const measure = () => {
      setShouldCollapse(el.scrollHeight > COLLAPSE_THRESHOLD);
    };

    measure();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [images, texts]);

  const handleCopy = () => {
    const materializedPaths =
      workspaceId && !cloud
        ? Array.from(
            new Set(
              pastedTexts
                .filter((paste): paste is ParsedPastedText & { path: string } =>
                  Boolean(paste.truncated && paste.path)
                )
                .map((paste) => paste.path)
            )
          )
        : [];
    if (materializedPaths.length === 0) {
      void copy(formatPastedTextForCopy(rawTexts));
      return;
    }
    const runtime = runtimeForQueryClient(queryClient) ?? getRuntimeClient();
    void (async () => {
      const resolved = new Map<string, string>();
      const results = await Promise.allSettled(
        materializedPaths.map(async (path) => {
          const file = await queryClient.fetchQuery({
            queryKey: [api.fileContent.name, workspaceId, path],
            queryFn: () => runtime.call(api.fileContent, { workspaceId: workspaceId!, path }),
            staleTime: Infinity,
          });
          return { path, content: file.content };
        })
      );
      for (const result of results) {
        if (result.status === "fulfilled" && typeof result.value.content === "string") {
          resolved.set(result.value.path, result.value.content);
        }
      }
      await copy(formatPastedTextForCopy(rawTexts, resolved));
    })();
  };

  const copyAction = !pending && hasCopyableContent && (
    <ActionButton
      icon={copied ? Check : Copy}
      label={copied ? "Copied" : "Copy"}
      onClick={handleCopy}
      active={copied}
      showLabel={false}
      className="h-6 w-6 justify-center rounded-md px-0"
    />
  );

  const copyVisibility = cn(
    "pointer-events-none opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100",
    copied && "pointer-events-auto opacity-100"
  );

  return (
    <div className="group relative flex flex-col items-end gap-1">
      {message.origin && <SentFrom origin={message.origin} />}
      <div className="flex w-full items-center justify-end">
        {copyAction && next && (
          <div className={cn("shrink-0 pr-1.5", copyVisibility)}>{copyAction}</div>
        )}
        <div
          data-pending-state={pending}
          className={cn(
            bubbleClass("user", { previous, next }),
            "user-bubble tempo-moderate relative min-w-0 ring-1 transition-[background-color,box-shadow,color] ring-inset motion-reduce:transition-none",
            pending
              ? "bg-user-bubble-pending ring-user-bubble-pending-border text-text-secondary"
              : "bg-user-bubble from-user-bubble to-user-bubble-top ring-user-bubble-border bg-linear-to-t shadow-[inset_0_1px_0_var(--user-bubble-highlight),0_1px_2px_var(--user-bubble-shadow)]"
          )}
        >
          {images.length === 0 && pendingImages > 0 && (
            <div
              role="img"
              aria-label={`${pendingImages} ${pendingImages === 1 ? "image" : "images"}`}
              className={cn(
                "border-border-default bg-control-surface/60 text-text-secondary inline-flex w-fit items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs",
                (pastedTexts.length > 0 || hasTextContent) && "mb-2"
              )}
            >
              <Image aria-hidden="true" className="text-text-tertiary size-3.5 shrink-0" />
              <span>
                {pendingImages} {pendingImages === 1 ? "image" : "images"}
              </span>
            </div>
          )}

          {images.length > 0 && (
            <div
              className={cn(
                "flex flex-wrap gap-1.5",
                (pastedTexts.length > 0 || hasTextContent) && "mb-2"
              )}
            >
              {images.map((src, idx) => (
                <div
                  key={`${message.id}:img:${idx}`}
                  className="border-border/60 h-[80px] w-[80px] shrink-0 overflow-hidden rounded-lg border"
                >
                  <img src={src} alt="Pasted image" className="h-full w-full object-cover" />
                </div>
              ))}
            </div>
          )}

          {pastedTexts.length > 0 && (
            <div className={cn("flex flex-wrap gap-1.5", hasTextContent && "mb-2")}>
              {pastedTexts.map((paste, idx) => (
                <PastedTextChip
                  key={`${message.id}:paste:${idx}`}
                  kind={paste.kind}
                  title={paste.title}
                  lines={paste.lines}
                  bytes={paste.bytes}
                  variant="bubble"
                  onClick={() => setActivePaste(paste)}
                />
              ))}
            </div>
          )}

          {hasTextContent && (
            <m.div
              ref={contentRef}
              id={`message-content-${message.id}`}
              className="relative min-w-0 overflow-hidden"
              style={
                collapsed ? { WebkitMaskImage: COLLAPSE_MASK, maskImage: COLLAPSE_MASK } : undefined
              }
              animate={
                shouldCollapse
                  ? { height: isExpanded ? "auto" : COLLAPSE_MAX_HEIGHT }
                  : { height: "auto" }
              }
              initial={false}
              transition={
                reduced ? { type: false } : isExpanded ? tempo.moderate : tempo.moderate.exit
              }
            >
              {texts.map((text, idx) => (
                <TextBlock
                  key={`${message.id}:text:${idx}`}
                  block={text}
                  role="user"
                  muted={Boolean(pending)}
                />
              ))}
            </m.div>
          )}

          {shouldCollapse && (
            <button
              type="button"
              onClick={toggle}
              className="text-secondary-foreground hover:text-foreground mt-2 flex items-center gap-1 text-xs font-normal transition-colors"
              aria-expanded={isExpanded}
              aria-controls={`message-content-${message.id}`}
            >
              {isExpanded ? (
                <>
                  Show less
                  <ChevronUp className="h-3 w-3" />
                </>
              ) : (
                <>
                  Show more
                  <ChevronDown className="h-3 w-3" />
                </>
              )}
            </button>
          )}
        </div>
      </div>

      <AnimatePresence initial={false}>
        {pending && (
          <m.span
            key="pending-status"
            role="status"
            initial={reduced ? false : { opacity: 0, y: 2 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: -2, transition: tempo.fast.exit }}
            transition={reduced ? { type: false } : tempo.fast}
            className="text-text-tertiary pr-1 text-xs whitespace-nowrap select-none"
          >
            {pending === "sending" ? "Sending" : "Waiting to be read"}
          </m.span>
        )}
      </AnimatePresence>

      {ask && ask.conversation.length > 0 && (
        <AttachedConversation messageId={message.id} conversation={ask.conversation} />
      )}

      {copyAction && !next && (
        <div className={cn("absolute top-full right-0 z-10 pt-1", copyVisibility)}>
          {copyAction}
        </div>
      )}

      {shownPaste && (
        <MessagePastedTextModal
          paste={shownPaste}
          open={Boolean(activePaste)}
          onClose={() => setActivePaste(null)}
        />
      )}
    </div>
  );
});
