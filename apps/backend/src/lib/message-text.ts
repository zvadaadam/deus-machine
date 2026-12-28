import type { ViewMessage } from "@zvada/agent-server/operator";
import { withSentText } from "@shared/agent-message";
import type { MessageRowWithParts } from "../db";

/** A stored message as read by other agents and the session tools. */
export const viewMessage = (m: MessageRowWithParts): ViewMessage => ({
  role: m.role,
  parts: withSentText(m.parts ?? []),
  ...(m.parent_tool_call_id ? { nested: true } : {}),
  ...(m.origin && m.origin.kind !== "person" ? { origin: m.origin } : {}),
});

/** At most `limit` characters, an ellipsis marking the cut, which never leaves half an emoji. */
export const clip = (text: string, limit = 800) =>
  text.length > limit ? text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…" : text;
