import { toast } from "sonner";
import { AnimatePresence } from "framer-motion";
import { AtSign, ImagePlus } from "lucide-react";
import { ImageDropTarget } from "@/features/session/ui/ImageDropTarget";
import { PastedImageCard } from "@/features/session/ui/PastedImageCard";
import { PastedTextCard } from "@/features/session/ui/PastedTextCard";
import { MissingAttachments } from "@/features/session/ui/MissingAttachments";
import { attachImageFiles } from "@/features/session/store/sessionComposerStore";
import {
  extractImagesFromClipboard,
  SUPPORTED_IMAGE_TYPES,
} from "@/features/session/lib/imageAttachments";
import type { InputOf } from "@shared/api/op";
import { useRef, useEffect, useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { api } from "@shared/api";
import {
  BOARD_BODY_LIMIT as MAX_LENGTH,
  boardAttachmentIssue,
  boardImageUpload,
  boardReadOnlyReason,
  channelName,
  type BoardDetail,
  type BoardPost,
} from "@shared/boards";
import { classifyPastedText, shouldCollapsePastedText, utf8ByteLength } from "@shared/pasted-text";
import { getErrorMessage } from "@shared/lib/errors";
import {
  ComposerInputGroup,
  ComposerSendButton,
  InputGroupTextarea,
  InputGroupAddon,
} from "@/components/ui/input-group";
import { useComposerDraft } from "@/features/session/hooks/useSessionComposer";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import { ComposerTray } from "@/features/session/ui/ComposerTray";
import { isImeComposing } from "@/shared/lib/keyboard";
import { cn } from "@/shared/lib/utils";
import { useWorkspaceMention, WorkspaceMentionList } from "./WorkspaceMention";

export function boardComposerId(id: string, thread?: number, answerTo?: number) {
  if (answerTo) return `board:${id}:answer:${answerTo}`;
  return thread ? `board:${id}:${thread}` : `board:${id}`;
}

export function BoardComposer({
  board,
  thread,
  answerTo,
  posts,
  onPosted,
}: {
  board: BoardDetail;
  thread?: number;
  answerTo?: number;
  posts: readonly BoardPost[];
  onPosted: () => void;
}) {
  const composerId = boardComposerId(board.id, thread, answerTo);
  const {
    draft,
    setDraft,
    beginSubmission,
    finishSubmission,
    pendingSubmission,
    imageAttachments,
    removeImageAttachment,
    pastedTexts,
    addPastedText,
    updatePastedText,
    removePastedText,
    missingPictures,
    missingPastedTexts,
    dismissMissingAttachments,
  } = useComposerDraft(composerId);
  const [reads, setReads] = useState(0);
  const picker = useRef<HTMLInputElement>(null);
  const runtime = useRuntimeClient();
  const send = useMutation({
    mutationFn: (post: InputOf<typeof api.postBoardMessage>) =>
      runtime.call(api.postBoardMessage, post),
    onSuccess: (_, { postId }) => {
      if (finishSubmission(postId)) onPosted();
    },
  });
  // A live read may confirm a send even when its acknowledgement was lost.
  useEffect(() => {
    if (
      pendingSubmission &&
      posts.some((post) => post.id === pendingSubmission.id) &&
      finishSubmission(pendingSubmission.id)
    )
      onPosted();
  }, [pendingSubmission, posts, finishSubmission, onPosted]);
  // `@` completes the name of a workspace the board reports on into the sentence.
  const choices = useMemo(
    () =>
      Object.entries(board.workspaces).flatMap(([id, { name, archived }]) =>
        archived ? [] : [{ id, name }]
      ),
    [board.workspaces]
  );
  const mention = useWorkspaceMention(draft, setDraft, choices, MAX_LENGTH);
  if (board.read_only)
    return (
      <p className="text-text-muted px-4 py-3 text-sm">{boardReadOnlyReason[board.read_only]}</p>
    );
  const label = answerTo
    ? "Your answer…"
    : thread
      ? "Reply…"
      : "Message #" + channelName(board.name);
  const commenting = !answerTo && board.questions?.some((q) => q.thread === thread);
  const hasContent = !!draft.trim() || imageAttachments.length > 0 || pastedTexts.length > 0;
  const imageSizes = imageAttachments.map((image) => image.file.size);
  const textSizes = pastedTexts.map((paste) => utf8ByteLength(paste.content));
  const sizeIssue = boardAttachmentIssue(imageSizes, textSizes);
  const canSend = hasContent && !send.isPending && !reads && !sizeIssue;
  const attach = async (files: File[]) => {
    const allowed = files.filter((file) => SUPPORTED_IMAGE_TYPES.has(file.type));
    if (allowed.length < files.length) toast.error("Attach PNG, JPEG, GIF, or WebP images.");
    if (!allowed.length) return;
    const issue = boardAttachmentIssue(
      [...imageSizes, ...allowed.map((file) => file.size)],
      textSizes
    );
    if (issue) {
      toast.error(issue);
      return;
    }
    setReads((count) => count + 1);
    try {
      await attachImageFiles(composerId, allowed);
    } finally {
      setReads((count) => count - 1);
    }
  };
  const stagePastedText = (text: string) => {
    if (text.includes("\0")) {
      toast.error("Pasted text must be valid UTF-8 text.");
      return;
    }
    const issue = boardAttachmentIssue(imageSizes, [...textSizes, utf8ByteLength(text)]);
    if (issue) {
      toast.error(issue);
      return;
    }
    addPastedText(text);
  };
  const expandPastedText = (id: string) => {
    const paste = pastedTexts.find((item) => item.id === id);
    if (!paste) return;
    const nextDraft = draft.trim() ? `${draft}\n\n${paste.content}` : paste.content;
    if (nextDraft.length > MAX_LENGTH) {
      toast.error(
        `Expanded text exceeds the ${MAX_LENGTH.toLocaleString("en-US")}-character message limit.`
      );
      return;
    }
    setDraft(nextDraft);
    removePastedText(id);
  };
  const submit = () => {
    if (canSend)
      send.mutate({
        boardId: board.id,
        thread,
        answerTo,
        postId: beginSubmission(draft),
        body: draft,
        ...(imageAttachments.length > 0 && {
          images: imageAttachments.map((image) => ({
            name: image.file.name,
            mimeType: boardImageUpload.shape.mimeType.parse(image.type),
            data: image.preview.slice(image.preview.indexOf(",") + 1),
          })),
        }),
        ...(pastedTexts.length > 0 && {
          texts: pastedTexts.map((paste) => ({
            name: classifyPastedText(paste.content).title,
            content: paste.content,
          })),
        }),
      });
  };
  return (
    <form
      aria-label={answerTo ? "Answer question" : thread ? "Reply to thread" : "Channel message"}
      className="shrink-0 px-3 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-4"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <ImageDropTarget
        composerId={composerId}
        onFiles={attach}
        className="isolate grid grid-cols-1 [--tray-cap:min(320px,40dvh)] [&>[data-slot=input-group]]:z-10 [&>[data-slot=input-group]]:row-start-2"
      >
        <AnimatePresence initial={false}>
          {mention.open && (
            <ComposerTray>
              <WorkspaceMentionList mention={mention} />
            </ComposerTray>
          )}
        </AnimatePresence>
        <ComposerInputGroup>
          <MissingAttachments
            pictures={missingPictures}
            pastedTexts={missingPastedTexts}
            onDismiss={dismissMissingAttachments}
          />
          {imageAttachments.length > 0 && (
            <div className="flex w-full flex-wrap gap-2 px-4 pt-3">
              {imageAttachments.map((image) => (
                <PastedImageCard
                  key={image.id}
                  preview={image.preview}
                  fileName={image.file.name}
                  size="sm"
                  onRemove={() => removeImageAttachment(image.id)}
                />
              ))}
            </div>
          )}
          {pastedTexts.length > 0 && (
            <div
              className={cn(
                "flex w-full flex-wrap gap-1.5 px-4 pt-3",
                imageAttachments.length > 0 && "pt-2"
              )}
            >
              <AnimatePresence mode="popLayout" initial={false}>
                {pastedTexts.map((paste) => {
                  const expandedLen = (draft.trim() ? draft.length + 2 : 0) + paste.content.length;
                  return (
                    <PastedTextCard
                      key={paste.id}
                      content={paste.content}
                      onRemove={() => removePastedText(paste.id)}
                      onUpdate={(next) => updatePastedText(paste.id, next)}
                      onExpand={() => expandPastedText(paste.id)}
                      expandDisabledReason={
                        expandedLen > MAX_LENGTH
                          ? `Exceeds ${MAX_LENGTH.toLocaleString("en-US")}-character message limit`
                          : undefined
                      }
                    />
                  );
                })}
              </AnimatePresence>
            </div>
          )}
          <InputGroupTextarea
            {...mention.textareaProps}
            aria-label={label}
            placeholder={commenting ? "Add a comment…" : label}
            rows={2}
            maxLength={MAX_LENGTH}
            value={draft}
            onPaste={(event) => {
              const files = extractImagesFromClipboard(event);
              if (files.length) {
                event.preventDefault();
                void attach(files);
                return;
              }
              const text = event.clipboardData.getData("text/plain");
              if (text && shouldCollapsePastedText(text)) {
                event.preventDefault();
                stagePastedText(text);
              }
            }}
            onChange={(event) => {
              setDraft(event.target.value);
              mention.track(event.target);
            }}
            onKeyDown={(event) => {
              if (mention.onKeyDown(event)) event.preventDefault();
              else if (event.key === "Enter" && !event.shiftKey && !isImeComposing(event)) {
                event.preventDefault();
                submit();
              }
            }}
            className="placeholder:text-placeholder max-h-48 min-h-12 overflow-y-auto px-4 py-3 pointer-coarse:text-[16px]"
          />
          <InputGroupAddon align="block-end" className="justify-between px-2 pt-0 pb-2">
            <input
              type="file"
              hidden
              multiple
              accept={[...SUPPORTED_IMAGE_TYPES].join(",")}
              ref={picker}
              onChange={(event) => {
                void attach(Array.from(event.target.files ?? []));
                event.target.value = "";
              }}
            />
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                aria-label="Attach images"
                title="Attach images"
                className="control-interaction text-text-muted hover:bg-control-hover grid size-8 place-items-center rounded-md"
                onClick={() => picker.current?.click()}
              >
                <ImagePlus size={16} />
              </button>
              <button
                type="button"
                aria-label="Mention a workspace"
                title="Mention a workspace (@)"
                className={cn(
                  "control-interaction text-text-muted hover:bg-control-hover grid size-8 place-items-center rounded-md",
                  mention.open && "bg-control-hover"
                )}
                onMouseDown={(event) => event.preventDefault()}
                onClick={mention.toggle}
              >
                <AtSign size={16} />
              </button>
            </div>
            <ComposerSendButton
              hasContent={hasContent}
              type="submit"
              aria-label={answerTo ? "Send answer" : thread ? "Send reply" : "Send message"}
              disabled={!canSend}
            />
          </InputGroupAddon>
        </ComposerInputGroup>
      </ImageDropTarget>
      {sizeIssue && (
        <p role="alert" className="text-accent-red mt-1 text-sm">
          {sizeIssue}
        </p>
      )}
      {send.error && pendingSubmission?.id === send.variables?.postId && (
        <p role="alert" className="text-accent-red mt-1 text-sm">
          {getErrorMessage(send.error)}
        </p>
      )}
    </form>
  );
}
