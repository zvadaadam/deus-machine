/** Which terminals a workspace has, as the backend says, and the two writes that change it. */

import { useCallback } from "react";
import { useMutation, useMutationState, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@shared/api";
import type { InputOf } from "@shared/api/op";
import type { TerminalInfo } from "@shared/api/terminal";
import { getErrorMessage } from "@shared/lib/errors";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import { queryKeys } from "@/shared/api/queryKeys";
import { useQuerySubscription } from "@/shared/hooks/useQuerySubscription";

const writing = ["terminals"] as const;
const refused = (error: unknown) => void toast.error(getErrorMessage(error));

/**
 * A workspace's terminals as the backend lists them, without those this window is closing, and
 * without those it is opening, which have no place among the tabs yet.
 */
export function useTerminals(workspaceId: string | null): TerminalInfo[] | undefined {
  const runtime = useRuntimeClient();
  const enabled = workspaceId !== null;
  const queryKey = queryKeys.terminals(workspaceId);
  const params = { workspaceId: workspaceId ?? "" };
  const pending = useMutationState({
    filters: { mutationKey: writing, status: "pending" },
    select: (mutation) => (mutation.state.variables as { id: string }).id,
  });
  useQuerySubscription(api.terminals, { queryKey, params, enabled });
  return useQuery({
    queryKey,
    queryFn: () => runtime.call(api.terminals, params),
    enabled,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    // Nothing keeps a list true once its workspace is left, so the next visit asks again.
    gcTime: 0,
    // The host publishes the changed list before it acknowledges the write.
    select: (terminals) => terminals.filter(({ id }) => !pending.includes(id)),
  }).data;
}

/** Open a terminal. Its tab takes the launcher's place and comes to the front once there is one. */
export function useOpenTerminal() {
  const runtime = useRuntimeClient();
  const { mutateAsync, isPending } = useMutation({
    mutationKey: writing,
    mutationFn: (terminal: InputOf<typeof api.openTerminal>) =>
      runtime.call(api.openTerminal, terminal),
  });
  return useCallback(
    (
      terminal: Omit<InputOf<typeof api.openTerminal>, "id">,
      tab?: { replaceTabId?: string; reveal?: boolean }
    ) => {
      // A second click on the launcher.
      if (tab?.replaceTabId && isPending) return;
      const id = crypto.randomUUID();
      mutateAsync({ ...terminal, id })
        .then(() => workspaceLayoutActions.showTerminalTab(terminal.workspaceId, id, tab))
        .catch(refused);
    },
    [mutateAsync, isPending]
  );
}

export function useCloseTerminal(): (terminal: { id: string }) => void {
  const runtime = useRuntimeClient();
  return useMutation({
    mutationKey: writing,
    mutationFn: (terminal: { id: string }) => runtime.call(api.closeTerminal, terminal),
    onError: refused,
  }).mutate;
}
