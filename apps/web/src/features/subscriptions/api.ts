// This computer's subscriptions: the live read, and what a person can do to one. Cloud chats run on the platform's accounts and have none of these.
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@shared/api";
import type { AgentHarness } from "@shared/enums";
import { getErrorMessage } from "@shared/lib/errors";
import type { Subscription } from "@shared/subscriptions";
import { openExternalPending } from "@/platform/native/window";
import { call } from "@/platform/ws";
import { queryClient } from "@/shared/api/queryClient";
import { queryKeys } from "@/shared/api/queryKeys";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { useQuerySubscription } from "@/shared/hooks/useQuerySubscription";

const NONE: Subscription[] = [];

export function useSubscriptions(enabled = true): Subscription[] {
  const queryKey = queryKeys.settings.subscriptions;
  const on = enabled && !isCloudDirectWebMode();
  useQuerySubscription(api.subscriptions, { queryKey, enabled: on });
  const { data } = useQuery({
    queryKey,
    queryFn: () => call(api.subscriptions),
    enabled: on,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  return (on && data) || NONE;
}

/** Run one write and say why it failed. */
export async function attempt(action: Promise<unknown>): Promise<boolean> {
  try {
    await action;
    return true;
  } catch (error) {
    toast.error(getErrorMessage(error));
    return false;
  }
}

/** Open the provider's sign-in for a new subscription, or for one that signed out. */
export async function signInSubscription(target: { harness: AgentHarness } | { id: string }) {
  // A browser opens a tab only while it handles the click: take it now and send it on.
  const page = openExternalPending();
  const answer =
    "id" in target
      ? call(api.reconnectSubscription, target, { timeoutMs: 60_000 })
      : call(api.addSubscription, target, { timeoutMs: 60_000 });
  try {
    const { login } = await answer;
    const url = login.url ?? login.codeUrl;
    if (url) await page.open(url);
    else page.cancel();
  } catch (error) {
    page.cancel();
    toast.error(getErrorMessage(error));
  }
}

export async function makeDefault(id: string) {
  const cache = queryClient;
  // A new chat's model list is its agent's default subscription's.
  if (await attempt(call(api.updateSubscription, { id, isDefault: true })))
    await cache.invalidateQueries({ queryKey: queryKeys.settings.agentModels });
}
