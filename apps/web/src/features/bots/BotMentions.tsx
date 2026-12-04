// A sent message's text with the person's `@Name` tags of their bots drawn as chips; the text
// itself is unchanged. Mount it only for text that contains "@".
import { useMemo } from "react";
import { chipClass } from "@/shared/lib/chip";
import { cn } from "@/shared/lib/utils";
import { useBots } from "./api";
import { BotTile } from "./BotTile";
import { mentionPattern, mentionSegments } from "./mentions";

export function BotMentions({ text }: { text: string }) {
  const bots = useBots();
  const pattern = useMemo(() => mentionPattern(bots), [bots]);
  return mentionSegments(text, bots, pattern).map((segment, i) =>
    typeof segment === "string" ? (
      segment
    ) : (
      <span key={i} className={cn(chipClass, "inline-flex items-center gap-1 align-baseline")}>
        <BotTile mark={segment.mark} className="size-4" />
        {segment.name}
      </span>
    )
  );
}
