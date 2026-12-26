import { PROVIDER_ACCOUNT_CATEGORY } from "./lib/send-refusal";
import type { Session, SessionTurn } from "./types/session";

export function chatHasStarted(chat: {
  message_count?: number;
  last_user_message_at?: string | null;
  gateway_revision?: string | null;
}) {
  return !!(chat.message_count || chat.last_user_message_at || chat.gateway_revision);
}

/** Failures that can pass by themselves. The others fail again until something is fixed or changed. */
const PASSING_FAILURES: readonly string[] = [
  "rate_limit",
  "overloaded",
  "network",
  "abort",
  "process_exit",
  "resume_busy",
  "mcp_unavailable",
  "server_restart",
  "internal",
];

/** Failures whose card has its own way on: a sign-in, an install, a setting or the limit's reset. */
const OWN_REMEDY: readonly string[] = [
  "auth",
  "usage_limit",
  "_gateway",
  "_install",
  PROVIDER_ACCOUNT_CATEGORY,
];

/**
 * Whether "Retry" can take up a local chat's failed turn. The failed turn must be its latest:
 * a send refused before its turn began is still in the composer or the queue. And the agent
 * must have a conversation to go on with.
 */
export function canTryAgain(
  chat: Pick<Session, "status" | "error_category" | "agent_session_id">,
  latest: Pick<SessionTurn, "stopReason"> | undefined
) {
  return (
    chat.status === "error" &&
    !!chat.agent_session_id &&
    latest?.stopReason === "error" &&
    PASSING_FAILURES.includes(chat.error_category ?? "")
  );
}

/**
 * Whether a new chat can take over a local chat's failed turn. It also helps where the
 * conversation itself is what fails, such as a full or unreadable one. A bot has one chat per workspace.
 */
export function canRetryInNewChat(
  chat: Pick<Session, "status" | "error_category" | "bot_id">,
  latest: Pick<SessionTurn, "stopReason"> | undefined
) {
  return (
    chat.status === "error" &&
    !chat.bot_id &&
    latest?.stopReason === "error" &&
    !OWN_REMEDY.includes(chat.error_category ?? "")
  );
}
