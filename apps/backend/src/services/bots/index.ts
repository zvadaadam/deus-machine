// Bots (Experimental): the feature's door. The app starts it, gives chats its tools, follows
// their turns, and answers its reads and writes through these names only.
import { invalidate, onInvalidate } from "../query-engine";
import { watchAll } from "../agent/chat-turn";
import { resumeDelivery, turnWatch as deliveryWatch } from "./delivery";
import { commitWatch } from "./commits";
import { botAsks } from "./asks";
import { canAsk } from "./tools";
import { botsEnabled, writeExamples } from "./store";

export { stopAsk } from "./asks";
export { botsEnabled, listedBots } from "./store";
export { botSettings, openBotChat } from "./chats";
export { botTools } from "./tools";
export { botChange, botDetail } from "./folder";

/** What a chat's views read of bots: whether it can ask them, and its asks. */
export const chatBots = (sessionId: string) => ({
  canAsk: canAsk(sessionId),
  asks: botAsks(sessionId),
});

/** The bots' part of following turns: answers delivered, and each bot's folder committed. */
export const turnWatch = watchAll(deliveryWatch, commitWatch);

/**
 * Beside the agent service, once: example bots when the setting turns on, and answers still owed.
 * Hands back what stops following the setting.
 */
export function startBots() {
  let on = botsEnabled();
  const stop = onInvalidate((resources) => {
    if (!resources.includes("settings") || botsEnabled() === on) return;
    on = !on;
    if (on) {
      writeExamples();
      // Answers that settled while off go now, not at some later turn's end.
      resumeDelivery();
    }
    // The setting decides the bots and what open chats can ask.
    invalidate(["bots", "chatBots"]);
  });
  if (on) {
    writeExamples();
    resumeDelivery();
  }
  return stop;
}
