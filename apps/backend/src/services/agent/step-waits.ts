// A click lets this chat resume once, for fifteen minutes, even with no window open.
// Only the owner of the account can confirm it. A newer instruction takes priority.
import { isDeepStrictEqual } from "node:util";
import { echoMessageId } from "@zvada/agent-server/protocol";
import type { ParsedInputOf } from "@shared/api/op";
import type { awaitStep, QueuedMessages } from "@shared/api/sessions";
import { requestedStep } from "@shared/person-step";
import { decodeStoredPart, type PartRow } from "../../db";
import { getDatabase } from "../../lib/database";
import { onInvalidate } from "../query-engine";
import { holdingTurn } from "./chat-turn";

type Click = ParsedInputOf<typeof awaitStep>;
type Wait = { target: string; check: () => Promise<{ done: boolean }>; stop: () => void };
const waits = new Map<string, Wait>();
const PREFIX = "step-";

export const stepTurnId = (partId: string) => PREFIX + partId;

/** Check the actual request and later human messages, including steers into the same turn. */
export function stillWaiting({ sessionId, partId, step }: Click, queue: QueuedMessages) {
  if (queue.items.some((item) => !item.origin && !item.id.startsWith(PREFIX))) return false;
  // A direct send can hold the chat before its first message reaches the transcript.
  const db = getDatabase();
  const turn = holdingTurn(sessionId)?.turnId;
  if (
    turn &&
    !turn.startsWith(PREFIX) &&
    !db.prepare("SELECT 1 FROM messages WHERE id = ?").get(echoMessageId(turn))
  )
    return false;
  const row = db
    .prepare<[string, string, string], PartRow>(
      `
    SELECT p.* FROM parts p JOIN messages ask ON ask.id = p.message_id
    WHERE p.id = ? AND p.session_id = ? AND p.type = 'tool'
      AND ask.parent_tool_call_id IS NULL AND p.parent_tool_call_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM messages m WHERE m.session_id = ask.session_id AND m.seq > ask.seq
          AND m.role = 'user' AND m.origin IS NULL
          AND (m.steer_id IS NOT NULL OR m.turn_id IS NULL OR m.turn_id NOT GLOB ?)
      )`
    )
    .get(partId, sessionId, PREFIX + "*");
  const part = row && decodeStoredPart(row);
  return (
    part && !("raw" in part) && part.type === "tool" && isDeepStrictEqual(requestedStep(part), step)
  );
}

export function waitForStep(
  { partId, step }: Click,
  read: () => Promise<{ reply?: string }>,
  send: (message: string) => Promise<void>
) {
  waits.get(partId)?.stop();
  const target = step.step === "agent" ? step.agent : step.step;
  const timer = setTimeout(stop, 15 * 60_000).unref();
  const unwatch =
    step.step === "app"
      ? onInvalidate((resources) => {
          if (resources.includes("integrations")) void check().catch(reportFailure);
        })
      : undefined;
  function stop() {
    clearTimeout(timer);
    unwatch?.();
    waits.delete(partId);
  }
  async function check() {
    const { reply } = await read();
    if (reply && waits.get(partId)?.check === check) {
      stop();
      await send(reply);
    }
    return { done: !!reply };
  }
  waits.set(partId, { target, check, stop });
  return check();
}

function reportFailure(error: unknown) {
  console.warn("[PersonStep] Could not continue the chat:", error);
}

export function accountChanged(target: string) {
  for (const wait of waits.values())
    if (wait.target === target) void wait.check().catch(reportFailure);
}

export function forgetStepWaits() {
  for (const wait of waits.values()) wait.stop();
}
