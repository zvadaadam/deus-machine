// The person's `@Name` tags of their bots in a message: whole tags only, any case, at the
// start or after a space, ended by a space, punctuation or the end. Matching only; no rendering.
import { findBot, type Bot } from "@shared/bots";

const escape = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A pattern for these bots' tags; build it once per list of bots. */
export const mentionPattern = (bots: readonly Pick<Bot, "name">[]) =>
  bots.length
    ? new RegExp(
        // Longest first, so "@Reviewer Pro" is Reviewer Pro, never Reviewer and " Pro".
        `(^|\\s)@(${bots
          .map((bot) => escape(bot.name))
          .sort((a, b) => b.length - a.length)
          .join("|")})(?=$|[\\s.,;:!?)])`,
        "gi"
      )
    : undefined;

/** The text cut into plain runs and bots; a text with no tag is itself, and a tag no bot answers to stays text. */
export function mentionSegments<T extends Pick<Bot, "slug" | "name" | "mark">>(
  text: string,
  bots: readonly T[],
  pattern = mentionPattern(bots)
): (string | T)[] {
  if (!pattern) return [text];
  const out: (string | T)[] = [];
  let at = 0;
  for (const found of text.matchAll(pattern)) {
    const bot = findBot(bots, found[2]!);
    if (!bot) continue;
    const start = found.index + found[1]!.length;
    out.push(text.slice(at, start), bot);
    at = start + 1 + found[2]!.length;
  }
  out.push(text.slice(at));
  return out.filter((segment) => segment !== "");
}
