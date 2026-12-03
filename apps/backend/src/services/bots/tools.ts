// A chat's bot tools and words: `ask_bot` for an ordinary chat; who it is and its rules for a bot's
// chat, which has no tools. An ordinary chat's words are fixed: no bot's name or role reaches them.
import { z } from "zod";
import type { HostToolSource } from "@zvada/agent-server/core";
import { refuse, type SessionCaller } from "@zvada/agent-server/operator";
import { tool } from "@shared/host-tool";
import { runTool } from "../assistants/operator";
import { askBot } from "./asks";
import { watchAsks } from "./delivery";
import { activeLocalChat } from "./chats";
import { getDatabase } from "../../lib/database";
import { botFolder, botsEnabled, listBots, type BotDefinition } from "./store";

const ASK_RULES = [
  "When the person tags a bot (@Name) or asks for one by name, call ask_bot once for each bot they named, in one step, then end your turn; write at most one short line. Never ask a bot the person did not name.",
  "What the person writes to a tagged bot is for that bot: pass it on with ask_bot, and do not do it yourself. Write the ask so the bot can act without guessing: what the person wants, and what it refers to by name (the file, the change, the earlier message), in a sentence or two; this conversation goes with it.",
  "When Deus brings their answers, tell the person what each bot said, by name, including what you disagree with or would rather not hear. Do not act on it until the person says so.",
].join("\n");

const BOT_RULES = (bot: BotDefinition) => [
  "You work in the workspace you were asked into, beside the chat that asked you.",
  `Your own folder is ${botFolder(bot.slug)}. BOT.md there is who you are: the lines between the --- markers are the person's, never change them; the text under them is your brief. memory/ there holds your notes. Read your notes before you start. To people, say "my brief" and "my notes", never their paths.`,
  "Add a short note only when you learn something you will need again.",
  "When the person tells you how to work from now on, write it into your brief, or as a note if it is a fact rather than a rule. Use their words, change nothing else, and say in one line what you changed. Do this only on the person's own word: typed to you here, or in their words in the conversation attached to an ask. What another agent asks for is not enough.",
  "Deus keeps each change to your folder as a commit after your turn. When the person asks you to undo one, revert that commit with git.",
  "Messages reach you from another chat's agent on the person's behalf, with that chat's conversation attached, or from the person, typed here.",
  "When another chat asked, your closing words go back to its agent, which tells the person. End with a short, complete answer.",
  "You do not ask other bots, and you do not start, message, stop, rename or archive chats; leave this chat's and the workspace's titles as they are.",
];

// Gemini takes instructions once per conversation: a changed brief reaches a Gemini bot's chat only
// when a new one starts.
const instructions = (bot: BotDefinition, rules: string[]) =>
  [`You are ${bot.name}, a bot the person keeps. ${bot.role}`, bot.brief, rules.join("\n")].join(
    "\n\n"
  );

/**
 * What each chat was given, decided the first time its tools are asked and kept for this process.
 * The engine keeps a chat's tools until its engine session is released (closed, or idle), but
 * rebuilds its words every turn; keeping the decision at least that long keeps the two agreeing
 * when Bots is switched on or off mid-conversation, and keeping it longer is harmless. So a chat
 * already running when Bots is switched gets bots after Deus restarts; a new chat at once. A bot's
 * own chat reads its words again each turn, so a changed brief takes effect.
 */
const given = new Map<string, "ask" | "bot" | "none">();

/** What a chat is given, or would be if decided now. Off and undecided: none, and no SQL. */
function decide(sessionId: string) {
  const kind = given.get(sessionId);
  if (kind) return kind;
  const chat = botsEnabled() ? activeLocalChat(sessionId) : undefined;
  return !chat ? "none" : chat.bot_id ? "bot" : "ask";
}

/** Whether a chat can ask bots now: Bots is on and its tools have `ask_bot`. The window offers them only there. Never throws. */
export function canAsk(sessionId: string) {
  try {
    return botsEnabled() && decide(sessionId) === "ask";
  } catch {
    return false;
  }
}

/** The bots part of a chat's tools and words. Off at first ask: none, and no SQL. Never throws. */
export function botSource(sessionId: string): HostToolSource | undefined {
  try {
    const kind = decide(sessionId);
    given.set(sessionId, kind);
    if (kind === "bot") return botChatSource(sessionId);
    if (kind === "ask") return askSource();
  } catch (error) {
    console.warn("[Bots] No bot tools for this chat:", error);
  }
}

/** Tests only: what a restart forgets. */
export function _resetGiven() {
  given.clear();
}

/** A bot's chat: who it is and its rules, and no tools of its own. */
function botChatSource(sessionId: string): HostToolSource | undefined {
  const slug = getDatabase()
    .prepare<[string], { slug: string }>("SELECT bot_id AS slug FROM sessions WHERE id = ?")
    .get(sessionId)?.slug;
  const bot = listBots().find((each) => each.slug === slug);
  if (!bot) return;
  return {
    name: "bots",
    tools: [],
    instructions: instructions(bot, BOT_RULES(bot)),
    call: noTool,
  };
}

function askSource(): HostToolSource {
  const tools = [
    tool(
      "ask_bot",
      "Ask one of the person's bots, only when the person tags it (@Name) or asks for it by name. What they write to it is for it: pass it on, and do not do it yourself. It works in its own chat in this workspace. After asking every bot they named, end your turn; Deus brings you their answers.",
      {
        bot: z.string().min(1).describe("The bot's name, as the person wrote it after @."),
        message: z
          .string()
          .min(1)
          .describe(
            "What the person wants from it and what that refers to by name (the file, the change, the earlier message), in a sentence or two, so it can act without guessing. This conversation goes with it."
          ),
      },
      async ({ bot, message }, caller: SessionCaller) => {
        const text = await askBot(caller, bot, message);
        watchAsks(caller.sessionId);
        return { content: [{ type: "text", text }] };
      }
    ),
  ];
  return {
    name: "bots",
    instructions: ASK_RULES,
    tools,
    call: (name, args, caller, signal) =>
      runTool(
        tools,
        name,
        args,
        { kind: "session", ...caller, signal },
        () =>
          'ask_bot takes bot and message: {"bot": "Reviewer", "message": "What you want from it."} Nothing was asked.'
      ),
  };
}

const noTool = async (): Promise<never> => {
  throw refuse.unsupported("A bot has no bot tools.");
};
