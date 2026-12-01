// What a window or a paired device asks of bots: the bots, a chat's asks, stopping one ask and
// opening a bot's home.
import * as api from "@shared/api/bots";
import { chatBots, listedBots, openHome, stopAsk } from "../services/bots";
import { handle } from "./registry";

export default [
  handle(api.bots, listedBots),
  handle(api.chatBots, ({ sessionId }) => chatBots(sessionId)),
  handle(api.openBotHome, ({ slug }) => openHome(slug)),
  handle(api.stopAsk, ({ seatSessionId, turnId }) => stopAsk(seatSessionId, turnId)),
];
