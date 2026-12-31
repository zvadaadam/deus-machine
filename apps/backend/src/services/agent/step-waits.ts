// A click lets this chat resume once, for fifteen minutes, even with no window open.
// Only the owner of the account can confirm it. A newer instruction takes priority.
import { isDeepStrictEqual } from "node:util";
import { echoMessageId, type Origin } from "@zvada/agent-server/protocol";
import type { AgentHarness } from "@shared/enums";
import { HARNESSES } from "@shared/harnesses";
import type { ParsedInputOf } from "@shared/api/op";
import type { awaitStep, QueuedMessages } from "@shared/api/sessions";
import { requestedStep, STEP_TURN_PREFIX } from "@shared/person-step";
import { decodeStoredPart, sameOrigin, type PartRow } from "../../db";
import { getDatabase } from "../../lib/database";
import { onInvalidate } from "../query-engine";
import { holdingTurn } from "./chat-turn";

type Click = ParsedInputOf<typeof awaitStep>;
export const GITHUB_REPLY = "I signed in to GitHub. Carry on.";
export const agentReply = (harness: AgentHarness) =>
  `${HARNESSES[harness].label} is ready. Carry on.`;

type Reading = Promise<{ reply?: string }>;
type Wait = {
  sessionId: string;
  target: string;
  read: () => Reading;
  check: (result?: Reading) => Promise<{ done: boolean }>;
  stop: () => void;
};
const waits = new Map<string, Wait>();

/** Only on click. Retry can give a queued reply a new id, keeping its requested one. */
export function matchesRequest({ sessionId, partId, step }: Click, queue: QueuedMessages) {
  const personal = (id: string, origin?: Origin) =>
    sameOrigin(origin, { kind: "person" }) && !id.startsWith(STEP_TURN_PREFIX);
  if (queue.items.some((item) => personal(item.id, item.origin))) return false;
  // A direct send, including Continue, can hold the chat before its echo arrives.
  const db = getDatabase();
  const holder = holdingTurn(sessionId);
  if (
    holder?.requested &&
    personal(holder.requestedTurnId ?? holder.turnId, holder.requested.origin) &&
    !db.prepare("SELECT 1 FROM messages WHERE id = ?").get(echoMessageId(holder.turnId))
  )
    return false;
  const row = db
    .prepare<[string, string, string], PartRow>(
      `
    SELECT p.* FROM parts p JOIN messages ask ON ask.id = p.message_id
    WHERE p.id = ? AND p.session_id = ? AND p.type = 'tool'
      AND ask.role = 'assistant' AND ask.parent_tool_call_id IS NULL AND p.parent_tool_call_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM messages m
        LEFT JOIN turns t ON t.session_id = m.session_id AND t.turn_id = m.turn_id
        WHERE m.session_id = ask.session_id AND m.seq > ask.seq
          AND m.role = 'user' AND m.origin IS NULL
          AND (m.steer_id IS NOT NULL OR COALESCE(t.requested_turn_id, m.turn_id, '') NOT GLOB ?)
      )`
    )
    .get(partId, sessionId, STEP_TURN_PREFIX + "*");
  const part = row && decodeStoredPart(row);
  return (
    part && !("raw" in part) && part.type === "tool" && isDeepStrictEqual(requestedStep(part), step)
  );
}

export function waitForStep(
  { partId, step, sessionId }: Click,
  read: (since: string) => Reading,
  send: (message: string) => Promise<void>
) {
  waits.get(partId)?.stop();
  const since = new Date().toISOString();
  const target = step.step === "agent" ? step.agent : step.step;
  const timer = setTimeout(stop, 15 * 60_000).unref();
  const unwatch =
    step.step === "app"
      ? onInvalidate((resources) => {
          if (resources.includes("integrations") || resources.includes("settings"))
            void check().catch(reportFailure);
        })
      : undefined;
  let reading = 0;
  function stop() {
    clearTimeout(timer);
    unwatch?.();
    waits.delete(partId);
  }
  async function check(result = read(since)) {
    const current = ++reading;
    const { reply } = await result;
    if (reply && current === reading && waits.get(partId)?.check === check) {
      stop();
      await send(reply);
    }
    return { done: !!reply };
  }
  waits.set(partId, { sessionId, target, read: () => read(since), check, stop });
  return check().then(({ done }) => ({ armed: true, done }));
}

function reportFailure(error: unknown) {
  console.warn("[PersonStep] Could not continue the chat:", error);
}

/** A window may already have confirmed the account. Otherwise read the account once per change. */
export function accountChanged(target: string, reply?: string) {
  let reading: Reading | undefined = reply ? Promise.resolve({ reply }) : undefined;
  for (const wait of waits.values()) {
    if (wait.target !== target) continue;
    reading ??= wait.read();
    void wait.check(reading).catch(reportFailure);
  }
}

export function forgetStepWaits(sessionId?: string) {
  for (const wait of waits.values()) if (!sessionId || wait.sessionId === sessionId) wait.stop();
}
