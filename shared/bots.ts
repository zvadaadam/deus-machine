// Bots (Experimental): a bot, its mark, how it is named, where an ask stands, and the one
// sentence that says who answered. The backend and the web app both read these.

import { HARNESSES, knownHarness } from "./harnesses";
import { modelLabel, type HarnessModels } from "./models";

/** A bot the person keeps. */
export interface Bot {
  slug: string;
  name: string;
  role: string;
  /** `glyph:tint`, from the vocabulary below. */
  mark: string;
  harness: string;
  /** The model it runs on: its own, else its agent's default. */
  model?: string;
}

/**
 * Whether a bot's chat runs on the bot's agent and model, whoever sends: while the chat is on
 * that agent and through no gateway. The backend's sends and the composer's label both ask this.
 */
export const runsAsBot = (
  bot: Pick<Bot, "harness" | "model"> | undefined,
  chat: { agent_harness: string; gateway_revision?: string | null } | null | undefined
) => !!bot?.model && bot.harness === chat?.agent_harness && !chat.gateway_revision;

const BOT_GLYPHS = ["bot", "book", "eye", "flask", "idea", "search", "shield", "spark"] as const;
const BOT_TINTS = ["accent", "green", "amber", "red", "gray"] as const;
export type BotGlyph = (typeof BOT_GLYPHS)[number];
export type BotTint = (typeof BOT_TINTS)[number];
export const DEFAULT_MARK = "bot:gray";

/** A mark's glyph and tint, the default's for anything outside the vocabulary. */
export function readMark(mark: string | undefined): { glyph: BotGlyph; tint: BotTint } {
  const [glyph, tint] = (mark ?? "").split(":");
  return BOT_GLYPHS.includes(glyph as BotGlyph) && BOT_TINTS.includes(tint as BotTint)
    ? { glyph: glyph as BotGlyph, tint: tint as BotTint }
    : { glyph: "bot", tint: "gray" };
}

/** A bot as a person or an agent names it: its name, else its slug, any case, with or without "@". */
export function findBot<T extends Pick<Bot, "slug" | "name">>(bots: readonly T[], named: string) {
  const key = named.trim().replace(/^@/, "").toLowerCase();
  return (
    bots.find((bot) => bot.name.toLowerCase() === key) ??
    bots.find((bot) => bot.slug.toLowerCase() === key)
  );
}

/** A bot's agent and model as the picker names them: "Claude Code · Sonnet 5.5", or the agent alone. */
export function botAgentLabel(
  bot: Pick<Bot, "harness" | "model">,
  lists: readonly HarnessModels[]
) {
  const harness = knownHarness(bot.harness);
  const model = bot.model && modelLabel(lists, bot.harness, bot.model);
  return [harness && HARNESSES[harness].label, model].filter(Boolean).join(" · ");
}

/** Where one ask stands, derived from its seat's turn and queue. */
export type BotAskState =
  | "working"
  | "waiting"
  | "answered"
  | "failed"
  | "stopped"
  | "limited"
  | "interrupted";

export const isSettled = (state: BotAskState) => state !== "working" && state !== "waiting";

const ONE: Record<BotAskState, string> = {
  answered: "answered",
  failed: "failed",
  stopped: "was stopped",
  limited: "is at its usage limit",
  interrupted: "did not answer",
  working: "is still working",
  waiting: "is still working",
};
const MANY: Record<BotAskState, string> = {
  ...ONE,
  stopped: "were stopped",
  limited: "are at their usage limit",
  working: "are still working",
  waiting: "are still working",
};

/** "Reviewer, Tester and Docs answered." or "Reviewer answered. Tester was stopped." */
export function whoAnswered(asks: readonly { name: string; state: BotAskState }[]) {
  const groups = new Map<string, string[]>();
  for (const { name, state } of asks) {
    const verb = state === "waiting" ? "working" : state;
    groups.set(verb, [...(groups.get(verb) ?? []), name]);
  }
  return [...groups]
    .map(([state, names]) => {
      const list =
        names.length < 2 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
      return `${list} ${(names.length < 2 ? ONE : MANY)[state as BotAskState]}.`;
    })
    .join(" ");
}
