// What a chat's next turn runs on: its agent and model, and the subscription that pays for it.
// The two are read together, since a subscription has its own model list.
import { parseModelValue } from "@shared/models";
import { useChatModel, type ChatModelSelection } from "@/shared/hooks/useModelLists";
import { useSubscriptions } from "./api";
import { chatSubscription, type ChatSubscription } from "./chatSubscription";

type ModelInput = Omit<Parameters<typeof useChatModel>[0], "subscription">;

export function useChatRoute({
  pickedSubscription,
  storedSubscription,
  started = false,
  ...input
}: ModelInput & {
  pickedSubscription?: string;
  storedSubscription?: string | null;
  started?: boolean;
}): { selection: ChatModelSelection; subscription?: ChatSubscription } {
  const all = useSubscriptions(!input.cloud);
  const id = pickedSubscription ?? storedSubscription;
  const named = all.find((entry) => entry.id === id);
  const selection = useChatModel({
    ...input,
    // The agents' ordinary lists are already their defaults'.
    subscription: named?.isDefault ? undefined : named,
  });
  const { model, agentHarness: harness } = selection;
  if (input.cloud || (model && parseModelValue(model)?.gatewayRevision)) return { selection };
  const subscription = chatSubscription(all, {
    harness,
    picked: pickedSubscription,
    // A switch starts the other agent anew, on its default or the one picked for it.
    ...(!selection.switchFrom && { stored: storedSubscription, started }),
  });
  return {
    selection: { ...selection, unavailable: selection.unavailable ?? subscription.unavailable },
    subscription,
  };
}
