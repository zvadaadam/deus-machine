import { api } from "@shared/api";
import { call } from "@/platform/ws";
import { sessionComposerActions } from "../store/sessionComposerStore";
import { openChat } from "./openChat";

/** Go on from a chat's failed turn in a new chat, and open it with the settings it started with. */
export async function retryInNewChat(
  workspaceId: string,
  sessionId: string,
  subscriptionId?: string
) {
  const chat = await call(api.retryInNewChat, { sessionId, subscriptionId });
  const { model, thinkingLevel, planMode: planModeEnabled } = chat;
  sessionComposerActions.startedWith(chat.sessionId, {
    model,
    thinkingLevel,
    planModeEnabled,
    ...(subscriptionId && { subscriptionId }),
  });
  openChat(workspaceId, chat.sessionId);
}
