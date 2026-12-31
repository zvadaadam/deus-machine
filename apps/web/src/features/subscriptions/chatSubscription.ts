import type { AgentHarness } from "@shared/enums";
import {
  chatMoves,
  isTerminalLogin,
  terminalLogin,
  type Subscription,
} from "@shared/subscriptions";

export interface ChatSubscription {
  /** The ones the chat's agent has, in the host's order. */
  options: Subscription[];
  /** The one the next turn runs on. */
  current?: Subscription;
  /** The chat has started with an agent that keeps it on its login. */
  fixed: boolean;
  /** Why the next turn cannot start. */
  unavailable?: string;
}

/**
 * Which subscription a chat runs on: the person's pick, else the one its last turn ran on,
 * else the agent's default. One that is gone or signed out is said, never replaced.
 */
export function chatSubscription(
  all: readonly Subscription[],
  {
    harness,
    picked,
    stored,
    started = false,
  }: { harness?: AgentHarness; picked?: string; stored?: string | null; started?: boolean }
): ChatSubscription {
  const options = all.filter((subscription) => subscription.harness === harness);
  const fixed = started && !!harness && !chatMoves(harness, stored);
  if (fixed) stored ??= terminalLogin(harness);
  if (!options.length) return { options, fixed };
  const find = (id?: string | null) => options.find((subscription) => subscription.id === id);
  const current =
    (fixed ? undefined : find(picked)) ??
    (stored ? find(stored) : options.find((subscription) => subscription.isDefault));
  if (!current)
    return stored
      ? {
          options,
          fixed,
          unavailable: "This chat’s subscription was removed. Choose another to go on.",
        }
      : { options, fixed };
  // The terminal's own login is the agent's to refuse, with its sign-in on the card.
  const unavailable =
    current.state !== "ready" && !isTerminalLogin(current.id)
      ? `${current.name} is signed out. Choose another subscription or reconnect it in Settings.`
      : undefined;
  return { options, current, fixed, unavailable };
}
