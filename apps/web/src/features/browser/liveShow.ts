/**
 * Live `BrowserShow` handoff handler for the desktop Browser tab.
 *
 * Security boundary: `persist:browser` holds imported Chrome cookies, so only
 * loopback URLs (`localhost`, `127.0.0.1`, `[::1]`, `*.localhost`) auto-open
 * without a user click. External URLs still appear in the chat's `BrowserShow`
 * card with an explicit Open button.
 */
import type { QueryClient } from "@tanstack/react-query";
import type { SessionEvent } from "@shared/api/sessions";
import { isUnknownEvent } from "@shared/protocol-types";
import type { Session } from "@shared/types/session";
import { queryKeys } from "@/shared/api/queryKeys";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";
import type { SessionFold } from "@/features/session/lib/agentEventFold";
import { browserPageOf } from "@/features/session/lib/browserShow";
import { chatPlaceNow } from "@/features/session/lib/openFromChat";

const MAX_HANDLED_PART_IDS = 500;
const handledPartIds = new Set<string>();

function rememberPartId(partId: string): void {
  if (handledPartIds.size >= MAX_HANDLED_PART_IDS) {
    const oldest = handledPartIds.values().next().value;
    if (oldest !== undefined) handledPartIds.delete(oldest);
  }
  handledPartIds.add(partId);
}

/** Reset the bounded dedupe set (for unit tests). */
export function resetLiveBrowserShowState(): void {
  handledPartIds.clear();
}

/**
 * Check whether the turn itself has ended (NOT `message.endedAt`, which Claude
 * can mark before tool results finish arriving within a still-running turn).
 */
function isTurnAlreadyEnded(fold: SessionFold | undefined, turnId: string | undefined): boolean {
  if (!fold || !turnId) return false;
  const turn = fold.state.turns.find((t) => t.turnId === turnId);
  return turn !== undefined && (turn.status === "ended" || turn.endedAt !== undefined);
}

/**
 * Inspect a live `sessionEvents` update after it has been folded. If it
 * completes a loopback `BrowserShow` on a still-running local turn, hand the
 * URL to the workspace's Browser tab without stealing layout or focus.
 */
export function handleLiveBrowserShow(
  queryClient: QueryClient,
  sessionId: string,
  update: SessionEvent,
  fold: SessionFold | undefined
): void {
  if (update.type !== "event") return;
  const { event } = update.envelope;
  if (isUnknownEvent(event) || event.type !== "message.part") return;

  const { part } = event;
  if (handledPartIds.has(part.id)) return;

  const page = browserPageOf(part);
  if (!page?.isShow) return;

  // Record the part id before early returns so replays/redeliveries are bounded once.
  rememberPartId(part.id);

  // Never auto-open replayed shows from an already-ended turn.
  if (isTurnAlreadyEnded(fold, event.turnId)) return;

  // Security: only auto-open loopback origins in the cookie-bearing Browser tab.
  if (!page.isLoopback) return;

  const session = queryClient.getQueryData<Session>(queryKeys.sessions.detail(sessionId));
  if (!session?.workspace_id || session.provider_session_id) return;

  const place = chatPlaceNow(session.workspace_id, { cloud: false, folder: null });
  if (!place.browserTab) return;

  workspaceLayoutActions.showUrlInBrowserTab(session.workspace_id, page.url, {
    title: page.title,
  });
}
