// A turn's closing words as the session tools read them, and the clip every quote of them uses.
// Shared by the coordinator's wake and the bots' answers.
import type { ViewMessage } from "@zvada/agent-server/operator";

/**
 * The turn's last top-level reply since its last user message: the words a wait
 * returns as "agent said". A copy of the package's private `lastReply`
 * (`@zvada/agent-server/src/operator/render.ts`), over the same reader's page.
 */
export function closingWords(messages: readonly ViewMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant") break;
    if (message.nested) continue;
    const text = message.parts
      .flatMap((part) => (part.type === "text" && "text" in part && part.text ? [part.text] : []))
      .join("\n\n");
    if (text.trim()) return text.trim();
  }
}

/** At most `limit` characters, an ellipsis marking the cut. */
export const clip = (text: string, limit = 800) =>
  text.length > limit ? text.slice(0, limit - 1) + "…" : text;
