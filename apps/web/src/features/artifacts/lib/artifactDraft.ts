import { createContext, useContext, useMemo } from "react";
import { BOARD_BODY_LIMIT } from "@shared/boards";
import {
  composerTarget,
  sessionComposerActions,
  type ComposerTarget,
} from "@/features/session/store/sessionComposerStore";
import type { ArtifactCommentReference } from "@/features/session/lib/parseArtifactCommentTags";
import { useWorkspaceLayoutStore } from "@/features/workspace/store";

// The same embed can be visible in the channel and a thread at once.
// React context follows the card through the viewer portal, unlike the page URL.
type DraftSurface =
  | { kind: "reply" | "channel"; composerId: string | null }
  | { kind: "chat"; reveal: () => void };

export const ArtifactDraftContext = createContext<DraftSurface | null>(null);

function boardComment(comment: ArtifactCommentReference) {
  const subject = comment.elementText?.trim().replace(/\s+/g, " ").slice(0, 140);
  const mark = comment.kind === "stroke" ? "sketch" : comment.selectors.join(", ");
  return [
    `${comment.title} (v${comment.version}), comment #${comment.number}`,
    `\`.context/artifacts/${comment.directory}/index.html\``,
    subject && `“${subject}”`,
    mark && `\`${mark}\``,
    comment.text,
  ]
    .filter(Boolean)
    .join("\n");
}

export interface ArtifactDraft {
  label: DraftSurface["kind"];
  composer: ComposerTarget | null;
  add: (feedback: string | ArtifactCommentReference) => void;
  readOnly: boolean;
}

export function useArtifactDraft(workspaceId?: string, closeViewer?: () => void): ArtifactDraft {
  const surface = useContext(ArtifactDraftContext);
  const board = surface && surface.kind !== "chat" ? surface : null;
  const sessionId = useWorkspaceLayoutStore((s) =>
    workspaceId && !board ? s.layouts[workspaceId]?.activeChatTabSessionId : null
  );
  const id = board ? board.composerId : sessionId;
  return useMemo(() => {
    const target = id ? composerTarget(id) : null;
    const label = surface?.kind ?? "chat";
    function add(feedback: string | ArtifactCommentReference) {
      if (!target) return;
      if (!board && typeof feedback !== "string") {
        sessionComposerActions.addArtifactComment(target, feedback);
      } else {
        const text = typeof feedback === "string" ? feedback : boardComment(feedback);
        const draft = board ? (target.store.getState().pendingContent[target.id]?.draft ?? "") : "";
        if (board && draft.length + (draft.trim() ? 2 : 0) + text.length > BOARD_BODY_LIMIT) {
          sessionComposerActions.addPastedText(target, text);
        } else {
          sessionComposerActions.appendDraft(target, text);
        }
      }
      if (surface) closeViewer?.();
      if (surface?.kind === "chat") surface.reveal();
    }
    return { label, composer: target, add, readOnly: !!board && !target };
  }, [board, closeViewer, id, surface]);
}
