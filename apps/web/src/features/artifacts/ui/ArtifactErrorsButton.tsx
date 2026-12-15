import { TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useArtifactDraft } from "../lib/artifactDraft";
import { cn } from "@/shared/lib/utils";

interface ArtifactPage {
  title: string;
  directory?: string;
  version: number;
}

/** What Fix adds to the draft: where the page is and each error it reported. */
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

interface ErrorButtonProps extends ArtifactPage {
  errors: string[];
  workspaceId?: string;
  className?: string;
  closeViewer?: () => void;
}

export function ArtifactErrorsButton(props: ErrorButtonProps) {
  return props.errors.length ? <FixButton {...props} /> : null;
}

function FixButton({ errors, workspaceId, className, closeViewer, ...page }: ErrorButtonProps) {
  const draft = useArtifactDraft(workspaceId, closeViewer);
  const count = errors.length === 1 ? "1 error" : `${errors.length} errors`;

  const fix = async () => {
    if (!draft.composer) {
      toast.info(
        draft.readOnly
          ? "This board is read-only"
          : "Open a chat in this workspace to send it the errors"
      );
      return;
    }
    if (await draft.add(artifactErrorsMessage({ ...page, errors }))) {
      toast.success(`Added the errors to your ${draft.label} draft`);
    }
  };

  return (
    <Button
      variant="ghost"
      size="xs"
      className={cn(
        "text-destructive hover:text-destructive gap-1 px-1.5 text-xs pointer-coarse:h-11",
        className
      )}
      aria-label={`Fix ${count}`}
      title={errors.join("\n")}
      onClick={fix}
    >
      <TriangleAlert className="h-3 w-3" aria-hidden="true" />
      <span className="hidden sm:inline">{count} ·</span>
      Fix
    </Button>
  );
}
