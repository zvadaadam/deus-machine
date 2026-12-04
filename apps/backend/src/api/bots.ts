// What a window or a paired device asks of bots: the bots folder and what a bot keeps, a chat's
// asks, stopping one ask, and opening a bot's chat.
import * as api from "@shared/api/bots";
import { botChange, botDetail, chatBots, listedBots, openBotChat, stopAsk } from "../services/bots";
import { handle } from "./registry";

export default [
  handle(api.bots, listedBots),
  handle(api.botDetail, ({ slug }) => botDetail(slug)),
  handle(api.botChange, ({ slug, hash }) => botChange(slug, hash)),
  handle(api.chatBots, ({ sessionId }) => chatBots(sessionId)),
  handle(api.stopAsk, ({ botSessionId, botTurnId }) => stopAsk(botSessionId, botTurnId)),
  handle(api.openBotChat, ({ workspaceId, slug }) => openBotChat(workspaceId, slug)),
];
