import { getAgentLabel } from "@/shared/agents";

/** The tab bar's icon buttons ("+", the bots and Reopen): a quiet glyph that brightens on hover. */
export const tabBarButton =
  "control-interaction flex h-7 shrink-0 items-center justify-center rounded-lg px-1.5 text-text-disabled hover:text-text-muted";

interface BaseChatTab {
  id: string;
  title?: string | null;
  sequence?: number;
  agentHarness: string;
  hasStarted: boolean;
  initialModel?: string;
  /** The bot whose chat this is (Experimental: Bots). */
  botId?: string | null;
}

export interface SessionChatTab extends BaseChatTab {
  kind: "session";
  sessionId: string;
}

export interface PendingChatTab extends BaseChatTab {
  kind: "pending";
}

export type ChatTab = SessionChatTab | PendingChatTab;

export interface ClosedSessionTab extends BaseChatTab {
  sessionId: string;
  /** When the person closed it in this visit; 0 for a chat they did not close here. */
  closedAt: number;
}

export function chatTabLabel({
  title,
  sequence,
  agentHarness,
}: Pick<BaseChatTab, "title" | "sequence" | "agentHarness">): string {
  return title?.trim() || (sequence ? `${getAgentLabel(agentHarness)} #${sequence}` : "New chat");
}

export function isSessionChatTab(tab: ChatTab | null | undefined): tab is SessionChatTab {
  return !!tab && tab.kind === "session";
}

export function getChatTabSessionId(tab: ChatTab | null | undefined): string | null {
  return isSessionChatTab(tab) ? tab.sessionId : null;
}
