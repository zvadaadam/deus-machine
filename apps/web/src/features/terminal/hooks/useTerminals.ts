import { useMutation, useMutationState, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@shared/api";
import type { TerminalInfo } from "@shared/api/terminal";
import { getErrorMessage } from "@shared/lib/errors";
import { call } from "@/platform/ws";
import { queryKeys } from "@/shared/api/queryKeys";
import { useQuerySubscription } from "@/shared/hooks/useQuerySubscription";

const closing = [api.closeTerminal.name] as const;

/** A workspace's terminals as the backend lists them, without those being closed. */
export function useTerminals(workspaceId: string | null): TerminalInfo[] | undefined {
  const enabled = workspaceId !== null;
  const queryKey = queryKeys.terminals(workspaceId);
  const params = { workspaceId: workspaceId ?? "" };
  const pending = useMutationState({
    filters: { mutationKey: closing, status: "pending" },
    select: (mutation) => mutation.state.variables as string,
  });
  useQuerySubscription(api.terminals, { queryKey, params, enabled });
  return useQuery({
    queryKey,
    queryFn: () => call(api.terminals, params),
    enabled,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    // Nothing keeps a list true once its workspace is left, so the next visit asks again.
    gcTime: 0,
    // The host publishes the shorter list before it acknowledges the close.
    select: (terminals) => terminals.filter(({ id }) => !pending.includes(id)),
  }).data;
}

export function useCloseTerminal(): (id: string) => void {
  return useMutation({
    mutationKey: closing,
    mutationFn: (id: string) => call(api.closeTerminal, { id }),
    onError: (error) => toast.error(getErrorMessage(error)),
  }).mutate;
}
