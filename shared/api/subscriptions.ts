/** The subscriptions this computer's agents can run on, and moving a chat between them. */
import { z } from "zod";
import { AgentHarnessSchema } from "../enums";
import type { AuthLogin } from "@zvada/agent-server/protocol";
import type { Subscription } from "../subscriptions";
import { live, out, write } from "./op";

const subscription = z.object({ id: z.string().min(1) });

/** Every subscription, grouped by agent, the terminal's own login first. */
export const subscriptions = live({ name: "subscriptions", output: out<Subscription[]>() });

/** Add one: its row appears as signing in and goes away if the sign-in is cancelled. */
export const addSubscription = write({
  name: "addSubscription",
  input: z.object({ harness: AgentHarnessSchema }),
  output: out<{ id: string; login: AuthLogin }>(),
});

/** Sign an added one in again. The terminal's login keeps `agentSignIn`. */
export const reconnectSubscription = write({
  name: "reconnectSubscription",
  input: subscription,
  output: out<{ login: AuthLogin }>(),
});

export const updateSubscription = write({
  name: "updateSubscription",
  input: subscription.extend({
    name: z.string().trim().min(1).max(40).optional(),
    isDefault: z.literal(true).optional(),
  }),
  output: out<void>(),
});

/**
 * Sign it out and forget it. Refused while one of its chats works, and for a login whose folder
 * holds started chats (`startedChatMoves`). A chat left without one asks for another; none moves by itself.
 */
export const removeSubscription = write({
  name: "removeSubscription",
  input: subscription,
  output: out<void>(),
});

/** Ask the providers for usage now. Rows arrive on `subscriptions`. */
export const refreshSubscriptions = write({ name: "refreshSubscriptions", output: out<void>() });

/** Move a chat stopped at a usage limit to another subscription and go on, once. */
export const continueOnSubscription = write({
  name: "continueOnSubscription",
  input: subscription.extend({
    sessionId: z.string().min(1),
    /** The turn the limit ended, so a card left open cannot restart a later one. */
    turnId: z.string().min(1).optional(),
  }),
  output: out<Record<string, never>>(),
});
