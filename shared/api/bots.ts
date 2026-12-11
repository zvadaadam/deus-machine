// The bots contract between a host and its windows: the bots folder and what each bot in it keeps,
// a chat's asks, Stop on one ask, and a bot's chat opened by the person. Declared once here;
// answered in `apps/backend/src/api/bots.ts`.
import { z } from "zod";
import type { Bot, BotAskState } from "../bots";
import { live, out, read, write } from "./op";

/** A folder in the bots folder that is not a bot, and why, in words about it ("it has no BOT.md"). */
export interface SkippedBot {
  slug: string;
  reason: string;
}

/** The bots folder: where it is on this computer, its bots, and its other folders. */
export interface BotsFolder {
  folder: string;
  bots: Bot[];
  skipped: SkippedBot[];
}

/** A file a bot keeps, as Customize shows it: its first 16 KB, its whole size in bytes, and whether that is less. */
export interface BotFile {
  text: string;
  size: number;
  cut: boolean;
}

/** One commit in a bot's folder: Deus's after a turn of its chats, or the bot's own. */
export interface BotChange {
  hash: string;
  /** When it was made, in milliseconds. */
  at: number;
  message: string;
  files: string[];
  added: number;
  removed: number;
}

/** One folder in the bots folder, a bot or not, as Customize shows it. */
export interface BotDetail {
  folder: string;
  /** Its BOT.md; null when it has none. */
  file: BotFile | null;
  /** The files in its memory/, by path, at most 50. */
  notes: (BotFile & { path: string })[];
  /** Whether memory/ holds more than `notes`. */
  moreNotes: boolean;
  /** Its commits, newest first, at most 50: none before its chat first runs. */
  history: BotChange[];
}

/** One ask a chat made, as the person's views read it. */
export interface BotAskRow {
  bot: Pick<Bot, "slug" | "name" | "mark">;
  /** The bot's chat that answers it, and the workspace it is in. */
  chat: { sessionId: string; workspaceId: string; workspace: string };
  /** The bot's turn that answers it. */
  botTurnId: string;
  /** The asking chat's turn that asked. */
  askerTurnId: string;
  /** The asking chat's turn that carried the answers to its agent; null until delivered. */
  answersTurnId: string | null;
  state: BotAskState;
  /** When the bot's chat started on it; null while it still waits in the bot's queue. */
  startedAt: number | null;
  /** A usage limit's reset, when it was reported. */
  resetsAt?: number;
}

/** The bots folder; no bots and no skipped folders while the setting is off. */
export const bots = live({ name: "bots", output: out<BotsFolder>() });

/** One folder in the bots folder: its BOT.md, notes and history. Read, never written. */
export const botDetail = read({
  name: "botDetail",
  input: z.object({ slug: z.string().min(1) }),
  output: out<BotDetail>(),
});

/** What one commit in a bot's folder changed, as git shows it. */
export const botChange = read({
  name: "botChange",
  input: z.object({
    slug: z.string().min(1),
    hash: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  }),
  output: out<{ patch: string }>(),
});

/** Whether a chat can ask bots, and its asks (newest 200, oldest first, whatever the setting). */
export const chatBots = live({
  name: "chatBots",
  input: z.object({ sessionId: z.string().min(1) }),
  output: out<{ canAsk: boolean; asks: BotAskRow[] }>(),
});

/** Stop one ask: its turn if the bot's chat is running it, else its queued row; never another ask. */
export const stopAsk = write({
  name: "stopAsk",
  input: z.object({ botSessionId: z.string().min(1), botTurnId: z.string().min(1) }),
  output: out<{ stopped: "turn" | "queued" | null }>(),
});

/** The person opens a bot's chat in a workspace: the one its asks use, made on first use. No ask. */
export const openBotChat = write({
  name: "openBotChat",
  input: z.object({ workspaceId: z.string().min(1), slug: z.string().min(1) }),
  output: out<{ sessionId: string }>(),
});
