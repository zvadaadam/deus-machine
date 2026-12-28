/**
 * Live `BrowserShow` handoff handler for the desktop Browser tab.
 *
 * A page the chat's agent already has open in a tab of its own comes forward,
 * whatever its origin. Security boundary for every other page: `persist:browser`
 * holds imported Chrome cookies, so only loopback URLs (`localhost`,
 * `127.0.0.1`, `[::1]`, `*.localhost`) auto-open without a user click. External
 * URLs still appear in the chat's `BrowserShow` card with an explicit Open button.
 */
import type { QueryClient } from "@tanstack/react-query";
import { isExperimentalFeatureEnabled } from "@shared/experimental";
import type { SessionEvent } from "@shared/api/sessions";
import { isUnknownEvent } from "@shared/protocol-types";
import type { Session } from "@shared/types/session";
import type { Settings } from "@shared/types/settings";
import { queryKeys } from "@/shared/api/queryKeys";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";
import { openAddress } from "@/features/workspace/lib/reach";
import type { SessionFold } from "@/features/session/lib/agentEventFold";
import { browserPageOf } from "@/features/session/lib/browserShow";
import { chatPlaceNow } from "@/features/session/lib/openFromChat";
import { showOwnTab } from "./agent/tabs";
import { localPreviewActions } from "./local/localPreviewStore";

const MAX_HANDLED_PART_IDS = 500;
const handledPartIds = new Set<string>();

interface ReplayedShow {
  queryClient: QueryClient;
  sessionId: string;
  turnId: string | undefined;
  url: string;
  title?: string;
  isLoopback: boolean;
  getFold: () => SessionFold | undefined;
}

/**
 * Replayed `BrowserShow` events held only until the stream's `q:subscribed`
 * boundary confirms replay is complete. Live events (`replay: false`) bypass
 * this map and open immediately so a prompt `turn.ended` never cancels them.
 */
const replayedShows = new Map<string, ReplayedShow>();

function rememberPartId(partId: string): void {
  if (handledPartIds.size >= MAX_HANDLED_PART_IDS) {
    const oldest = handledPartIds.values().next().value;
    if (oldest !== undefined) handledPartIds.delete(oldest);
  }
  handledPartIds.add(partId);
}

/** Cancel buffered replay handoffs (for one session, one turn, or all sessions). */
export function clearPendingBrowserShows(sessionId?: string, turnId?: string): void {
  for (const [partId, entry] of replayedShows.entries()) {
    if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
    if (turnId !== undefined && entry.turnId !== turnId) continue;
    replayedShows.delete(partId);
  }
}

/**
 * Flush buffered replay handoffs once `q:subscribed` marks the end of a
 * reconnect replay backlog: delivers any show whose turn is still running.
 */
export function flushReplayedBrowserShows(sessionId?: string): void {
  const entries = [...replayedShows.entries()];
  for (const [partId, entry] of entries) {
    if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
    replayedShows.delete(partId);
    deliverShow(entry);
  }
}

/** Reset the bounded dedupe set and buffered replay map (for unit tests). */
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

function deliverShow(entry: ReplayedShow): void {
  if (isTurnAlreadyEnded(entry.getFold(), entry.turnId)) return;

  const session = entry.queryClient.getQueryData<Session>(
    queryKeys.sessions.detail(entry.sessionId)
  );
  if (!session?.workspace_id || session.provider_session_id) return;
  if (showOwnTab(session.workspace_id, entry.sessionId, entry.url)) return;

  // Security: only auto-open loopback origins in the cookie-bearing Browser tab.
  if (!entry.isLoopback) return;

  const settings = entry.queryClient.getQueryData<Settings>(queryKeys.settings.all);
  const place = chatPlaceNow(
    session.workspace_id,
    { cloud: false, folder: null },
    { remotePreviewEnabled: isExperimentalFeatureEnabled(settings, "remote_preview") }
  );
  if (place.remoteLocalPreview && place.localPreviewTab) {
    const opening = openAddress(entry.url, place);
    if (opening.to !== "local-preview") return;
    localPreviewActions.show(session.workspace_id, opening.port, opening.rest, {
      title: entry.title,
      focusTab: false,
    });
    if (place.fileTab) {
      workspaceLayoutActions.showUrlInBrowserTab(session.workspace_id, entry.url, {
        title: entry.title,
        singleton: true,
      });
    }
    return;
  }
  if (!place.browserTab) return;

  workspaceLayoutActions.showUrlInBrowserTab(session.workspace_id, entry.url, {
    title: entry.title,
  });
}

/**
 * Inspect a `sessionEvents` update after it has been folded.
 * - Live events (`options.replay !== true`): deliver the `BrowserShow`
 *   immediately so a live `turn.ended` right afterward never cancels it.
 * - Replayed events (`options.replay === true`, before `q:subscribed`): buffer
 *   the show until `flushReplayedBrowserShows` runs on `q:subscribed`, and
 *   cancel it if a replayed `turn.ended` finishes that turn inside the backlog.
 */
export function handleLiveBrowserShow(
  queryClient: QueryClient,
  sessionId: string,
  update: SessionEvent,
  foldOrGetter: SessionFold | undefined | (() => SessionFold | undefined),
  options?: { replay?: boolean }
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

  // Never auto-open shows from an already-ended turn.
  if (isTurnAlreadyEnded(getFold(), event.turnId)) return;

  const entry: ReplayedShow = {
    queryClient,
    sessionId,
    turnId: event.turnId,
    url: page.url,
    title: page.title,
    isLoopback: page.isLoopback,
    getFold,
  };

  if (options?.replay) {
    replayedShows.set(part.id, entry);
    return;
  }

  deliverShow(entry);
}
