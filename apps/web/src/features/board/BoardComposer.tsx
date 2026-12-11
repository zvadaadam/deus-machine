import { toast } from "sonner";
import { AnimatePresence } from "framer-motion";
import { AtSign, ImagePlus } from "lucide-react";
import { ImageDropTarget } from "@/features/session/ui/ImageDropTarget";
import { PastedImageCard } from "@/features/session/ui/PastedImageCard";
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
  boardImageUpload,
  boardImageIssue,
  boardReadOnlyReason,
  channelName,
  type BoardDetail,
  type BoardPost,
} from "@shared/boards";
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

const MAX_LENGTH = 8000;

export function BoardComposer({
  board,
  thread,
  posts,
  onPosted,
}: {
  board: BoardDetail;
  thread?: number;
  posts: readonly BoardPost[];
  onPosted: () => void;
}) {
  const composerId = thread ? `board:${board.id}:${thread}` : `board:${board.id}`;
  const {
    draft,
    setDraft,
    beginSubmission,
    finishSubmission,
    pendingSubmission,
    imageAttachments,
    removeImageAttachment,
    missingPictures,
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
  const label = thread ? "Reply…" : "Message #" + channelName(board.name);
  const hasContent = !!draft.trim() || imageAttachments.length > 0;
  const sizes = imageAttachments.map((image) => image.file.size);
  const sizeIssue = boardImageIssue(sizes);
  const canSend = hasContent && !send.isPending && !reads && !sizeIssue;
  const attach = async (files: File[]) => {
    const allowed = files.filter((file) => SUPPORTED_IMAGE_TYPES.has(file.type));
    if (allowed.length < files.length) toast.error("Attach PNG, JPEG, GIF, or WebP images.");
    if (!allowed.length) return;
    const issue = boardImageIssue([...sizes, ...allowed.map((file) => file.size)]);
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
  const submit = () => {
    if (canSend)
      send.mutate({
        boardId: board.id,
        thread,
        postId: beginSubmission(draft),
        body: draft,
        images: imageAttachments.map((image) => ({
          name: image.file.name,
          mimeType: boardImageUpload.shape.mimeType.parse(image.type),
          data: image.preview.slice(image.preview.indexOf(",") + 1),
        })),
      });
  };
  return (
    <form
      aria-label={thread ? "Reply to thread" : "Channel message"}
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
            pastedTexts={0}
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
          <InputGroupTextarea
            {...mention.textareaProps}
            aria-label={label}
            placeholder={label}
            rows={2}
            maxLength={MAX_LENGTH}
            value={draft}
            onPaste={(event) => {
              const files = extractImagesFromClipboard(event);
              if (files.length) {
                event.preventDefault();
                void attach(files);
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
              aria-label={thread ? "Send reply" : "Send message"}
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
