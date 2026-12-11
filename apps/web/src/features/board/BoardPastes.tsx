import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import { isPastedTextKind } from "@shared/pasted-text";
import { PastedTextChip } from "@/features/session/ui/PastedTextCard";
import { PastedTextModal } from "@/features/session/ui/PastedTextModal";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import type { BoardPaste } from "./postFiles";

export function BoardPastes({
  boardId,
  pastes,
}: {
  boardId: string;
  pastes: readonly BoardPaste[];
}) {
  const [active, setActive] = useState<BoardPaste | null>(null);
  const [last, setLast] = useState<BoardPaste | null>(null);
  if (active && active.id !== last?.id) setLast(active);
  if (!pastes.length) return null;

  const shown = active ?? last;

  return (
    <>
      <div data-no-thread-open="true" className="mt-2 flex flex-wrap gap-1.5">
        {pastes.map((paste) => {
          const kind = isPastedTextKind(paste.textKind) ? paste.textKind : "TXT";
          return (
            <PastedTextChip
              key={paste.id}
              kind={kind}
              title={paste.name}
              lines={paste.lineCount}
              bytes={paste.sizeBytes}
              variant="sent"
              onClick={() => setActive(paste)}
            />
          );
        })}
      </div>

      {shown && (
        <BoardPasteReaderModal
          boardId={boardId}
          paste={shown}
          open={Boolean(active)}
          onClose={() => setActive(null)}
        />
      )}
    </>
  );
}

function BoardPasteReaderModal({
  boardId,
  paste,
  open,
  onClose,
}: {
  boardId: string;
  paste: BoardPaste;
  open: boolean;
  onClose: () => void;
}) {
  const runtime = useRuntimeClient();
  const { data, isLoading, error } = useQuery({
    queryKey: [api.boardAttachmentText.name, boardId, paste.id],
    queryFn: () => runtime.call(api.boardAttachmentText, { boardId, attachmentId: paste.id }),
    enabled: open,
    staleTime: Infinity,
  });

  const kind = isPastedTextKind(paste.textKind) ? paste.textKind : "TXT";

  return (
    <PastedTextModal
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      title={data?.title || paste.name}
      kind={kind}
      lines={paste.lineCount}
      bytes={data?.sizeBytes ?? paste.sizeBytes}
      content={data?.content ?? null}
      isLoading={isLoading}
      loadError={error ? getErrorMessage(error) : null}
    />
  );
}
