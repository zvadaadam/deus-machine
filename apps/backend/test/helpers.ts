import type Database from "better-sqlite3";
import type { Mock } from "vitest";
import type { AnyOp, InputOf, OutputOf } from "@shared/api/op";
import type { AnyStream, EventOf, ScopeOf } from "@shared/api/stream";
import { uuidv7 } from "@shared/lib/uuid";
import {
  LOCAL_CALLER,
  Registry,
  type AssistantCaller,
  type Caller,
  type Handler,
} from "../src/api/registry";
import type { PublishOptions } from "../src/services/streams";

/**
 * What a test's stand-in for `publish` (services/streams) was asked to send on
 * one stream, in order: the scope each event was published under (who receives
 * it), the event, and its options.
 *
 *   const mockPublish = vi.hoisted(() => vi.fn());
 *   vi.mock("../../../src/services/streams", () => ({ publish: mockPublish }));
 *   expect(published(mockPublish, toolRequests)).toEqual([{ scope, event }]);
 */
export function published<S extends AnyStream>(
  publish: Mock,
  stream: S
): { scope: ScopeOf<S>; event: EventOf<S>; options: PublishOptions | undefined }[] {
  return publish.mock.calls
    .filter(([sent]) => (sent as AnyStream).name === stream.name)
    .map(([, scope, event, options]) => ({ scope, event, options }));
}

/** The account and machine the tests' assistants are admitted for. */
export const ASSISTANT_HOST = { accountId: "user_a", machineId: "0123456789abcdef" };

/** A hosted assistant at admission, before the connection caps its lifetime. */
export function assistantCaller(
  admittedAs: AssistantCaller["admittedAs"] = "operate",
  clientId = "claude"
): AssistantCaller {
  return { kind: "assistant", clientId, admittedAs, host: ASSISTANT_HOST, endsAt: Infinity };
}

/**
 * Call operations the way a client's frame does: by name, through validation,
 * to the handler. A refusal rejects with the `AppError` the client would be
 * told about (`statusCode`, `message`, `details`).
 */
export function operations(handlers: Handler[], caller: Caller = LOCAL_CALLER) {
  const registry = new Registry(handlers);
  return <O extends AnyOp>(op: O, input?: InputOf<O>): Promise<OutputOf<O>> =>
    registry.run(op.name, op.kind, input, { caller }) as Promise<OutputOf<O>>;
}

/** A board on this chat's agent, whose posts already go to it. */
export function insertBoard(db: Database.Database, sessionId: string, name: string) {
  const id = uuidv7();
  db.prepare(
    `INSERT INTO boards (id, name, workspace_id, delivery_session_id, coordinator_model, worker_models)
     SELECT ?, ?, workspace_id, id, agent_harness || ':board-model', '["claude-code:sonnet"]'
     FROM sessions WHERE id = ?`
  ).run(id, name, sessionId);
  return { id, name };
}
