// A chat's bot tools and words: `ask_bot` for an ordinary chat; who it is for a bot's chat, and
// `work_in` at its home. An ordinary chat's words are fixed: no bot's name or role reaches them.
import { z } from "zod";
import type { HostToolSource } from "@zvada/agent-server/core";
import { quoted, refuse, type SessionCaller } from "@zvada/agent-server/operator";
import { tool } from "@shared/host-tool";
import { runTool, theOperator } from "../assistants/operator";
import { ask, askBot } from "./asks";
import { watchAsks } from "./delivery";
import { activeLocalChat, workspaceOpen } from "./seats";
import { getDatabase } from "../../lib/database";
import { getWorkspaceRaw } from "../../db";
import { getWorkspaceDisplayName } from "@shared/lib/workspace-name";
import { botFolder, botsEnabled, listBots, memoryFolder, type BotDefinition } from "./store";

const ASK_RULES = [
  "When the person tags a bot (@Name) or asks for one by name, call ask_bot once for each bot they named, in one step, then end your turn; write at most one short line. Never ask a bot the person did not name.",
  "What the person writes to a tagged bot is for that bot: pass it on with ask_bot, and do not do it yourself. Write the ask so the bot can act without guessing: what the person wants, and what it refers to by name (the file, the change, the earlier message), in a sentence or two; this conversation goes with it.",
  "When Deus brings their answers, tell the person what each bot said, by name, including what you disagree with or would rather not hear. Do not act on it until the person says so.",
].join("\n");

const SEAT_RULES = (bot: BotDefinition) => [
  "You work in the workspace you were asked into, beside the chat that asked you.",
  `Your notes are in ${memoryFolder(bot.slug)}. Read them before you start. Add a short note there only when you learn something you will need again; leave BOT.md alone. To people, call them "my notes", never their path.`,
  "Messages reach you from another chat's agent on the person's behalf, with that chat's conversation attached.",
  "Your closing words go back to that chat's agent, which tells the person. End with a short, complete answer.",
  "You do not ask other bots, and you do not start, message, stop, rename or archive chats; leave this chat's and the workspace's titles as they are.",
];

// Gemini takes instructions once per conversation, so a brief changed at home reaches its chats
// only when they start; nothing gives it the new brief.
const HOME_RULES = (bot: BotDefinition) => [
  `This chat is your home: the folder ${botFolder(bot.slug)} is yours, and the person talks to you here. It is not a project worktree; ignore anything above that says otherwise.`,
  "BOT.md is who you are. The lines between the --- markers are the person's: never change them. The text under them is your brief.",
  "When the person tells you how to work from now on, write it into your brief, or as a note under memory/ if it is a fact rather than a rule. Use their words, change nothing else, and say in one line what you changed.",
  'memory/ is your notebook. Your chats in workspaces read it and add to it. Read your notes before you answer. To people, call them "my notes", never their path.',
  "Deus keeps each change to this folder as a commit after your turn. When the person asks you to undo one, revert that commit with git.",
  "To work on a project, call work_in with the workspace and what to do; Deus brings the answer here, and you tell the person what you found. Leave this chat's title as it is.",
];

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
 * own chat reads its words again each turn, so a brief changed at home takes effect.
 */
const given = new Map<string, "ask" | "bot" | "none">();

/** What a chat is given, or would be if decided now. Off and undecided: none, and no SQL. */
function decide(sessionId: string) {
  const kind = given.get(sessionId);
  if (kind) return kind;
  const chat = botsEnabled() ? activeLocalChat(sessionId) : undefined;
  return !chat ? "none" : chat.bot_id ? "bot" : "ask";
}

/** Whether a chat can ask bots: the window offers them only there. Never throws. */
export function canAsk(sessionId: string) {
  try {
    return decide(sessionId) === "ask";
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

function botChatSource(sessionId: string): HostToolSource | undefined {
  const chat = getDatabase()
    .prepare<[string], { slug: string; kind: string }>(
      `SELECT s.bot_id AS slug, w.kind FROM sessions s JOIN workspaces w ON w.id = s.workspace_id
       WHERE s.id = ?`
    )
    .get(sessionId);
  const bot = listBots().find((each) => each.slug === chat?.slug);
  if (!bot) return;
  if (chat?.kind !== "home")
    return {
      name: "bots",
      tools: [],
      instructions: instructions(bot, SEAT_RULES(bot)),
      call: noTool,
    };
  const tools = [
    tool(
      "work_in",
      "Work on a project: you work in your own chat in that workspace, with this conversation attached, and Deus brings your answer back here.",
      {
        workspace: z.string().min(1).describe("The workspace, as list_sessions names it."),
        message: z.string().min(1).describe("What to do there."),
      },
      async ({ workspace, message }, caller: SessionCaller) => {
        const { id } = (await theOperator().find(caller, workspace)).workspace;
        if (!workspaceOpen(id))
          throw refuse.unsupported(
            "That is not a ready project workspace on this computer (a home or a cloud workspace is not one). Nothing was started."
          );
        await ask(caller, bot, id, message);
        watchAsks(caller.sessionId);
        const name = getWorkspaceDisplayName(getWorkspaceRaw(getDatabase(), id)!);
        return {
          content: [
            {
              type: "text",
              text: `You are working in ${quoted(name)} now, in your own chat there. Deus brings your answer here. End your turn; one short line at most.`,
            },
          ],
        };
      }
    ),
  ];
  return {
    name: "bots",
    instructions: instructions(bot, HOME_RULES(bot)),
    tools,
    call: (name, args, caller, signal) =>
      runTool(
        tools,
        name,
        args,
        { kind: "session", ...caller, signal },
        () => "work_in takes workspace and message. Nothing was started."
      ),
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
