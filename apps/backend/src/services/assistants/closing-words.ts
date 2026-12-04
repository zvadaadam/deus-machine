// A turn's closing words as the session tools read them, and the clip every quote of them uses.
// Shared by the coordinator's wake and the bots' answers.
import type { ViewMessage } from "@zvada/agent-server/operator";
import { withSentText } from "@shared/agent-message";
import { attachParts, type MessageRow, type MessageRowWithParts } from "../../db";
import { getDatabase } from "../../lib/database";

/** A stored message as the session tools' readers see it. */
export const viewMessage = (m: MessageRowWithParts): ViewMessage => ({
  role: m.role,
  parts: withSentText(m.parts ?? []),
  ...(m.parent_tool_call_id ? { nested: true } : {}),
  ...(m.origin && m.origin.kind !== "person" ? { origin: m.origin } : {}),
});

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

/**
 * A stored turn's closing words, read from that turn: its newest 40 top-level messages are enough,
 * since the words close it (a sub-agent's messages never are). A page of the chat's newest messages
 * would lose a turn that later ones pushed out.
 */
export function closingWordsOf(sessionId: string, turnId: string) {
  const db = getDatabase();
  const rows = db
    .prepare<[string, string], MessageRow>(
      `SELECT * FROM messages WHERE session_id = ? AND turn_id = ? AND parent_tool_call_id IS NULL
       ORDER BY seq DESC LIMIT 40`
    )
    .all(sessionId, turnId)
    .reverse();
  return closingWords(attachParts(db, rows).map(viewMessage));
}

/** At most `limit` characters, an ellipsis marking the cut, which never leaves half an emoji. */
export const clip = (text: string, limit = 800) =>
  text.length > limit ? text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…" : text;
