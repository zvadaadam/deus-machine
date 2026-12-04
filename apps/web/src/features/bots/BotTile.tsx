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
import { readMark, type BotGlyph, type BotTint } from "@shared/bots";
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
      {/* Its own colour, never a host's: a menu row tints any glyph that names none. */}
      <Glyph className="size-3/5 text-current" />
    </span>
  );
}
