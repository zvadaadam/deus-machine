// A bot's picture: a rounded square from its `glyph:tint` mark, in the theme's own colours.
// People are circles and bots are squares (see BoardAvatar).
import {
  Bot,
  BookOpen,
  Eye,
  FlaskConical,
  Lightbulb,
  Search,
  Shield,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import { DEFAULT_MARK, readMark, type BotGlyph, type BotTint } from "@shared/bots";
import { useBots } from "./api";
import { cn } from "@/shared/lib/utils";

const glyphs: Record<BotGlyph, LucideIcon> = {
  bot: Bot,
  book: BookOpen,
  eye: Eye,
  flask: FlaskConical,
  idea: Lightbulb,
  search: Search,
  shield: Shield,
  spark: Sparkles,
};
const tints: Record<BotTint, string> = {
  accent: "bg-primary/12 text-primary",
  green: "bg-success/12 text-success",
  amber: "bg-accent-gold/12 text-accent-gold",
  red: "bg-destructive/12 text-destructive",
  gray: "bg-muted text-muted-foreground",
};

/** A bot's rounded square, from its `glyph:tint` mark. */
export function BotTile({ mark, className }: { mark: string; className?: string }) {
  const { glyph, tint } = readMark(mark);
  const Glyph = glyphs[glyph];
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex size-5 shrink-0 items-center justify-center rounded-[25%]",
        tints[tint],
        className
      )}
    >
      <Glyph className="size-3/5" />
    </span>
  );
}

/** A bot's tile by its slug, for the header of its home. */
export function BotMark({ slug }: { slug: string }) {
  const bot = useBots().find((each) => each.slug === slug);
  return <BotTile mark={bot?.mark ?? DEFAULT_MARK} className="mr-1 size-4" />;
}

/** A bot's home before anything is said: the bot, and what the place is for. */
export function BotHomeIntro({ slug }: { slug: string }) {
  const bot = useBots().find((each) => each.slug === slug);
  return (
    <div className="animate-fade-in-up flex h-full flex-col items-center justify-center gap-2 text-center">
      <BotTile mark={bot?.mark ?? DEFAULT_MARK} className="size-10" />
      <p className="text-foreground text-base font-medium">{bot?.name ?? slug}</p>
      {bot?.role && <p className="text-muted-foreground text-sm">{bot.role}</p>}
      <p className="text-muted-foreground/70 max-w-80 text-sm">
        Talk to it here, or send it into a workspace. It keeps one notebook for both.
      </p>
    </div>
  );
}
