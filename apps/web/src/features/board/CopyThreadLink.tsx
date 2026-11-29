import { Link2 } from "lucide-react";
import { toast } from "sonner";
import { CopyIcon } from "@/components/ui/copy-icon";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { cn } from "@/shared/lib/utils";
import { linkToBoard } from "./address";

export function CopyThreadLinkButton({
  boardId,
  thread,
  variant = "icon",
  className,
}: {
  boardId: string;
  thread: number;
  variant?: "icon" | "header";
  className?: string;
}) {
  const { copy, copied } = useCopyToClipboard({
    resetDelay: 1600,
    onError: () => toast.error("Couldn't copy the link"),
  });
  return (
    <button
      type="button"
      data-copied={copied || undefined}
      aria-label={copied ? "Copied" : "Copy thread link"}
      title={copied ? "Copied" : `Copy link to thread #${thread}`}
      onClick={() => void copy(linkToBoard({ boardId, thread }))}
      className={cn(
        "control-interaction text-text-muted hover:bg-control-hover hover:text-foreground inline-flex items-center justify-center rounded-md",
        copied && "text-success hover:text-success",
        variant === "header"
          ? "h-7 gap-1.5 px-2 text-xs font-medium pointer-coarse:min-h-11"
          : "size-7 pointer-coarse:size-11",
        className
      )}
    >
      <CopyIcon copied={copied} icon={Link2} className="size-3.5" />
      {variant === "header" && <span>{copied ? "Copied" : "Copy link"}</span>}
    </button>
  );
}
