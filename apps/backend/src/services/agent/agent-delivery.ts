// Hand a chat one agent message when it is free: after the event that woke it, one flush at a
// time per chat, a request during a flush running it once more. The coordinator's wake and the bots' answers use it.
import type { SessionCaller } from "@zvada/agent-server/operator";
import { uuidv7 } from "@shared/lib/uuid";
import { readPermissionMode } from "@shared/protocol";
import { continuedPermissionMode, continuedSettings } from "./turn-settings";

/** The message a flush may send: a new turn id, the chat's settings (on the model it names, if any) and mode, and the chat as its own reader. */
export type NextAgentMessage = ReturnType<typeof nextAgentMessage>;

/**
 * `flush(chat, next)` decides whether there is anything to say; `next()` mints the message it
 * sends, so every delivery continues the chat with its own settings, or on the model it names.
 */
export function agentDelivery(
  name: string,
  flush: (chat: string, next: (model?: string) => NextAgentMessage) => Promise<void>
) {
  const scheduled = new Set<string>();
  const flushing = new Set<string>();
  const again = new Set<string>();
  function schedule(chat: string) {
    if (scheduled.has(chat)) return;
    scheduled.add(chat);
    // After the event that released the turn: the queue settles that end, and decides a limit's hold, first.
    setImmediate(() => {
      scheduled.delete(chat);
      // One flush at a time: a release during one only runs it again after, when its message holds the chat.
      if (flushing.has(chat)) return void again.add(chat);
      flushing.add(chat);
      flush(chat, (model) => nextAgentMessage(chat, model))
        .catch((error) => console.warn(`[${name}] Kept for the next release:`, error))
        .finally(() => {
          flushing.delete(chat);
          if (again.delete(chat)) schedule(chat);
        });
    });
  }
  function reset() {
    scheduled.clear();
    flushing.clear();
    again.clear();
  }
  return { schedule, reset };
}

function nextAgentMessage(chat: string, model?: string) {
  const turnId = uuidv7();
  const permissionMode = continuedPermissionMode(chat);
  const settings = continuedSettings(chat, { model });
  const caller: SessionCaller = {
    kind: "session",
    sessionId: chat,
    turnId,
    harness: settings.agentHarness,
    // These reads only read: with no recorded mode, the least that can.
    permissionMode: readPermissionMode(permissionMode) ?? "plan",
  };
  return { turnId, permissionMode, settings, caller };
}
