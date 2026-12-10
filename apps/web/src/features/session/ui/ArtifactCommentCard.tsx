/**
 * ArtifactCommentCard — slim chip shown above the chat textarea when the user
 * attaches visual feedback from an artifact's Comment Mode. Keeps the draft
 * clean while serializing structured <artifact-comment> metadata on send.
 */

import { MessageSquare } from "lucide-react";
import { MentionChip } from "@/components/ui/mention-chip";
import type { ArtifactCommentReference } from "../lib/parseArtifactCommentTags";

export interface ArtifactCommentAttachment extends ArtifactCommentReference {
  id: string;
}

interface ArtifactCommentCardProps {
  comment: ArtifactCommentAttachment;
  onRemove: () => void;
}

export function ArtifactCommentCard({ comment, onRemove }: ArtifactCommentCardProps) {
  const targetBadge =
    comment.kind === "stroke"
      ? "sketch"
      : comment.selectors.length > 1
        ? `${comment.selectors.length} elements`
        : comment.selectors[0] || "element";
  const preview = comment.text.trim() || targetBadge;

  return (
    <MentionChip
      icon={MessageSquare}
      onRemove={onRemove}
      removeAriaLabel={`Remove artifact feedback #${comment.number}`}
    >
      <span className="text-2xs font-mono font-semibold text-orange-500">#{comment.number}</span>
      <span className="text-foreground/60 max-w-[100px] truncate text-xs">{comment.title}</span>
      <span className="text-foreground/85 max-w-[140px] truncate text-xs">{preview}</span>
    </MentionChip>
  );
}
