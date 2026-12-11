// A bot's chat before its first message: who the bot is, and how to talk to it.
import type { Bot } from "@shared/bots";
import { BotTile } from "./BotTile";

export function BotIntro({ bot }: { bot: Pick<Bot, "name" | "role" | "mark"> }) {
  return (
    <div className="animate-fade-in-up flex h-full flex-col items-center justify-center gap-3 text-center">
      <BotTile mark={bot.mark} className="size-9" />
      <div>
        <p className="text-text-primary text-sm font-medium">{bot.name}</p>
        {bot.role && <p className="text-text-tertiary mt-0.5 text-xs">{bot.role}</p>}
      </div>
      <p className="text-muted-foreground/60 max-w-xs text-sm text-balance">
        Talk to {bot.name} here. Tell it how to work from now on and it changes its brief.
      </p>
    </div>
  );
}
