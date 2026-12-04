// The person's bots beside "+": choosing one opens its chat in this workspace as a tab, the chat
// its asks use, made on first use. Nothing shows while Bots is off or the person keeps no bot.
import { useState } from "react";
import { Bot } from "lucide-react";
import { toast } from "sonner";
import { getErrorMessage } from "@shared/lib/errors";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { openBotChat, useBots } from "@/features/bots/api";
import { BotTile } from "@/features/bots/BotTile";
import { tabBarButton } from "./types";

export function BotsMenu({ workspaceId }: { workspaceId: string }) {
  const bots = useBots();
  const [open, setOpen] = useState(false);
  if (!bots.length) return null;
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label="Talk to a bot" className={tabBarButton}>
              <Bot className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        {!open && (
          <TooltipContent side="bottom" sideOffset={8}>
            <p className="text-xs">Talk to a bot</p>
          </TooltipContent>
        )}
      </Tooltip>
      <DropdownMenuContent align="start" className="w-72">
        {bots.map((bot) => (
          <DropdownMenuItem
            key={bot.slug}
            onSelect={() =>
              void openBotChat(workspaceId, bot.slug).catch((error: unknown) =>
                toast.error(getErrorMessage(error))
              )
            }
          >
            <BotTile mark={bot.mark} />
            {/* As the @ list's rows: a long name and its role both end in an ellipsis. */}
            <span className="truncate font-medium">{bot.name}</span>
            <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
              {bot.role}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
