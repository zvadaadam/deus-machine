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

/**
 * Defer live BrowserShow handoff briefly so a reconnect replay burst
 * (`message.part` followed immediately by `turn.ended`) folds completely
 * before deciding whether the turn is still live.
 */
const LIVE_SHOW_DEFER_MS = 50;

interface PendingLiveShow {
  queryClient: QueryClient;
  sessionId: string;
  turnId: string | undefined;
  url: string;
  title?: string;
  getFold: () => SessionFold | undefined;
  timer: ReturnType<typeof setTimeout>;
}

const pendingShows = new Map<string, PendingLiveShow>();

function rememberPartId(partId: string): void {
  if (handledPartIds.size >= MAX_HANDLED_PART_IDS) {
    const oldest = handledPartIds.values().next().value;
    if (oldest !== undefined) handledPartIds.delete(oldest);
  }
  handledPartIds.add(partId);
}

/** Cancel queued deferred handoffs (for one session, one turn, or all sessions). */
export function clearPendingBrowserShows(sessionId?: string, turnId?: string): void {
  for (const [partId, entry] of pendingShows.entries()) {
    if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
    if (turnId !== undefined && entry.turnId !== turnId) continue;
    clearTimeout(entry.timer);
    pendingShows.delete(partId);
  }
}

/** Flush any deferred handoffs immediately (for deterministic unit tests). */
export function flushPendingLiveBrowserShows(): void {
  const entries = [...pendingShows.entries()];
  for (const [partId, entry] of entries) {
    clearTimeout(entry.timer);
    pendingShows.delete(partId);
    deliverPendingShow(entry);
  }
}

/** Reset the bounded dedupe set and cancel pending timers (for unit tests). */
export function resetLiveBrowserShowState(): void {
  clearPendingBrowserShows();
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

function deliverPendingShow(entry: PendingLiveShow): void {
  if (isTurnAlreadyEnded(entry.getFold(), entry.turnId)) return;

  const session = entry.queryClient.getQueryData<Session>(
    queryKeys.sessions.detail(entry.sessionId)
  );
  if (!session?.workspace_id || session.provider_session_id) return;

  const place = chatPlaceNow(session.workspace_id, { cloud: false, folder: null });
  if (!place.browserTab) return;

  workspaceLayoutActions.showUrlInBrowserTab(session.workspace_id, entry.url, {
    title: entry.title,
  });
}

/**
 * Inspect a `sessionEvents` update after it has been folded.
 * - On `turn.ended`, cancel any deferred shows for that turn so reconnect
 *   replays of `message.part` + `turn.ended` never auto-open a finished turn.
 * - On a completed loopback `BrowserShow` for a still-running local turn,
 *   defer briefly until any replay backlog finishes folding, then hand the URL
 *   to the workspace's Browser tab without stealing layout or focus.
 */
export function handleLiveBrowserShow(
  queryClient: QueryClient,
  sessionId: string,
  update: SessionEvent,
  foldOrGetter: SessionFold | undefined | (() => SessionFold | undefined)
): void {
  if (update.type !== "event") return;
  const { event } = update.envelope;
  if (isUnknownEvent(event)) return;

  if (event.type === "turn.ended") {
    clearPendingBrowserShows(sessionId, event.turnId);
    return;
  }

  if (event.type !== "message.part") return;

  const { part } = event;
  if (handledPartIds.has(part.id)) return;

  const page = browserPageOf(part);
  if (!page?.isShow) return;

  // Record the part id before early returns so replays/redeliveries are bounded once.
  rememberPartId(part.id);

  const getFold = typeof foldOrGetter === "function" ? foldOrGetter : () => foldOrGetter;

  // Never auto-open replayed shows from an already-ended turn.
  if (isTurnAlreadyEnded(getFold(), event.turnId)) return;

  // Security: only auto-open loopback origins in the cookie-bearing Browser tab.
  if (!page.isLoopback) return;

  const entry: PendingLiveShow = {
    queryClient,
    sessionId,
    turnId: event.turnId,
    url: page.url,
    title: page.title,
    getFold,
    timer: setTimeout(() => {
      pendingShows.delete(part.id);
      deliverPendingShow(entry);
    }, LIVE_SHOW_DEFER_MS),
  };
  pendingShows.set(part.id, entry);
}
