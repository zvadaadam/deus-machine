import { TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { sessionComposerActions } from "@/features/session/store/sessionComposerStore";
import { workspaceLayoutActions } from "@/features/workspace/store";
import { cn } from "@/shared/lib/utils";

interface ArtifactPage {
  title: string;
  directory?: string;
  version: number;
}

/** What Fix adds to the chat's draft: where the page is and each error it reported. */
function artifactErrorsMessage({
  title,
  directory,
  version,
  errors,
}: ArtifactPage & { errors: string[] }): string {
  const where = directory ? `\`.context/artifacts/${directory}\`, v${version}` : `v${version}`;
  const count = errors.length === 1 ? "this error" : `these ${errors.length} errors`;
  return [
    `The artifact "${title}" (${where}) shows ${count} in Deus:`,
    ...errors.map((error) => `- ${error}`),
    "Fix the page and publish it again.",
  ].join("\n");
}

/**
 * The errors a page reported while shown, and Fix: it adds them to the draft of the
 * open chat in the artifact's workspace, the chat comments go to.
 */
export function ArtifactErrorsButton({
  errors,
  workspaceId,
  className,
  ...page
}: ArtifactPage & { errors: string[]; workspaceId?: string; className?: string }) {
  if (errors.length === 0) return null;
  const count = errors.length === 1 ? "1 error" : `${errors.length} errors`;

  const fix = () => {
    const sessionId = workspaceId
      ? workspaceLayoutActions.getLayout(workspaceId).activeChatTabSessionId
      : null;
    if (!sessionId) {
      toast.info("Open a chat in this workspace to send it the errors");
      return;
    }
    sessionComposerActions.appendDraft(sessionId, artifactErrorsMessage({ ...page, errors }));
    toast.success("Added the errors to the chat's draft");
  };

  return (
    <Button
      variant="ghost"
      size="xs"
      className={cn(
        "text-destructive hover:text-destructive h-6 gap-1 px-1.5 text-[11px]",
        className
      )}
      aria-label={`Fix ${count}`}
      title={errors.join("\n")}
      onClick={fix}
    >
      <TriangleAlert className="h-3 w-3" aria-hidden="true" />
      {count}
      <span aria-hidden="true">·</span>
      Fix
    </Button>
  );
}
