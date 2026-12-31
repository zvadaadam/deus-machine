// A local agent's subscriptions: the logins on this computer its chats can run on, and how
// much of each plan is used. The host owns the login folders; a client only sees these rows.
import type { AuthLogin } from "@zvada/agent-server/protocol";
import type { AgentHarness } from "./enums";

/** One usage window of a plan, as the provider last reported it. */
export interface SubscriptionLimit {
  /** The provider's window (`five_hour`, `seven_day`, `seven_day:fable`). */
  id: string;
  /** "5h", "Week", or the model it covers ("Fable"). */
  label: string;
  /** Set when only this model family uses the window up. */
  model?: string;
  /** 0 to 100. Absent is unknown, never zero. */
  usedPercent?: number;
  /** Epoch milliseconds. */
  resetsAt?: number;
}

export interface Subscription {
  /** The host's id. `cli:<harness>` is the login the person's own terminal uses. */
  id: string;
  harness: AgentHarness;
  name: string;
  email?: string;
  plan?: string;
  state: "ready" | "signing_in" | "signed_out";
  /** The sign-in under way, for its code form, its page and Cancel. */
  login?: AuthLogin;
  /** The one a new chat starts on. */
  isDefault: boolean;
  /** Widest-reaching last read first: 5h, the week, then per model. Empty is "not reported". */
  limits: SubscriptionLimit[];
  readAt?: number;
}

/** The login of the person's own terminal, signed in and out by its CLI. */
export const terminalLogin = (harness: AgentHarness) => `cli:${harness}`;
export const isTerminalLogin = (id: string) => id.startsWith("cli:");

/** "Max", under an agent whose name already says "Claude". */
export const planName = ({ plan }: Subscription) => plan?.replace(/^(Claude|ChatGPT) (?=\S)/, "");

/** The agents that can keep more than one login here. */
const SEVERAL: readonly AgentHarness[] = ["codex-app-server", "claude-code"];
export const takesSeveral = (harness: AgentHarness) => SEVERAL.includes(harness);

/** Claude keeps a conversation in its login's folder, so a chat that has started stays there. */
export const startedChatMoves = (harness: AgentHarness) => harness === "codex-app-server";

/**
 * Whether this started chat can. One with no subscription on record began before Deus kept
 * them: its conversation is in the terminal's own folder and stays there.
 */
export const chatMoves = (harness: AgentHarness, stored: string | null | undefined) =>
  startedChatMoves(harness) && !!stored;

/** From here a line turns amber. */
export const NEARLY_USED = 80;

export type KnownLimit = SubscriptionLimit & { usedPercent: number };

/** Known, and not from before a reset that has passed since: that says nothing about the new window. */
export function knownLimits(subscription: Subscription, now: number) {
  return subscription.limits.filter(
    (limit): limit is KnownLimit =>
      limit.usedPercent !== undefined && (limit.resetsAt === undefined || limit.resetsAt > now)
  );
}

/** The windows a chat on this model uses up. */
export function limitsFor(subscription: Subscription, model: string | undefined, now: number) {
  return knownLimits(subscription, now).filter(
    (limit) => !limit.model || !!model?.toLowerCase().includes(limit.model.toLowerCase())
  );
}

export const canRun = (subscription: Subscription, model: string | undefined, now: number) =>
  subscription.state === "ready" &&
  limitsFor(subscription, model, now).every((limit) => limit.usedPercent < 100);

/**
 * What the composer's chip says. A chat on a model with its own weekly window draws the full
 * week over it; any other draws the one window closest to its end. `named` is a window the
 * two lines leave out that runs out before either: the chip says it in words instead.
 */
export function chipLimits(
  subscription: Subscription,
  model: string | undefined,
  now: number
): { lines: KnownLimit[]; named?: KnownLimit } {
  const limits = limitsFor(subscription, model, now);
  const closest = limits.reduce<KnownLimit | undefined>(
    (most, limit) => (!most || limit.usedPercent > most.usedPercent ? limit : most),
    undefined
  );
  if (!closest) return { lines: [] };
  const own = limits.find((limit) => limit.model);
  if (!own) return { lines: [closest] };
  const week = limits.find((limit) => limit.id === "seven_day");
  const lines = week ? [week, own] : [own];
  return closest.usedPercent >= NEARLY_USED && !lines.includes(closest)
    ? { lines, named: closest }
    : { lines };
}
