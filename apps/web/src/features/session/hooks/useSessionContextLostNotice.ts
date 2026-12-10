/**
 * useSessionContextLostNotice — surface a silent resume failure.
 *
 * `session.created` carries `resumed`. When the harness was asked to continue
 * a conversation and answered `resumed: false`, it started a FRESH session:
 * the model has forgotten everything above this point. Claude mints a new
 * native session id even on a successful resume, so an id comparison reports
 * false negatives — the flag is the only truthful signal (protocol §6.1).
 *
 * Swallowing it is how "the agent forgot everything" becomes invisible, so
 * this is surfaced once per occurrence as a dismissible, non-blocking notice.
 * It is view state only: nothing is persisted, and it clears with the session.
 */

import { useCallback, useState } from "react";
import { api } from "@shared/api";
import { isUnknownEvent } from "@shared/protocol-types";
import { useStream } from "@/shared/hooks/useStream";

export function useSessionContextLostNotice(sessionId: string | null) {
  // Counter, not a boolean: a second resume failure must re-surface the notice
  // even if the first one was dismissed. Scoped to sessionId so switching chats
  // resets the notice without an effect-triggered cascading render.
  const [notice, setNotice] = useState<{
    sessionId: string | null;
    occurrence: number;
    dismissed: number;
  }>({ sessionId, occurrence: 0, dismissed: 0 });

  const occurrence = notice.sessionId === sessionId ? notice.occurrence : 0;
  const dismissed = notice.sessionId === sessionId ? notice.dismissed : 0;

  useStream(api.sessionEvents, sessionId ? { sessionId } : null, (update) => {
    if (update.type !== "event") return;
    const { event } = update.envelope;
    if (isUnknownEvent(event)) return;
    if (event.type === "session.created" && event.resumed === false) {
      setNotice((prev) =>
        prev.sessionId === sessionId
          ? { ...prev, occurrence: prev.occurrence + 1 }
          : { sessionId, occurrence: 1, dismissed: 0 }
      );
    }
  });

  const dismiss = useCallback(
    () =>
      setNotice((prev) =>
        prev.sessionId === sessionId
          ? { ...prev, dismissed: prev.occurrence }
          : { sessionId, occurrence: 0, dismissed: 0 }
      ),
    [sessionId]
  );

  return { contextLost: occurrence > dismissed, dismissContextLost: dismiss };
}
