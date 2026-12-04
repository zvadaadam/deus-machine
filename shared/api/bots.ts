// The bots contract between a host and its windows: the bots, a chat's asks, Stop on one ask, and
// a bot's chat opened by the person. Declared once here; answered in `apps/backend/src/api/bots.ts`.
import { z } from "zod";
import type { Bot, BotAskState } from "../bots";
import { live, out, write } from "./op";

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

/** The bots on this computer; empty while the setting is off. */
export const bots = live({ name: "bots", output: out<Bot[]>() });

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
