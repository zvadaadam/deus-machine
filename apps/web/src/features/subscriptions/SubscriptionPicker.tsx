// The composer's account chip: which subscription this chat runs on and how much of it is
// left. With one it is only the line; with several it names the one in use and changes it.
import { Check, ChevronDown, Settings2 } from "lucide-react";
import { chipLimits, limitsFor, planName } from "@shared/subscriptions";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useNow } from "@/shared/hooks/useNow";
import { cn } from "@/shared/lib/utils";
import { uiActions } from "@/shared/stores/uiStore";
import type { ChatSubscription } from "./chatSubscription";
import { UsageColumns, UsageLine, usageWords } from "./UsageLine";

interface SubscriptionPickerProps {
  chat: ChatSubscription;
  /** The chat's model, as shown: a window of its own counts only for it. */
  model?: string;
  onPick: (id: string) => void;
  /** Starts another chat on a subscription this one cannot move to. */
  onOpenNewChat?: (id: string) => void;
  side?: "top" | "bottom";
}

export function SubscriptionPicker({
  chat,
  model,
  onPick,
  onOpenNewChat,
  side = "top",
}: SubscriptionPickerProps) {
  const now = useNow(60_000);
  const { options, current, fixed } = chat;
  const several = options.length > 1;
  const { lines, named } = current ? chipLimits(current, model, now) : { lines: [] };
  // One login with nothing to report says nothing.
  if (!several && !lines.length) return null;
  const limits = current ? limitsFor(current, model, now) : [];
  const words = [current?.name ?? "No subscription", ...limits.map((l) => usageWords(l, now))];
  const summary = words.join(" · ");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          title={summary}
          aria-label={`Subscription: ${summary}`}
          className="text-text-secondary data-[state=open]:bg-accent min-w-0 gap-1.5 px-2 text-sm focus-visible:ring-1 has-[>svg]:px-2"
        >
          {several && <span className="max-w-[11ch] truncate">{current?.name ?? "Choose"}</span>}
          {named ? (
            <span className="text-warning text-xs tabular-nums">
              {named.label} {Math.round(named.usedPercent)}%
            </span>
          ) : (
            lines.length > 0 && (
              <span className="grid shrink-0 gap-0.5">
                {lines.map((limit) => (
                  <UsageLine key={limit.id} used={limit.usedPercent} className="w-6" />
                ))}
              </span>
            )
          )}
          {several && <ChevronDown className="text-text-muted size-3" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side={side} align="start" collisionPadding={8} className="w-76">
        {options.map((option) => {
          const selected = option.id === current?.id;
          const elsewhere = fixed && !selected;
          return (
            <DropdownMenuItem
              key={option.id}
              role="menuitemradio"
              aria-checked={selected}
              disabled={option.state !== "ready" || (elsewhere && !onOpenNewChat)}
              onSelect={() => {
                if (elsewhere) onOpenNewChat?.(option.id);
                else if (!selected) onPick(option.id);
              }}
              className={cn("block px-2.5 py-2", selected && several && "bg-control-hover")}
            >
              <span className="flex items-center gap-1.5">
                <span className="truncate font-medium">{option.name}</span>
                {option.plan && (
                  <span className="bg-bg-muted text-text-secondary shrink-0 rounded-md px-1.5 text-[11px]">
                    {planName(option)}
                  </span>
                )}
                <span className="text-text-muted ml-auto shrink-0 text-xs">
                  {option.state !== "ready"
                    ? "Signed out"
                    : elsewhere && onOpenNewChat && "Open in new chat"}
                </span>
                {selected && several && <Check className="size-3.5" />}
              </span>
              {option.state === "ready" && (
                <UsageColumns subscription={option} now={now} className="mt-2" />
              )}
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => uiActions.showAISettings("local")}>
          <Settings2 className="size-3.5" />
          Manage subscriptions
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
