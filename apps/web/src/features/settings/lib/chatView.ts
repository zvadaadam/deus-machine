import type { Settings } from "../types";

export type ChatView = NonNullable<Settings["chat_view"]>;

const WEB_DIRECT_CHAT_VIEW_KEY = "deus.webDirect.chatView";

export const CHAT_VIEWS = [
  { value: "bubbles", label: "Chat bubbles" },
  { value: "full", label: "Full run" },
] as const satisfies readonly { value: ChatView; label: string }[];

export function chatView(settings?: Settings): ChatView {
  return settings?.chat_view === "full" ? "full" : "bubbles";
}

/** Browser-local chat view preference for hosted web-direct mode (no Mac backend). */
export function readWebDirectChatView(): ChatView {
  try {
    return localStorage.getItem(WEB_DIRECT_CHAT_VIEW_KEY) === "full" ? "full" : "bubbles";
  } catch {
    return "bubbles";
  }
}

export function writeWebDirectChatView(view: ChatView): void {
  try {
    localStorage.setItem(WEB_DIRECT_CHAT_VIEW_KEY, view);
  } catch {
    /* localStorage unavailable */
  }
}
