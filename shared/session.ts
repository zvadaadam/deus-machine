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

/**
 * Whether "Try again" can take up a local chat's failed turn. The failed turn must be its latest:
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
