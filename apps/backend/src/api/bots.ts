// What a window or a paired device asks of bots: the bots, a chat's asks, and stopping one ask.
import * as api from "@shared/api/bots";
import { chatBots, listedBots, stopAsk } from "../services/bots";
import { handle } from "./registry";

export default [
  handle(api.bots, listedBots),
  handle(api.chatBots, ({ sessionId }) => chatBots(sessionId)),
  handle(api.stopAsk, ({ botSessionId, botTurnId }) => stopAsk(botSessionId, botTurnId)),
];
