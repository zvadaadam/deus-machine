// agent-server/session-tracker.ts
// Per-session state the embed-tier seams need, fed by observing the wire:
// turn/start requests carry the config (cwd, harness, additionalDirectories),
// the event stream carries turn boundaries. The tool policy reads cwd and
// additionalDirectories, the checkpoint hooks read cwd.
//
// Deus's backend always mints sessionId/turnId client-side (uuidv7) and sends
// both on turn/start — a request without a sessionId is simply not tracked.

import type { AgentHarness, LifecycleEvent, TurnStartParams } from "@zvada/agent-server/protocol";

export interface TrackedSession {
  harness: AgentHarness;
  cwd: string;
  additionalDirectories?: string[];
  /** Set while a turn is running; cleared on turn.ended. */
  turnId?: string;
}

export const trackedSessions = new Map<string, TrackedSession>();

/** Record/refresh a session from an observed turn/start request. */
export function observeTurnStart({ sessionId, config, turnId }: TurnStartParams): void {
  if (!sessionId || !config.cwd) return;
  trackedSessions.set(sessionId, {
    harness: config.harness,
    cwd: config.cwd,
    additionalDirectories: config.additionalDirectories,
    turnId,
  });
}

/** A stale turn id would fold later edits into a cancelled turn's checkpoint. */
export function observeLifecycleEvent(event: LifecycleEvent): void {
  if (event.type !== "turn.started" && event.type !== "turn.ended") return;
  const state = trackedSessions.get(event.sessionId);
  if (state) state.turnId = event.type === "turn.started" ? event.turnId : undefined;
}
