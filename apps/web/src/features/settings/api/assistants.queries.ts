// TanStack Query hooks for hosted assistants: the live list, and allowing,
// denying or removing an assistant. (The address to paste into one is on the
// relay status: `useRelayStatus`.) And the apps on this computer: their access
// and their private address.

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@shared/api";
import type { LocalAppsAccess } from "@shared/api/assistants";
import type { Assistant, AssistantDecision } from "@shared/types/assistants";
import { call } from "@/platform/ws";
import { useQuerySubscription } from "@/shared/hooks/useQuerySubscription";

const assistantKeys = {
  list: ["assistants", "list"] as const,
  localApps: ["assistants", "local-apps"] as const,
  localAddress: (asOf: number) => ["assistants", "local-address", asOf] as const,
};

/** Every assistant that reached this computer, kept current by the host. */
export function useAssistants(enabled = true) {
  useQuerySubscription(api.assistants, { queryKey: assistantKeys.list, enabled });
  return useQuery({
    queryKey: assistantKeys.list,
    queryFn: () => call(api.assistants),
    enabled,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}

/**
 * Allow an assistant, or deny it (it stays listed, refused); the list shows it
 * at once, and the host's next push agrees.
 */
export function useSetAssistantAccess() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { clientId: string; access: AssistantDecision }) =>
      call(api.setAssistantAccess, input),
    onSuccess: (_, { clientId, access }) => {
      queryClient.setQueryData<Assistant[]>(assistantKeys.list, (list) =>
        list?.map((assistant) =>
          assistant.clientId === clientId ? { ...assistant, access } : assistant
        )
      );
    },
  });
}

/** Forget an assistant: if it connects again, it asks again. */
export function useRemoveAssistant() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (clientId: string) => call(api.removeAssistant, { clientId }),
    onSuccess: (_, clientId) => {
      queryClient.setQueryData<Assistant[]>(assistantKeys.list, (list) =>
        list?.filter((assistant) => assistant.clientId !== clientId)
      );
    },
  });
}

/** The access of the apps on this computer, and whether their address answers. */
export function useLocalApps() {
  useQuerySubscription(api.localApps, { queryKey: assistantKeys.localApps });
  return useQuery({
    queryKey: assistantKeys.localApps,
    queryFn: () => call(api.localApps),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}

/**
 * The private address, read again each time `localApps` arrives (`asOf`, its
 * `dataUpdatedAt`), since a new key changes nothing else in it. Until the new
 * read answers, the last address stays as placeholder data. None is kept in the
 * cache once nothing shows it.
 */
export function useLocalAppsAddress(asOf: number) {
  return useQuery({
    queryKey: assistantKeys.localAddress(asOf),
    queryFn: () => call(api.localAppsAddress),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
}

/** Change the access, or make a new address; the answer is how it then stands, and the host pushes it. */
export function useChangeLocalApps() {
  return useMutation({
    mutationFn: (change: LocalAppsAccess | "new-address") =>
      change === "new-address"
        ? call(api.resetLocalAppsAddress)
        : call(api.setLocalAppsAccess, { access: change }),
  });
}
