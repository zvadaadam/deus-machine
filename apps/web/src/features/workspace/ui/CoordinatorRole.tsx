import { Network as CoordinatorIcon } from "lucide-react";

export function CoordinatorMark() {
  return (
    <span className="text-text-muted inline-flex shrink-0 items-center gap-1 text-xs">
      <CoordinatorIcon size={12} aria-hidden />
      Coordinator
    </span>
  );
}
