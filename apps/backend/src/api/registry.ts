/**
 * The one place a client's request meets the code that answers it.
 *
 * Every operation in `shared/api` has exactly one handler, written beside the
 * others of its domain (`api/workspaces.ts`, …). The registry looks the handler
 * up, checks the input against the operation's schema, and calls it with who is
 * asking. The query engine carries frames; it no longer knows any operation.
 */

import type { AnyOp, OpKind, OutputOf, ParsedInputOf } from "@shared/api/op";
import { describeInputError } from "@shared/api/op";
import type { AssistantAccess } from "@shared/types/assistants";
import { AppError, NotFoundError, ValidationError } from "../lib/errors";

/** Who opened the connection. Only a paired device has a device id. */
export type Caller =
  | { readonly kind: "window" }
  | { readonly kind: "local-device"; readonly deviceId: string }
  | { readonly kind: "relay-device"; readonly deviceId: string }
  | {
      readonly kind: "local-app";
      readonly admittedAs: "read" | "operate";
      /** The address was closed or replaced, even if access is the same again. */
      readonly revoked: AbortSignal;
    }
  | AssistantCaller;

/** An assistant signs in through the relay for one account on one machine. */
export interface AssistantCaller {
  readonly kind: "assistant";
  readonly clientId: string;
  readonly host: { readonly accountId: string; readonly machineId: string };
  /** A batch already running cannot gain rights when the person grants more. */
  readonly admittedAs: Exclude<AssistantAccess, "denied">;
  /** Epoch ms when the sign-in ends, capped by the connection when it opens. */
  readonly endsAt: number;
}

export interface Ctx {
  caller: Caller;
  /** Aborts when the WebSocket closes or the local MCP address is revoked. */
  signal?: AbortSignal;
}

/** This computer's own window: what code that is not answering a frame acts as. */
export const LOCAL_CALLER: Caller = { kind: "window" };

/**
 * The only operation an assistant may ask for: the operator tools over MCP,
 * which decide per tool what its access allows. Everything underneath them
 * (the workspaces, files, terminals, settings) is refused, whatever its access.
 */
export const ASSISTANT_OPERATIONS: readonly string[] = ["agentMcp"];
export const ASSISTANT_TOOLS_ONLY = "Assistants can use only the session tools";

/**
 * A live read answers synchronously: it is re-run for every subscriber inside
 * `invalidate()`, which pushes before it returns. Everything else may be async.
 */
type Run<O extends AnyOp> = (
  input: ParsedInputOf<O>,
  ctx: Ctx
) => O extends { live: true } ? OutputOf<O> : OutputOf<O> | Promise<OutputOf<O>>;

export interface Handler {
  op: AnyOp;
  run: (input: unknown, ctx: Ctx) => unknown;
}

/** Pair an operation with the function that answers it. The pairing is what types both. */
export function handle<O extends AnyOp>(op: O, run: Run<O>): Handler {
  return { op, run: run as Handler["run"] };
}

export function fromThisComputer(sentence: string) {
  return <Input, Result>(run: (input: Input) => Result) =>
    (input: Input, { caller }: Ctx) => {
      if (caller.kind !== "window") throw new AppError(403, sentence);
      return run(input);
    };
}

export class Registry {
  private readonly handlers = new Map<string, Handler>();

  constructor(handlers: Handler[]) {
    for (const handler of handlers) {
      if (this.handlers.has(handler.op.name)) {
        throw new Error(`Two handlers answer ${handler.op.name}`);
      }
      this.handlers.set(handler.op.name, handler);
    }
  }

  find(name: string): AnyOp | undefined {
    return this.handlers.get(name)?.op;
  }

  names(): string[] {
    return [...this.handlers.keys()];
  }

  /** Validate, then run. `kind` is the kind of frame that carried the request. */
  async run(name: string, kind: OpKind, input: unknown, ctx: Ctx): Promise<unknown> {
    const { handler, data } = this.admit(name, kind, input, ctx.caller);
    return handler.run(data, ctx);
  }

  /** A live read, answered in this tick (see `Run`). */
  runLive(name: string, input: unknown, ctx: Ctx): unknown {
    const { handler, data } = this.admit(name, "read", input, ctx.caller);
    if (!handler.op.live) throw new ValidationError(`${name} cannot be subscribed to`);
    return handler.run(data, ctx);
  }

  private admit(
    name: string,
    kind: OpKind,
    input: unknown,
    caller: Caller
  ): { handler: Handler; data: unknown } {
    if ("admittedAs" in caller && !ASSISTANT_OPERATIONS.includes(name)) {
      throw new AppError(403, `${ASSISTANT_TOOLS_ONLY}, not ${name}`);
    }
    const handler = this.handlers.get(name);
    if (!handler) throw new NotFoundError(`Unknown operation: ${name}`);
    if (handler.op.kind !== kind) {
      throw new ValidationError(`${name} is a ${handler.op.kind}, not a ${kind}`);
    }
    const raw = input ?? {};
    const parsed = handler.op.input.safeParse(raw);
    if (!parsed.success) {
      throw new ValidationError(
        describeInputError(handler.op, parsed.error, raw),
        parsed.error.issues
      );
    }
    return { handler, data: parsed.data };
  }
}
