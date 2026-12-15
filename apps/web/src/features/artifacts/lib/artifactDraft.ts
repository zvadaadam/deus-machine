import { createContext, useContext, useMemo } from "react";
import { toast } from "sonner";
import { processImageFiles } from "@/features/session/lib/imageAttachments";
import {
  attachImageFiles,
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
  add: (feedback: string | ArtifactCommentReference, screenshot?: File) => Promise<boolean>;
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
    async function add(feedback: string | ArtifactCommentReference, screenshot?: File) {
      if (!target) return false;
      if (board) {
        const text = typeof feedback === "string" ? feedback : boardComment(feedback);
        const [image] = screenshot ? await processImageFiles([screenshot]) : [];
        const issue = sessionComposerActions.addBoardFeedback(target, text, image);
        if (issue) {
          toast.error("Couldn’t attach feedback", { description: issue });
          return false;
        }
      } else if (typeof feedback === "string") {
        sessionComposerActions.appendDraft(target, feedback);
      } else {
        if (screenshot) await attachImageFiles(target, [screenshot]);
        sessionComposerActions.addArtifactComment(target, feedback);
      }
      if (surface) closeViewer?.();
      if (surface?.kind === "chat") surface.reveal();
      return true;
    }
    return { label, composer: target, add, readOnly: !!board && !target };
  }, [board, closeViewer, id, surface]);
}
