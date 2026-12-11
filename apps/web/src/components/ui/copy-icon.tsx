import { Check, Copy, type LucideIcon } from "lucide-react";
import { cn } from "@/shared/lib/utils";
import { IconSwap } from "./icon-swap";

export function CopyIcon({
  copied,
  icon: Icon = Copy,
  className,
}: {
  copied: boolean;
  icon?: LucideIcon;
  className: string;
}) {
  return (
    <span data-slot="copy-icon" className={cn("inline-grid shrink-0", className)}>
      <IconSwap
        a={<Icon className="size-full" />}
        b={<Check className="size-full" />}
        showB={copied}
        className="size-full"
      />
      <span role="status" className="sr-only">
        {copied && "Copied"}
      </span>
    </span>
  );
}
